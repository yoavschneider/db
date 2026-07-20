(function () {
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

      const existingEstimate = estimatesByTrain.get(journey.trainNumber);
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

    for (const [trainNumber, estimate] of estimatesByTrain) {
      applyEstimateToTrain(trainNumber, estimate);
    }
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
    estimatesByTrain.set(journey.trainNumber, renderedEstimate);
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
        reimbursementHint: "Voraussichtlich mindestens 60 Min. Verspätung am Ziel. Bei Einzelfahrkarten können 25 % des Fahrpreises erstattet werden."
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
      reimbursementHint: "Expected arrival delay of at least 60 minutes. Single tickets may qualify for a 25% fare refund."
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

  boot();
})();
