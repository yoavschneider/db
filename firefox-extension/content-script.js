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
        renderError(card, error, journey);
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
      const legs = parseReiseplanLegs(card);
      if (legs.some((leg) => leg.chipPending)) {
        continue; // train-number chip hasn't hydrated yet - retry on the next scan tick
      }
      card.dataset.delayOverlayProcessed = "true";
      try {
        await handleReiseplanCard(card, legs);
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

    // bahn.de labels these lines explicitly ("Von: Berlin Hbf" / "Nach: Lyon Part Dieu"),
    // which is far more reliable than guessing from arbitrary lines - the fallback below
    // has repeatedly picked up duration text, prices, and section headings as fake
    // "station names" since none of those are reliably distinguishable by shape alone.
    const vonMatch = rawText.match(/^\s*Von:\s*(.+)$/im);
    const nachMatch = rawText.match(/^\s*Nach:\s*(.+)$/im);

    const stationCandidates = rawText
      .split("\n")
      .map((value) => normalize(value))
      .filter((value) =>
        value &&
        !/\d{1,2}:\d{2}/.test(value) &&
        !isDurationLine(value) &&
        !/^dauer\b/i.test(value) &&
        /[a-zA-ZÀ-ÿ]/.test(value)
      );

    const departure = (vonMatch && normalize(vonMatch[1])) || stationCandidates[0] || "Unknown departure";
    const destination = (nachMatch && normalize(nachMatch[1])) || stationCandidates[1] || "Unknown destination";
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
      const chipText = chip && chip.shadowRoot ? normalize(chip.shadowRoot.textContent) : null;

      return {
        departureTime: firstScheduledTime(departureTimeTarget && departureTimeTarget.textContent),
        departureActualTime: secondScheduledTime(departureTimeTarget && departureTimeTarget.textContent),
        departureTimeTarget,
        arrivalTime: firstScheduledTime(arrivalTimeTarget && arrivalTimeTarget.textContent),
        arrivalActualTime: secondScheduledTime(arrivalTimeTarget && arrivalTimeTarget.textContent),
        arrivalTimeTarget,
        from: stationNames[0] || null,
        to: stationNames[1] || null,
        transferText: transferEl ? normalize(transferEl.textContent) : null,
        chipText,
        // <ri-transport-chip> is a web component that hydrates its shadow DOM asynchronously;
        // a chip element with no text yet just hasn't finished hydrating (retry later), which
        // is different from a genuinely non-DB leg where the chip text simply won't match a
        // DB prefix once it's there.
        chipPending: Boolean(chip) && !chipText
      };
    });

    return legsFromAbschnittData(abschnittData);
  }

  // Pure core of parseReiseplanLegs, split out so it's testable without a DOM.
  function legsFromAbschnittData(abschnittData) {
    return abschnittData.map((leg) => ({
      departureTime: leg.departureTime,
      departureActualTime: leg.departureActualTime,
      departureTimeTarget: leg.departureTimeTarget,
      arrivalTime: leg.arrivalTime,
      arrivalActualTime: leg.arrivalActualTime,
      arrivalTimeTarget: leg.arrivalTimeTarget,
      from: leg.from,
      to: leg.to,
      transferMinutes: leg.transferText ? parseDurationMinutes(leg.transferText) : undefined,
      trainNumber: dbTrainNumberFromChipText(leg.chipText),
      chipPending: Boolean(leg.chipPending)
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
  async function handleReiseplanCard(card, legs) {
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

    const connectionByLegIndex = new Map((response.connections || []).map((c) => [c.afterLegIndex, c]));

    legs.forEach((leg, i) => {
      const info = legDisplayInfo(leg, response.legs[i], copy);
      const connection = connectionByLegIndex.get(i);
      const riskInfo = connection ? connectionRiskInfo(connection, copy) : null;
      const arrivalInfo = mergeWithRisk(info, riskInfo);
      // Departure and arrival are shown together in ONE modal regardless of which time was
      // clicked - a rider deciding whether a connection is safe needs both, not just whichever
      // side happened to be clicked.
      const modalInfo = buildModalInfo(leg, info, copy);

      // Never rewrite the departure time - someone glancing at it needs the real scheduled
      // time to catch their train, not our estimate of when it might actually leave.
      applyTarget(leg.departureTimeTarget, info, leg, copy, { isDeparture: true, modalInfo });
      applyTarget(leg.arrivalTimeTarget, arrivalInfo, leg, copy, { isDeparture: false, modalInfo });
    });
  }

  function buildModalInfo(leg, info, copy) {
    return {
      hint: info ? info.hint : null,
      departure: { plannedTime: leg.departureTime, actualTime: leg.departureActualTime },
      arrival: {
        plannedTime: leg.arrivalTime,
        actualTime: leg.arrivalActualTime,
        delayMinutes: info && info.kind === "inline" ? info.delayMinutes : null,
        worstCase: info && info.kind === "inline" ? info.worstCase : null
      }
    };
  }

  function legDisplayInfo(leg, legResult, copy) {
    if (!legResult) {
      return null;
    }
    if (!leg.trainNumber) {
      return { kind: "marker", markerClass: "bahn-delay-overlay__time-hint--no-data", label: copy.unavailableMarker, hint: copy.nonDbLeg };
    }

    const total = typeof legResult.estimatedDelayMinutes === "number" ? legResult.estimatedDelayMinutes : null;
    if (total === null) {
      return { kind: "marker", markerClass: "bahn-delay-overlay__time-hint--delayed", label: copy.unavailableMarker, hint: copy.noData };
    }

    const hint = `${leg.trainNumber}: +${total} ${copy.minute}, ${
      Math.round((legResult.cancellationProbability || 0) * 100)
    }% ${copy.cancellationRisk}`;
    return {
      kind: "inline",
      status: total === 0 ? "on-time" : "delayed",
      hint,
      delayMinutes: total,
      worstCase: legResult.estimatedDelayMinutesHigh
    };
  }

  const CONNECTION_RISK_COPY = {
    unknown: (copy) => ["bahn-delay-overlay__time-hint--risk-unknown", "?", copy.connectionRiskUnknown],
    high: (copy) => ["bahn-delay-overlay__time-hint--delayed", "⚠", copy.connectionRiskHigh],
    tight: (copy) => ["bahn-delay-overlay__time-hint--risk-tight", "⚠", copy.connectionRiskTight]
  };

  function connectionRiskInfo(connection, copy) {
    const marker = CONNECTION_RISK_COPY[connection.risk];
    if (!marker) {
      return null; // "ok": buffer comfortably covers the predicted delay, nothing to flag
    }
    const [markerClass, label, hint] = marker(copy);
    return { markerClass, label, hint };
  }

  function mergeWithRisk(info, riskInfo) {
    if (!riskInfo) {
      return info;
    }
    if (!info) {
      return { kind: "marker", markerClass: riskInfo.markerClass, label: riskInfo.label, hint: riskInfo.hint };
    }
    return { ...info, hint: `${info.hint}\n${riskInfo.hint}` };
  }

  // Click (not hover) opens the detail modal - a single click target per time element
  // instead of a hover tooltip avoids the overlapping-tooltip problem for good, and
  // makes room to show the last-month delay history alongside the current estimate.
  function applyTarget(target, info, leg, copy, { isDeparture = false, modalInfo = null } = {}) {
    if (!target || !info) {
      return;
    }
    target.dataset.delayOverlayAnnotated = "true";
    if (info.kind === "inline") {
      const scheduledTime = firstScheduledTime(target.textContent);
      const displayDelay = typeof info.worstCase === "number" ? info.worstCase : info.delayMinutes;
      const status = displayDelay === 0 ? "on-time" : "delayed";
      // Never rewrite the departure time itself - only the arrival time (which is what
      // actually matters for judging connection risk) shows the worst-case-adjusted clock
      // value at a glance; the departure always shows the real scheduled time.
      if (!isDeparture) {
        target.textContent = formatEstimatedTime(scheduledTime, displayDelay);
      }
      target.classList.add(
        "bahn-delay-overlay__estimated-time",
        `bahn-delay-overlay__estimated-time--${status}`,
        "bahn-delay-overlay__estimated-time--clickable"
      );
      target.setAttribute("aria-label", info.hint);
      target.addEventListener("click", () => openDetailModal(leg, modalInfo || info, copy));
    } else {
      const span = document.createElement("span");
      span.className = `bahn-delay-overlay__time-hint bahn-delay-overlay__time-hint--clickable ${info.markerClass}`;
      span.textContent = ` (${info.label})`;
      span.setAttribute("aria-label", info.hint);
      span.addEventListener("click", () => openDetailModal(leg, modalInfo || info, copy));
      target.append(span);
    }
  }

  function closeDetailModal() {
    const existing = document.getElementById("bahn-delay-overlay-modal");
    if (existing) {
      existing.remove();
      document.removeEventListener("keydown", closeDetailModalOnEscape);
    }
  }

  function closeDetailModalOnEscape(event) {
    if (event.key === "Escape") {
      closeDetailModal();
    }
  }

  // One labeled section ("Possible delay at departure/arrival") with whatever data is
  // actually available for that point - bahn.de's own already-known real-time delay if it
  // has one, else our own prediction (average + worst case). Returns [] when there's
  // nothing at all to say about that point (e.g. departure hasn't happened yet and we don't
  // predict departure delay ourselves).
  function renderTimeSection(point, heading, copy) {
    if (!point || !point.plannedTime) {
      return [];
    }

    const lines = [];
    if (point.actualTime && point.actualTime !== point.plannedTime) {
      const officialLine = document.createElement("p");
      officialLine.className = "bahn-delay-overlay__modal-times bahn-delay-overlay__modal-times--official";
      officialLine.textContent = `${point.plannedTime} → ${point.actualTime}`;
      lines.push(officialLine);
    } else if (typeof point.delayMinutes === "number") {
      const predictedLine = document.createElement("p");
      predictedLine.className = "bahn-delay-overlay__modal-times bahn-delay-overlay__modal-times--prediction";
      predictedLine.textContent = `${point.plannedTime} → ${formatEstimatedTime(point.plannedTime, point.delayMinutes)}`;
      lines.push(predictedLine);

      if (typeof point.worstCase === "number" && point.worstCase > point.delayMinutes) {
        const worstCaseLine = document.createElement("p");
        worstCaseLine.className = "bahn-delay-overlay__modal-times bahn-delay-overlay__modal-times--prediction";
        worstCaseLine.textContent = copy.worstCaseSentence(
          formatEstimatedTime(point.plannedTime, point.worstCase),
          point.delayMinutes
        );
        lines.push(worstCaseLine);
      }
    }

    if (!lines.length) {
      return [];
    }
    const sectionHeading = document.createElement("h4");
    sectionHeading.className = "bahn-delay-overlay__modal-history-heading";
    sectionHeading.textContent = heading;
    return [sectionHeading, ...lines];
  }

  async function openDetailModal(leg, info, copy) {
    closeDetailModal();

    const overlay = document.createElement("div");
    overlay.id = "bahn-delay-overlay-modal";
    overlay.className = "bahn-delay-overlay__modal-backdrop";
    overlay.addEventListener("click", (event) => {
      if (event.target === overlay) {
        closeDetailModal();
      }
    });

    const dialog = document.createElement("div");
    dialog.className = "bahn-delay-overlay__modal";
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");

    const closeButton = document.createElement("button");
    closeButton.type = "button";
    closeButton.className = "bahn-delay-overlay__modal-close";
    closeButton.textContent = "×";
    closeButton.setAttribute("aria-label", copy.modalClose);
    closeButton.addEventListener("click", closeDetailModal);

    const title = document.createElement("h3");
    title.className = "bahn-delay-overlay__modal-title";
    title.textContent = `${leg.from || "?"} → ${leg.to || "?"}`;

    const elements = [closeButton, title];

    const arrivalWorstTime = info.arrival && typeof info.arrival.worstCase === "number"
      ? formatEstimatedTime(info.arrival.plannedTime, info.arrival.worstCase)
      : null;
    if (arrivalWorstTime) {
      const subtitle = document.createElement("p");
      subtitle.className = "bahn-delay-overlay__modal-subtitle";
      subtitle.textContent = copy.arrivalWorstCaseSubtitle(arrivalWorstTime);
      elements.push(subtitle);
    }

    elements.push(
      ...renderTimeSection(info.departure, copy.possibleDelayAtDeparture, copy),
      ...renderTimeSection(info.arrival, copy.possibleDelayAtArrival, copy)
    );

    const summary = document.createElement("pre");
    summary.className = "bahn-delay-overlay__modal-summary";
    summary.textContent = info.hint;
    elements.push(summary);

    const historySection = document.createElement("div");
    historySection.className = "bahn-delay-overlay__modal-history";
    historySection.textContent = copy.historyLoading;
    elements.push(historySection);

    dialog.append(...elements);
    overlay.append(dialog);
    document.body.append(overlay);
    document.addEventListener("keydown", closeDetailModalOnEscape);

    if (!leg.trainNumber) {
      historySection.textContent = copy.historyUnavailableNonDb;
      return;
    }

    try {
      const events = await fetchHistory(leg.trainNumber, leg.to);
      renderHistoryList(historySection, events, copy);
    } catch (error) {
      historySection.textContent = `${copy.historyUnavailable}\n${error.message}`;
    }
  }

  function historyEventLine(event, copy) {
    const date = event.date ? new Date(event.date).toLocaleDateString() : "?";
    const statusText = event.cancelled
      ? copy.historyCancelled
      : typeof event.delayMinutes === "number"
        ? `+${event.delayMinutes} ${copy.minute}`
        : "?";
    return `${date} — ${event.station || ""}: ${statusText}`;
  }

  // Only the worst known delays, not a full chronological log - and nothing at all
  // (not even an empty-state message) when there's none to show.
  function renderHistoryList(container, events, copy) {
    container.textContent = "";

    const worstDelays = events
      .filter((event) => !event.cancelled && typeof event.delayMinutes === "number" && event.delayMinutes > 0)
      .sort((a, b) => b.delayMinutes - a.delayMinutes)
      .slice(0, 5);

    if (!worstDelays.length) {
      container.remove();
      return;
    }

    const heading = document.createElement("h4");
    heading.className = "bahn-delay-overlay__modal-history-heading";
    heading.textContent = copy.worstDelaysHeading;
    const list = document.createElement("ul");
    list.className = "bahn-delay-overlay__modal-history-list";
    for (const event of worstDelays) {
      const item = document.createElement("li");
      item.textContent = historyEventLine(event, copy);
      list.append(item);
    }
    container.append(heading, list);
  }

  async function fetchHistory(trainNumber, station) {
    const { number } = splitTrainNumber(trainNumber);
    const result = await browser.runtime.sendMessage({
      type: "history-request",
      query: { trainNumber: number, station: station || "" }
    });
    if (!result || !result.ok) {
      throw new Error((result && result.error) || "Local backend request failed");
    }
    return result.estimate.events || [];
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
    const totalLine = hasTotal
      ? `${journey.trainNumber}: +${total} ${copy.minute} ${copy.total}${partial ? ` (${copy.partial})` : ""}, ${
          cancellationProbability === null ? "?" : Math.round(cancellationProbability * 100)
        }% ${copy.cancellationRisk}`
      : `${journey.trainNumber}: ${copy.noData}`;
    // A single-leg journey's per-leg breakdown just repeats the total line above it, so
    // only show the breakdown when there's more than one leg to actually break down.
    const legs = legsData.length > 1
      ? legsData
          .map((leg) => {
            if (typeof leg.estimatedDelayMinutes !== "number") {
              return `${leg.from} → ${copy.noData}`;
            }
            return `${leg.from} → +${leg.estimatedDelayMinutes} ${copy.minute} (${Math.round((leg.cancellationProbability || 0) * 100)}% ${copy.cancellationRisk})`;
          })
          .join("\n")
      : null;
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
    const legDelaysHigh = (estimate.legs || []).map((leg) =>
      typeof leg.estimatedDelayMinutesHigh === "number" ? leg.estimatedDelayMinutesHigh : null
    );
    const meta = { trainNumber: journey.trainNumber, from: journey.departure, to: journey.destination };
    const renderedEstimate = { hint, legDelays, legDelaysHigh, copy, reimbursementEligible, meta };
    estimatesByTrain.set(canonicalTrainNumber(journey.trainNumber), {
      trainNumber: journey.trainNumber,
      estimate: renderedEstimate
    });
    applyEstimateToTrain(journey.trainNumber, renderedEstimate);
  }

  function renderError(card, error, journey) {
    const copy = getCopy();
    const meta = { trainNumber: journey.trainNumber, from: journey.departure, to: journey.destination };
    attachHints(card, `${copy.unavailable}\n${error.message}`, null, copy, false, false, meta);
  }

  // Click (not hover) opens the same detail modal Reiseplan legs use - see applyTarget.
  function attachHints(card, hint, legDelays, copy, reimbursementEligible, showOriginalTime = false, meta, legDelaysHigh) {
    const timeTargets = findTimeTargets(card);
    if (timeTargets.length === 0) {
      return;
    }

    // One shared modal for the whole journey (departure + arrival together) regardless of
    // which time was clicked - a rider deciding whether a connection is safe needs both.
    const arrivalIndex = timeTargets.length - 1;
    const modalInfo = {
      hint,
      departure: { plannedTime: normalize(timeTargets[0].textContent), actualTime: null },
      arrival: {
        plannedTime: normalize(timeTargets[arrivalIndex].textContent),
        actualTime: null,
        delayMinutes: delayForTimeTarget(arrivalIndex, timeTargets.length, legDelays),
        worstCase: delayForTimeTarget(arrivalIndex, timeTargets.length, legDelaysHigh)
      }
    };

    for (const [index, timeTarget] of timeTargets.entries()) {
      const delayMinutes = delayForTimeTarget(index, timeTargets.length, legDelays);
      if (typeof delayMinutes === "number") {
        const plannedTime = normalize(timeTarget.textContent);
        const worstCase = delayForTimeTarget(index, timeTargets.length, legDelaysHigh);
        timeTarget.dataset.delayOverlayAnnotated = "true";

        if (showOriginalTime) {
          const status = delayMinutes === 0 ? "on-time" : "delayed";
          renderDetailTime(timeTarget, plannedTime, delayMinutes, status, hint, meta, copy, modalInfo);
        } else {
          // The red/clickable time itself IS the worst-case time (not the average) - that's
          // the number that actually matters for judging connection risk at a glance, without
          // having to click through to the modal for it. Except the departure time (index 0,
          // first in document order): that one never gets rewritten, so it always shows the
          // real scheduled time someone needs to actually catch their train.
          const isDeparture = index === 0;
          const displayDelay = typeof worstCase === "number" ? worstCase : delayMinutes;
          const status = displayDelay === 0 ? "on-time" : "delayed";
          if (!isDeparture) {
            timeTarget.textContent = formatEstimatedTime(plannedTime, displayDelay);
          }
          timeTarget.classList.add(
            "bahn-delay-overlay__estimated-time",
            `bahn-delay-overlay__estimated-time--${status}`,
            "bahn-delay-overlay__estimated-time--clickable"
          );
          timeTarget.setAttribute("aria-label", hint);
          timeTarget.addEventListener("click", () => openDetailModal(meta, modalInfo, copy));
        }
        continue;
      }

      timeTarget.dataset.delayOverlayAnnotated = "true";
      const noDataHint = Array.isArray(legDelays) && legDelays.length > 0 ? copy.noData : hint;
      const hintTarget = document.createElement("span");
      hintTarget.className = "bahn-delay-overlay__time-hint bahn-delay-overlay__time-hint--delayed bahn-delay-overlay__time-hint--clickable";
      hintTarget.textContent = ` (${copy.unavailableMarker})`;
      hintTarget.setAttribute("aria-label", noDataHint);
      hintTarget.addEventListener("click", () => openDetailModal(meta, { kind: "inline", hint: noDataHint }, copy));
      timeTarget.append(hintTarget);
    }

    if (reimbursementEligible && timeTargets.length > 0) {
      attachReimbursementHint(timeTargets[timeTargets.length - 1], copy, hint, meta);
    }
  }

  function renderDetailTime(timeTarget, plannedTime, delayMinutes, status, hint, meta, copy, info) {
    const original = document.createElement("span");
    original.className = "bahn-delay-overlay__original-time";
    original.textContent = plannedTime;

    const estimated = document.createElement("span");
    estimated.className = [
      "bahn-delay-overlay__estimated-time",
      `bahn-delay-overlay__estimated-time--${status}`,
      "bahn-delay-overlay__estimated-time--clickable"
    ].join(" ");
    estimated.textContent = formatEstimatedTime(plannedTime, delayMinutes);
    estimated.setAttribute("aria-label", hint);
    estimated.addEventListener("click", () => openDetailModal(meta, info, copy));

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
        isDetailScope(scope),
        estimate.meta,
        estimate.legDelaysHigh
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

  function attachReimbursementHint(timeTarget, copy, hint, meta) {
    const reimbursement = document.createElement("span");
    reimbursement.className = "bahn-delay-overlay__reimbursement-hint bahn-delay-overlay__time-hint--clickable";
    reimbursement.textContent = ` · ${copy.reimbursementMarker}`;
    reimbursement.setAttribute("aria-label", hint);
    reimbursement.addEventListener("click", () => openDetailModal(meta, { kind: "inline", hint }, copy));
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
    // The overlay's own UI should match the user's browser language, not bahn.de's page
    // language - bahn.de declares lang="de" even for users with an English browser, which
    // used to force German copy on everyone regardless of their actual preference.
    const language = (navigator.language || document.documentElement.lang || "en").toLowerCase();
    if (language.startsWith("de")) {
      return {
        estimatedDelay: "Geschätzte Verspätung",
        minute: "Min.",
        total: "insgesamt",
        cancellationRisk: "Ausfallwahrscheinlichkeit",
        // A p90 prediction IS the delay threshold for the worst 10% of cases, not a
        // per-trip "10% chance this one is worse" - phrase it as the statistical
        // definition it actually is, not a probability-of-this-trip framing.
        worstCaseSentence: (worstTime, avgDelay) =>
          `${worstTime} ist die Mindestverspätung der schlimmsten 10 % der Fälle; die durchschnittliche Verspätung auf dieser Strecke beträgt ${avgDelay} Min.`,
        arrivalWorstCaseSubtitle: (worstTime) => `Ankunft im schlimmsten Fall: ${worstTime}`,
        possibleDelayAtDeparture: "Mögliche Verspätung bei Abfahrt",
        possibleDelayAtArrival: "Mögliche Verspätung bei Ankunft",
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
        connectionRiskTight: "Knapper Anschluss: die erwartete Verspätung lässt kaum Puffer für den Umstieg.",
        modalClose: "Schließen",
        historyLoading: "Lade Verspätungshistorie…",
        historyUnavailableNonDb: "Kein DB-Zug erkannt – keine Historie verfügbar.",
        historyUnavailable: "Verspätungshistorie nicht verfügbar",
        historyCancelled: "ausgefallen",
        worstDelaysHeading: "Größte Verspätungen der letzten 30 Tage"
      };
    }

    return {
      estimatedDelay: "Estimated delay",
      minute: "min",
      total: "total",
      cancellationRisk: "cancellation chance",
      worstCaseSentence: (worstTime, avgDelay) =>
        `${worstTime} is the minimum delay in the worst 10% of cases; average delay on this route is ${avgDelay} min.`,
      arrivalWorstCaseSubtitle: (worstTime) => `Worst-case arrival: ${worstTime}`,
      possibleDelayAtDeparture: "Possible delay at departure",
      possibleDelayAtArrival: "Possible delay at arrival",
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
      connectionRiskTight: "Tight connection: the expected delay leaves little buffer for the transfer.",
      modalClose: "Close",
      historyLoading: "Loading delay history…",
      historyUnavailableNonDb: "No DB train detected – no history available.",
      historyUnavailable: "Delay history unavailable",
      historyCancelled: "cancelled",
      worstDelaysHeading: "Worst delays over the last 30 days"
    };
  }

  function normalize(value) {
    return (value || "").replace(/\s+/g, " ").trim();
  }

  // bahn.de sometimes renders its own real-time delay as a second clock time inside the
  // same element ("17:19 17:24" = planned then actual) instead of a single "17:19" - take
  // only the first one (the scheduled time) for our own calculations, or formatEstimatedTime
  // can't parse the string at all and silently leaves it unchanged.
  function firstScheduledTime(value) {
    const match = normalize(value).match(/\b([01]?\d|2[0-3]):[0-5]\d\b/);
    return match ? match[0] : normalize(value);
  }

  // The second time in that same pair, when present - bahn.de's own already-known real-time
  // delay, worth showing on its own (distinct from our predicted worst case) rather than
  // discarding it.
  function secondScheduledTime(value) {
    const matches = [...normalize(value).matchAll(/\b(?:[01]?\d|2[0-3]):[0-5]\d\b/g)];
    return matches[1] ? matches[1][0] : null;
  }

  // Matches bahn.de's duration lines in both the abbreviated ("5min", "5h 5min") and
  // spelled-out German ("4 Stunden 4 Minuten") forms bahn.de renders depending on
  // context - a line that's ONLY a duration is never a station name.
  function isDurationLine(value) {
    return (
      /^(?:\d+\s*h\s*)?\d+\s*min$/i.test(value) ||
      /^\d+\s*h$/i.test(value) ||
      /^\d+\s*stunden?\s*(?:\d+\s*minuten?)?$/i.test(value) ||
      /^\d+\s*minuten?$/i.test(value)
    );
  }

  function trainNumbersIn(text) {
    return [...new Set(
      [...text.matchAll(/\b(ICE|IC|EC|RE|RB|S)\s?\d{1,5}\b/g)].map((match) => match[0])
    )];
  }

  // ponytail: export the pure parsing core for the Node self-check below; browsers never
  // define `module`, so this never runs there and boot() still fires normally.
  if (typeof module !== "undefined" && module.exports) {
    module.exports = { legsFromAbschnittData, parseDurationMinutes, dbTrainNumberFromChipText, trainNumbersIn, isDurationLine, parseJourney, historyEventLine, firstScheduledTime, secondScheduledTime };
  } else {
    boot();
  }
})();
