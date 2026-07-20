(function () {
  // ponytail: Chrome has no `browser` global; chrome.runtime.sendMessage without a
  // callback already returns a promise (Chrome 99+), so this shim is enough to run
  // this same file unmodified in the chrome-extension/ copy.
  const browser = globalThis.browser || globalThis.chrome;
  const CARD_SELECTOR = "section, article, li, div";
  const MAX_CARD_TEXT_LENGTH = 8000;
  const MAX_CARDS = 8;
  const SCAN_INTERVAL_MS = 2500;

  let scanTimer = null;
  const estimatesByTrain = new Map();

  function boot() {
    scan();
    scanTimer = window.setInterval(scan, SCAN_INTERVAL_MS);
  }

  async function scan() {
    const candidates = findJourneyCards();
    console.debug("[bahn-delay-overlay] scan found", candidates.length, "journey card(s)");
    for (const card of candidates) {
      if (card.dataset.delayOverlayProcessed === "true") {
        continue;
      }

      const journey = parseJourney(card);
      if (!journey) {
        continue;
      }

      card.dataset.delayOverlayProcessed = "true";

      const key = canonicalTrainNumber(journey.trainNumber);
      const existingEstimate = estimatesByTrain.get(key);
      if (existingEstimate) {
        applyEstimateToTrain(journey.trainNumber, existingEstimate);
        continue;
      }

      try {
        const estimate = await fetchEstimate(journey);
        renderEstimate(card, journey, estimate);
      } catch (error) {
        console.error("[bahn-delay-overlay] estimate failed for", journey.trainNumber, error);
        renderError(card, error);
      }
    }

    for (const [, { trainNumber, estimate }] of estimatesByTrain) {
      applyEstimateToTrain(trainNumber, estimate);
    }

    const reiseplanCards = findReiseplanCards();
    console.debug("[bahn-delay-overlay] scan found", reiseplanCards.length, "reiseplan card(s)");
    for (const card of reiseplanCards) {
      if (card.dataset.delayOverlayProcessed === "true") {
        continue;
      }
      card.dataset.delayOverlayProcessed = "true";
      try {
        await handleReiseplanCard(card);
      } catch (error) {
        console.error("[bahn-delay-overlay] reiseplan card processing failed", error);
      }
    }
  }

  // ponytail: the collapsed summary card and the expanded Reiseplan panel are
  // separate, non-nested DOM elements that can render the same train number
  // with different whitespace/casing - normalize before using it as a cache
  // key, or the mismatch causes a duplicate /api/v1/estimate request.
  function canonicalTrainNumber(raw) {
    return (raw || "").replace(/\s+/g, "").toUpperCase();
  }

  function findJourneyCards() {
    const nodes = Array.from(document.querySelectorAll(CARD_SELECTOR));
    const matchingCards = nodes.filter(isJourneyCard);

    return matchingCards
      .filter((node) => !matchingCards.some((ancestor) => ancestor !== node && ancestor.contains(node)))
      .slice(0, MAX_CARDS);
  }

  function isJourneyCard(node) {
    if (!(node instanceof HTMLElement)) {
      return false;
    }

    const text = normalize(node.innerText);
    if (!text || text.length > MAX_CARD_TEXT_LENGTH) {
      return false;
    }

    return trainNumbersIn(text).length === 1 && /\d{1,2}:\d{2}/.test(text);
  }

  function parseJourney(card) {
    const rawText = card.innerText || "";
    const text = normalize(rawText);
    if (!text) {
      return null;
    }

    const trainNumbers = trainNumbersIn(text);
    const timeMatches = [...text.matchAll(/\b(\d{1,2}:\d{2})\b/g)].map((match) => match[1]);

    if (trainNumbers.length === 0 || timeMatches.length < 2) {
      return null;
    }

    const stationCandidates = rawText
      .split("\n")
      .map((value) => normalize(value))
      .filter((value) =>
        value &&
        !/\d{1,2}:\d{2}/.test(value) &&
        !/^\d+\s*(min|h)$/.test(value) &&
        !/^dauer\b/i.test(value) &&
        /[a-zA-ZÀ-ÿ]/.test(value)
      );

    const departure = stationCandidates[0] || "Unknown departure";
    const destination = stationCandidates[1] || "Unknown destination";
    return {
      trainNumber: trainNumbers[0],
      departure,
      destination,
      departureTime: departureTimeFromMatch(timeMatches[0]),
      legs: [{ from: departure, to: destination }]
    };
  }

  // bahn.de renders the Reiseplan detail panel with stable BEM-style classes, one
  // ".verbindungs-abschnitt" per leg. The train number lives inside a "<ri-transport-chip>"
  // web component's shadow root (not in light-DOM text at all), hence .shadowRoot.textContent.
  function findReiseplanCards() {
    return Array.from(document.querySelectorAll(".reise-details__infos")).slice(0, MAX_CARDS);
  }

  function parseReiseplanLegs(card) {
    const abschnittData = Array.from(card.querySelectorAll(".verbindungs-abschnitt")).map((el) => {
      const departureTimeTarget = el.querySelector(".verbindungs-halt__zeit-abfahrt");
      const arrivalTimeTarget = el.querySelector(".verbindungs-halt__zeit-ankunft");
      const stationNames = Array.from(el.querySelectorAll(".verbindungs-halt-bahnhofsinfos__name")).map(
        (n) => normalize(n.textContent)
      );
      const transferEl = el.querySelector(".verbindungs-fussweg__umstiegszeit");
      const chip = el.querySelector("ri-transport-chip.ZugnummerLabel");

      return {
        departureTime: normalize(departureTimeTarget && departureTimeTarget.textContent),
        departureTimeTarget,
        arrivalTime: normalize(arrivalTimeTarget && arrivalTimeTarget.textContent),
        arrivalTimeTarget,
        from: stationNames[0] || null,
        to: stationNames[1] || null,
        transferText: transferEl ? normalize(transferEl.textContent) : null,
        chipText: chip && chip.shadowRoot ? normalize(chip.shadowRoot.textContent) : null
      };
    });

    return legsFromAbschnittData(abschnittData);
  }

  // Pure core of parseReiseplanLegs, split out so it's testable without a DOM.
  function legsFromAbschnittData(abschnittData) {
    return abschnittData.map((leg) => ({
      departureTime: leg.departureTime,
      departureTimeTarget: leg.departureTimeTarget,
      arrivalTime: leg.arrivalTime,
      arrivalTimeTarget: leg.arrivalTimeTarget,
      from: leg.from,
      to: leg.to,
      transferMinutes: leg.transferText ? parseDurationMinutes(leg.transferText) : undefined,
      trainNumber: dbTrainNumberFromChipText(leg.chipText)
    }));
  }

  function parseDurationMinutes(text) {
    const match = (text || "").match(/^(?:(\d+)\s*h\s*)?(\d+)\s*min/i);
    if (!match) {
      return undefined;
    }
    return (match[1] ? Number(match[1]) * 60 : 0) + Number(match[2]);
  }

  // The chip's shadow text is "ICE 556nach Köln Hbf" (no separating space) or just "TGV 9810"
  // for the final leg - only the leading "<Type> <number>" token is the train number. Non-DB
  // operators (Thalys/Eurostar/TGV/...) don't match a DB type prefix and come back null.
  function dbTrainNumberFromChipText(text) {
    const match = (text || "").match(/^([A-Za-z]+)\s?(\d{1,5})/);
    if (!match || !/^(ICE|IC|EC|RE|RB|S)$/i.test(match[1])) {
      return null;
    }
    return `${match[1]} ${match[2]}`;
  }

  // All prediction and connection-risk logic lives in the backend (POST /api/v1/estimate-itinerary);
  // this only turns its response into DOM markers.
  async function handleReiseplanCard(card) {
    const legs = parseReiseplanLegs(card);
    const copy = getCopy();

    let response;
    try {
      response = await fetchItineraryEstimate(legs);
    } catch (error) {
      console.error("[bahn-delay-overlay] itinerary estimate failed", error);
      for (const leg of legs) {
        for (const target of [leg.departureTimeTarget, leg.arrivalTimeTarget]) {
          appendMarker(target, "bahn-delay-overlay__time-hint--no-data", copy.unavailableMarker, `${copy.unavailable}\n${error.message}`);
        }
      }
      return;
    }

    legs.forEach((leg, i) => annotateLeg(leg, response.legs[i], copy));
    for (const connection of response.connections || []) {
      annotateConnectionRisk(legs[connection.afterLegIndex], connection, copy);
    }
  }

  function annotateLeg(leg, legResult, copy) {
    if (!legResult) {
      return;
    }
    if (!leg.trainNumber) {
      for (const target of [leg.departureTimeTarget, leg.arrivalTimeTarget]) {
        appendMarker(target, "bahn-delay-overlay__time-hint--no-data", copy.unavailableMarker, copy.nonDbLeg);
      }
      return;
    }

    const total = typeof legResult.estimatedDelayMinutes === "number" ? legResult.estimatedDelayMinutes : null;
    const hint = total === null
      ? copy.noData
      : `${leg.trainNumber}: +${total} ${copy.minute}, ${
          Math.round((legResult.cancellationProbability || 0) * 100)
        }% ${copy.cancellationRisk}`;

    for (const target of [leg.departureTimeTarget, leg.arrivalTimeTarget]) {
      if (!target) {
        continue;
      }
      if (total === null) {
        appendMarker(target, "bahn-delay-overlay__time-hint--delayed", copy.unavailableMarker, hint);
      } else {
        target.dataset.delayOverlayAnnotated = "true";
        const status = total === 0 ? "on-time" : "delayed";
        target.classList.add(
          "bahn-delay-overlay__estimated-time",
          `bahn-delay-overlay__estimated-time--${status}`,
          "bahn-delay-overlay__estimated-time--hint"
        );
        target.dataset.delayHint = hint;
        target.setAttribute("aria-label", hint);
      }
    }
  }

  const CONNECTION_RISK_COPY = {
    unknown: (copy) => ["bahn-delay-overlay__time-hint--risk-unknown", "?", copy.connectionRiskUnknown],
    high: (copy) => ["bahn-delay-overlay__time-hint--delayed", "⚠", copy.connectionRiskHigh],
    tight: (copy) => ["bahn-delay-overlay__time-hint--risk-tight", "⚠", copy.connectionRiskTight]
  };

  function annotateConnectionRisk(leg, connection, copy) {
    if (!leg) {
      return;
    }
    const marker = CONNECTION_RISK_COPY[connection.risk];
    if (!marker) {
      return; // "ok": buffer comfortably covers the predicted delay, nothing to flag
    }
    appendMarker(leg.arrivalTimeTarget, ...marker(copy));
  }

  async function fetchItineraryEstimate(legs) {
    const payload = {
      legs: legs.map((leg) => {
        const { type, number } = leg.trainNumber ? splitTrainNumber(leg.trainNumber) : { type: "", number: "" };
        return {
          trainNumber: number,
          trainType: type,
          from: leg.from || "",
          to: leg.to || "",
          departureTime: departureTimeFromMatch(leg.departureTime),
          transferMinutes: typeof leg.transferMinutes === "number" ? leg.transferMinutes : null
        };
      })
    };

    const result = await browser.runtime.sendMessage({ type: "estimate-itinerary", itinerary: payload });
    if (!result || !result.ok) {
      throw new Error((result && result.error) || "Local backend request failed");
    }
    return result.estimate;
  }

  function appendMarker(target, className, label, hint) {
    if (!target || !hint) {
      return;
    }
    target.dataset.delayOverlayAnnotated = "true";
    const span = document.createElement("span");
    span.className = `bahn-delay-overlay__time-hint ${className}`;
    span.textContent = ` (${label})`;
    span.dataset.delayHint = hint;
    span.setAttribute("aria-label", hint);
    target.append(span);
  }

  function departureTimeFromMatch(hhmm) {
    const match = (hhmm || "").match(/^(\d{1,2}):(\d{2})$/);
    if (!match) {
      return undefined;
    }
    const now = new Date();
    now.setHours(Number(match[1]), Number(match[2]), 0, 0);
    return now.toISOString();
  }

  async function fetchEstimate(journey) {
    // The backend's historical data keys trains by their bare number (e.g. "801"),
    // separate from the type (e.g. "ICE") - sending the combined display string
    // ("ICE 801") as trainNumber never matches, so every leg comes back as no-data.
    const { type, number } = splitTrainNumber(journey.trainNumber);
    const result = await browser.runtime.sendMessage({
      type: "estimate-delay",
      journey: { ...journey, trainNumber: number, trainType: type }
    });

    if (!result || !result.ok) {
      throw new Error((result && result.error) || "Local backend request failed");
    }

    return result.estimate;
  }

  function splitTrainNumber(combined) {
    const match = (combined || "").match(/^([A-Za-z]+)\s?(\d{1,5})$/);
    return match ? { type: match[1], number: match[2] } : { type: "unknown", number: combined };
  }

  function renderEstimate(card, journey, estimate) {
    const legsData = estimate.legs || [];
    const hasTotal = typeof estimate.totalEstimatedDelayMinutes === "number";
    const partial = hasTotal && legsData.some((leg) => typeof leg.estimatedDelayMinutes !== "number");
    const total = hasTotal ? estimate.totalEstimatedDelayMinutes : null;
    const cancellationProbability = typeof estimate.totalCancellationProbability === "number"
      ? estimate.totalCancellationProbability
      : null;
    const copy = getCopy();
    const reimbursementEligible = typeof total === "number" && total >= 60;
    const legs = legsData
      .map((leg) => {
        if (typeof leg.estimatedDelayMinutes !== "number") {
          return `${leg.from} → ${copy.noData}`;
        }
        const range = `+${leg.estimatedDelayMinutesLow}–${leg.estimatedDelayMinutesHigh}`;
        return `${leg.from} → ${range} ${copy.minute} (${Math.round((leg.cancellationProbability || 0) * 100)}% ${copy.cancellationRisk})`;
      })
      .join("\n");
    const totalLine = hasTotal
      ? `${journey.trainNumber}: +${total} ${copy.minute} ${copy.total}${partial ? ` (${copy.partial})` : ""}, ${
          cancellationProbability === null ? "?" : Math.round(cancellationProbability * 100)
        }% ${copy.cancellationRisk}`
      : `${journey.trainNumber}: ${copy.noData}`;
    const hint = [
      copy.estimatedDelay,
      totalLine,
      legs,
      reimbursementEligible ? copy.reimbursementHint : null,
      copy.disclaimer
    ].filter(Boolean).join("\n");

    const legDelays = (estimate.legs || []).map((leg) =>
      typeof leg.estimatedDelayMinutes === "number" ? leg.estimatedDelayMinutes : null
    );
    const renderedEstimate = { hint, legDelays, copy, reimbursementEligible };
    estimatesByTrain.set(canonicalTrainNumber(journey.trainNumber), {
      trainNumber: journey.trainNumber,
      estimate: renderedEstimate
    });
    applyEstimateToTrain(journey.trainNumber, renderedEstimate);
  }

  function renderError(card, error) {
    const copy = getCopy();
    attachHints(card, `${copy.unavailable}\n${error.message}`, null, copy, false);
  }

  function attachHints(card, hint, legDelays, copy, reimbursementEligible, showOriginalTime = false) {
    const timeTargets = findTimeTargets(card);

    for (const [index, timeTarget] of timeTargets.entries()) {
      const delayMinutes = delayForTimeTarget(index, timeTargets.length, legDelays);
      if (typeof delayMinutes === "number") {
        const status = delayMinutes === 0 ? "on-time" : "delayed";
        const plannedTime = normalize(timeTarget.textContent);
        timeTarget.dataset.delayOverlayAnnotated = "true";

        if (showOriginalTime) {
          renderDetailTime(timeTarget, plannedTime, delayMinutes, status, hint);
        } else {
          timeTarget.textContent = formatEstimatedTime(plannedTime, delayMinutes);
          timeTarget.classList.add(
            "bahn-delay-overlay__estimated-time",
            `bahn-delay-overlay__estimated-time--${status}`,
            "bahn-delay-overlay__estimated-time--hint"
          );
          timeTarget.dataset.delayHint = hint;
          timeTarget.setAttribute("aria-label", hint);
        }
        continue;
      }

      timeTarget.dataset.delayOverlayAnnotated = "true";
      const noDataHint = Array.isArray(legDelays) && legDelays.length > 0 ? copy.noData : hint;
      const hintTarget = document.createElement("span");
      hintTarget.className = "bahn-delay-overlay__time-hint bahn-delay-overlay__time-hint--delayed";
      hintTarget.textContent = ` (${copy.unavailableMarker})`;
      hintTarget.dataset.delayHint = noDataHint;
      hintTarget.setAttribute("aria-label", noDataHint);
      timeTarget.append(hintTarget);
    }

    if (reimbursementEligible && timeTargets.length > 0) {
      attachReimbursementHint(timeTargets[timeTargets.length - 1], copy, hint);
    }
  }

  function renderDetailTime(timeTarget, plannedTime, delayMinutes, status, hint) {
    const original = document.createElement("span");
    original.className = "bahn-delay-overlay__original-time";
    original.textContent = plannedTime;

    const estimated = document.createElement("span");
    estimated.className = [
      "bahn-delay-overlay__estimated-time",
      `bahn-delay-overlay__estimated-time--${status}`,
      "bahn-delay-overlay__estimated-time--hint"
    ].join(" ");
    estimated.textContent = formatEstimatedTime(plannedTime, delayMinutes);
    estimated.dataset.delayHint = hint;
    estimated.setAttribute("aria-label", hint);

    timeTarget.replaceChildren(original, document.createTextNode(" "), estimated);
  }

  function applyEstimateToTrain(trainNumber, estimate) {
    const matchingScopes = Array.from(document.querySelectorAll(CARD_SELECTOR))
      .filter((node) => {
        if (!(node instanceof HTMLElement)) {
          return false;
        }

        const trainNumbers = trainNumbersIn(normalize(node.innerText));
        return trainNumbers.length === 1 && trainNumbers[0] === trainNumber;
      });

    // bahn.de nests many wrapper elements around the same row, so several ancestors
    // can all match; without this, attachHints runs once per nesting level and the
    // "no data" markers pile up on every scan tick.
    const trainScopes = matchingScopes.filter(
      (node) => !matchingScopes.some((ancestor) => ancestor !== node && ancestor.contains(node))
    );

    for (const scope of trainScopes) {
      attachHints(
        scope,
        estimate.hint,
        estimate.legDelays,
        estimate.copy,
        estimate.reimbursementEligible,
        isDetailScope(scope)
      );
    }
  }

  function isDetailScope(scope) {
    return /\bReiseplan\b|\b\d+\s+Haltestellen\b|\bGl\.\s*\d+\b/.test(normalize(scope.innerText));
  }

  function delayForTimeTarget(index, timeCount, legDelays) {
    if (!Array.isArray(legDelays) || legDelays.length === 0) {
      return null;
    }

    const legIndex = Math.min(
      Math.floor((index * legDelays.length) / Math.max(timeCount, 1)),
      legDelays.length - 1
    );
    return legDelays[legIndex];
  }

  function attachReimbursementHint(timeTarget, copy, hint) {
    const reimbursement = document.createElement("span");
    reimbursement.className = "bahn-delay-overlay__reimbursement-hint";
    reimbursement.textContent = ` · ${copy.reimbursementMarker}`;
    reimbursement.dataset.delayHint = hint;
    reimbursement.setAttribute("aria-label", hint);
    timeTarget.append(reimbursement);
  }

  function findTimeTargets(card) {
    const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
    const targets = [];
    let node;

    while ((node = walker.nextNode())) {
      if (node.parentElement && node.parentElement.closest("[data-delay-overlay-annotated='true']")) {
        continue;
      }

      if (!/^\s*(?:[01]?\d|2[0-3]):[0-5]\d\s*$/.test(node.textContent || "")) {
        continue;
      }

      const parent = node.parentElement;
      if (parent && normalize(parent.innerText) === normalize(node.textContent)) {
        targets.push(parent);
        continue;
      }

      const hintTarget = document.createElement("span");
      hintTarget.textContent = node.textContent;
      node.replaceWith(hintTarget);
      targets.push(hintTarget);
    }

    return targets;
  }

  function formatEstimatedTime(value, delayMinutes) {
    const match = value.match(/^(\d{1,2}):(\d{2})$/);
    if (!match) {
      return value;
    }

    const minutes = (Number(match[1]) * 60 + Number(match[2]) + delayMinutes) % (24 * 60);
    const hours = Math.floor(minutes / 60);
    const remainder = minutes % 60;
    return `${String(hours).padStart(2, "0")}:${String(remainder).padStart(2, "0")}`;
  }

  function getCopy() {
    const language = (document.documentElement.lang || navigator.language || "en").toLowerCase();
    if (language.startsWith("de")) {
      return {
        estimatedDelay: "Geschätzte Verspätung",
        minute: "Min.",
        total: "insgesamt",
        cancellationRisk: "Ausfallrisiko",
        disclaimer: "Schätzung auf Basis historischer Daten, kein offizielles DB-Angebot.",
        unavailable: "Verspätungsschätzung nicht verfügbar",
        unavailableMarker: "nicht verfügbar",
        noData: "Keine Daten für diesen Zug/diese Strecke",
        partial: "Teilstrecke ohne Daten",
        reimbursementMarker: "25 % Erstattung",
        reimbursementHint: "Voraussichtlich mindestens 60 Min. Verspätung am Ziel. Bei Einzelfahrkarten können 25 % des Fahrpreises erstattet werden.",
        nonDbLeg: "Kein DB-Zug erkannt (z. B. Thalys/Eurostar/TGV) – keine Verspätungsprognose verfügbar.",
        connectionRiskUnknown: "Anschlussrisiko unbekannt: keine Verspätungsdaten für die vorherige Etappe.",
        connectionRiskHigh: "Anschluss gefährdet: die erwartete Verspätung übersteigt die Umstiegszeit. Der Anschlusszug wartet vermutlich nicht.",
        connectionRiskTight: "Knapper Anschluss: die erwartete Verspätung lässt kaum Puffer für den Umstieg."
      };
    }

    return {
      estimatedDelay: "Estimated delay",
      minute: "min",
      total: "total",
      cancellationRisk: "cancellation risk",
      disclaimer: "Estimate based on historical data, not an official DB source.",
      unavailable: "Estimated delay unavailable",
      unavailableMarker: "unavailable",
      noData: "No data for this train/route",
      partial: "partial, some legs missing data",
      reimbursementMarker: "25% refund",
      reimbursementHint: "Expected arrival delay of at least 60 minutes. Single tickets may qualify for a 25% fare refund.",
      nonDbLeg: "No DB train detected (e.g. Thalys/Eurostar/TGV) – no delay prediction available.",
      connectionRiskUnknown: "Connection risk unknown: no delay data for the previous leg.",
      connectionRiskHigh: "Connection at risk: the expected delay exceeds the transfer time. The connecting train likely won't wait.",
      connectionRiskTight: "Tight connection: the expected delay leaves little buffer for the transfer."
    };
  }

  function normalize(value) {
    return (value || "").replace(/\s+/g, " ").trim();
  }

  function trainNumbersIn(text) {
    return [...new Set(
      [...text.matchAll(/\b(ICE|IC|EC|RE|RB|S)\s?\d{1,5}\b/g)].map((match) => match[0])
    )];
  }

  // ponytail: export the pure parsing core for the Node self-check below; browsers never
  // define `module`, so this never runs there and boot() still fires normally.
  if (typeof module !== "undefined" && module.exports) {
    module.exports = { legsFromAbschnittData, parseDurationMinutes, dbTrainNumberFromChipText, trainNumbersIn };
  } else {
    boot();
  }
})();
