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
        departureTime: normalize(departureTimeTarget && departureTimeTarget.textContent),
        departureTimeTarget,
        arrivalTime: normalize(arrivalTimeTarget && arrivalTimeTarget.textContent),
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
      departureTimeTarget: leg.departureTimeTarget,
      arrivalTime: leg.arrivalTime,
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
      applyTarget(leg.departureTimeTarget, info, leg, copy);

      const connection = connectionByLegIndex.get(i);
      const riskInfo = connection ? connectionRiskInfo(connection, copy) : null;
      // Both a leg's own delay hint and a connection-risk warning can apply to the same
      // arrival-time element; merge into one tooltip instead of stacking two independent
      // hint spans on top of each other (which used to render as overlapping tooltips).
      applyTarget(leg.arrivalTimeTarget, mergeWithRisk(info, riskInfo), leg, copy);
    });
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

    const hint = [
      `${leg.trainNumber}: +${total} ${copy.minute}${worstCaseFragment(legResult.estimatedDelayMinutesHigh, copy)}, ${
        Math.round((legResult.cancellationProbability || 0) * 100)
      }% ${copy.cancellationRisk}`,
      legResult.explanation || null
    ].filter(Boolean).join("\n");
    return { kind: "inline", status: total === 0 ? "on-time" : "delayed", hint };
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
  function applyTarget(target, info, leg, copy) {
    if (!target || !info) {
      return;
    }
    target.dataset.delayOverlayAnnotated = "true";
    if (info.kind === "inline") {
      target.classList.add(
        "bahn-delay-overlay__estimated-time",
        `bahn-delay-overlay__estimated-time--${info.status}`,
        "bahn-delay-overlay__estimated-time--clickable"
      );
      target.setAttribute("aria-label", info.hint);
      target.addEventListener("click", () => openDetailModal(leg, info, copy));
    } else {
      const span = document.createElement("span");
      span.className = `bahn-delay-overlay__time-hint bahn-delay-overlay__time-hint--clickable ${info.markerClass}`;
      span.textContent = ` (${info.label})`;
      span.setAttribute("aria-label", info.hint);
      span.addEventListener("click", () => openDetailModal(leg, info, copy));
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

    const summary = document.createElement("pre");
    summary.className = "bahn-delay-overlay__modal-summary";
    summary.textContent = info.hint;

    const historySection = document.createElement("div");
    historySection.className = "bahn-delay-overlay__modal-history";
    historySection.textContent = copy.historyLoading;

    dialog.append(closeButton, title, summary, historySection);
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

  function renderHistoryList(container, events, copy) {
    container.textContent = "";
    if (!events.length) {
      container.textContent = copy.historyEmpty;
      return;
    }

    const worstDelays = events
      .filter((event) => !event.cancelled && typeof event.delayMinutes === "number" && event.delayMinutes > 0)
      .sort((a, b) => b.delayMinutes - a.delayMinutes)
      .slice(0, 3);

    if (worstDelays.length) {
      const worstHeading = document.createElement("h4");
      worstHeading.className = "bahn-delay-overlay__modal-history-heading";
      worstHeading.textContent = copy.worstDelaysHeading;
      const worstList = document.createElement("ul");
      worstList.className = "bahn-delay-overlay__modal-history-list";
      for (const event of worstDelays) {
        const item = document.createElement("li");
        item.textContent = historyEventLine(event, copy);
        worstList.append(item);
      }
      container.append(worstHeading, worstList);
    }

    const heading = document.createElement("h4");
    heading.className = "bahn-delay-overlay__modal-history-heading";
    heading.textContent = copy.historyHeading;
    container.append(heading);

    const list = document.createElement("ul");
    list.className = "bahn-delay-overlay__modal-history-list";
    for (const event of events) {
      const item = document.createElement("li");
      item.textContent = historyEventLine(event, copy);
      list.append(item);
    }
    container.append(list);
  }

  async function fetchHistory(trainNumber, station) {
    const { number } = splitTrainNumber(trainNumber);
    const result = await browser.runtime.sendMessage({
      type: "history-request",
      query: { trainNumber: number, station: station || "", days: "30" }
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
    const totalHigh = hasTotal
      ? legsData.reduce(
          (sum, leg) => (typeof leg.estimatedDelayMinutesHigh === "number" ? (sum ?? 0) + leg.estimatedDelayMinutesHigh : sum),
          null
        )
      : null;
    const legs = legsData
      .map((leg) => {
        if (typeof leg.estimatedDelayMinutes !== "number") {
          return `${leg.from} → ${copy.noData}`;
        }
        const line = `${leg.from} → +${leg.estimatedDelayMinutes} ${copy.minute}${worstCaseFragment(leg.estimatedDelayMinutesHigh, copy)} (${Math.round((leg.cancellationProbability || 0) * 100)}% ${copy.cancellationRisk})`;
        return leg.explanation ? `${line}\n${leg.explanation}` : line;
      })
      .join("\n");
    const totalLine = hasTotal
      ? `${journey.trainNumber}: +${total} ${copy.minute} ${copy.total}${worstCaseFragment(totalHigh, copy)}${partial ? ` (${copy.partial})` : ""}, ${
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
    const info = { kind: "inline", hint };

    for (const [index, timeTarget] of timeTargets.entries()) {
      const delayMinutes = delayForTimeTarget(index, timeTargets.length, legDelays);
      if (typeof delayMinutes === "number") {
        const status = delayMinutes === 0 ? "on-time" : "delayed";
        const plannedTime = normalize(timeTarget.textContent);
        timeTarget.dataset.delayOverlayAnnotated = "true";

        if (showOriginalTime) {
          renderDetailTime(timeTarget, plannedTime, delayMinutes, status, hint, meta, copy);
        } else {
          timeTarget.textContent = formatEstimatedTime(plannedTime, delayMinutes);
          timeTarget.classList.add(
            "bahn-delay-overlay__estimated-time",
            `bahn-delay-overlay__estimated-time--${status}`,
            "bahn-delay-overlay__estimated-time--clickable"
          );
          timeTarget.setAttribute("aria-label", hint);
          timeTarget.addEventListener("click", () => openDetailModal(meta, info, copy));

          // Worst-case is otherwise only visible after clicking through to the modal;
          // showing it directly in the results list is what lets you judge connection
          // risk before drilling into any one journey.
          const worstCase = delayForTimeTarget(index, timeTargets.length, legDelaysHigh);
          if (typeof worstCase === "number" && worstCase > delayMinutes) {
            const worstCaseTag = document.createElement("span");
            worstCaseTag.className = "bahn-delay-overlay__worst-case-inline";
            worstCaseTag.textContent = ` (${copy.worstCase} +${worstCase})`;
            worstCaseTag.setAttribute("aria-label", hint);
            worstCaseTag.addEventListener("click", () => openDetailModal(meta, info, copy));
            timeTarget.append(worstCaseTag);
          }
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

  function renderDetailTime(timeTarget, plannedTime, delayMinutes, status, hint, meta, copy) {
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
    estimated.addEventListener("click", () => openDetailModal(meta, { kind: "inline", hint }, copy));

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

  // estimatedDelayMinutesHigh is the model's p90 quantile prediction (see model_service's
  // delay_minutes_p90_model), not a mean+std-dev guess - so "10% chance of a worse delay"
  // is a real calibrated probability, worth spelling out rather than showing a bare number.
  function worstCaseFragment(high, copy) {
    return typeof high === "number" ? ` (${copy.worstCase} +${high} ${copy.minute}, ${copy.worstCaseProbability})` : "";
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
        connectionRiskTight: "Knapper Anschluss: die erwartete Verspätung lässt kaum Puffer für den Umstieg.",
        modalClose: "Schließen",
        historyLoading: "Lade Verspätungshistorie…",
        historyUnavailableNonDb: "Kein DB-Zug erkannt – keine Historie verfügbar.",
        historyUnavailable: "Verspätungshistorie nicht verfügbar",
        historyEmpty: "Keine Fahrten in den letzten 30 Tagen gefunden.",
        historyHeading: "Verspätungen der letzten 30 Tage",
        historyCancelled: "ausgefallen",
        worstCase: "schlimmstenfalls",
        worstCaseProbability: "10 % Chance auf eine noch schlimmere Verspätung",
        worstDelaysHeading: "Größte Verspätungen der letzten 30 Tage"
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
      connectionRiskTight: "Tight connection: the expected delay leaves little buffer for the transfer.",
      modalClose: "Close",
      historyLoading: "Loading delay history…",
      historyUnavailableNonDb: "No DB train detected – no history available.",
      historyUnavailable: "Delay history unavailable",
      historyEmpty: "No trips found in the last 30 days.",
      historyHeading: "Delays over the last 30 days",
      historyCancelled: "cancelled",
      worstCase: "worst case",
      worstCaseProbability: "10% chance of a worse delay",
      worstDelaysHeading: "Worst delays over the last 30 days"
    };
  }

  function normalize(value) {
    return (value || "").replace(/\s+/g, " ").trim();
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
    module.exports = { legsFromAbschnittData, parseDurationMinutes, dbTrainNumberFromChipText, trainNumbersIn, isDurationLine, parseJourney, historyEventLine };
  } else {
    boot();
  }
})();
