(function () {
  // ponytail: Chrome has no `browser` global; chrome.runtime.sendMessage without a
  // callback already returns a promise (Chrome 99+), so this shim is enough to run
  // this same file unmodified in the chrome-extension/ copy.
  const browser = globalThis.browser || globalThis.chrome;
  const CARD_SELECTOR = "section, article, li, div";
  const MAX_CARD_TEXT_LENGTH = 8000;
  const MAX_CARDS = 8;
  const SCAN_INTERVAL_MS = 2500;
  // Above this per-journey chance of a 60+ min delay, show a risk-adjusted price - matches
  // model_service's SPIKE_THRESHOLD_MIN=60 definition of a "spike".
  const PRICE_RISK_PROBABILITY_THRESHOLD = 0.1;
  const PRICE_RISK_DISCOUNT = 0.25;

  let scanTimer = null;
  const estimatesByTrain = new Map();

  // ponytail: real per-train predictions are currently unavailable (see [no-data] changes
  // above), so this overlay on bahn.de's own header logo just proves the extension is
  // running and gives a rough network-wide average instead. Swap AVERAGE_DELAY_MINUTES
  // for a live average once backend data is back.
  const AVERAGE_DELAY_MINUTES = 6;
  const PLUGIN_WEBSITE_URL = "https://yoavschneider.dev/projects/db";

  let logoOverlayEl = null;

  function boot() {
    repositionLogoOverlay();
    observeLogo();
    window.addEventListener("resize", scheduleReposition);
    scan();
    scanTimer = window.setInterval(scan, SCAN_INTERVAL_MS);
  }

  // bahn.de's SPA replaces/re-renders the header on navigation and hydration, which can
  // swap out the logo node (or just move it) well before the next SCAN_INTERVAL_MS poll
  // would catch it - watch for that and reposition immediately instead of waiting.
  let repositionScheduled = false;
  function scheduleReposition() {
    if (repositionScheduled) {
      return;
    }
    repositionScheduled = true;
    requestAnimationFrame(() => {
      repositionScheduled = false;
      repositionLogoOverlay();
    });
  }

  function observeLogo() {
    new MutationObserver(scheduleReposition).observe(document.body, { childList: true, subtree: true });
  }

  // bahn.de serves the logo as legacy "a.head__logo" markup pre-hydration, then swaps it
  // for its own Vue design-system icon (class "icon-db_rect") once the SPA takes over -
  // try both, and use the icon's clickable ancestor for a sane bounding box since the icon
  // itself is just the glyph.
  const LOGO_SELECTORS = ["a.head__logo", ".icon-db_rect"];

  function findVisibleLogo() {
    for (const selector of LOGO_SELECTORS) {
      const match = Array.from(document.querySelectorAll(selector)).find(
        (el) => el.offsetWidth > 0 && el.offsetHeight > 0
      );
      if (match) {
        return match.closest("a, button") || match;
      }
    }
    return null;
  }

  // Positioned as an absolutely-placed overlay tracking the logo's document position
  // (getBoundingClientRect + scroll offset) instead of being appended as a child of
  // bahn.de's own logo element - that avoids fighting bahn.de's own CSS (position/overflow/
  // stacking context) on an element we don't control. Absolute (not fixed) so it scrolls
  // natively with the page in the same paint as the real logo, instead of us re-computing
  // its position on every scroll event a frame late.
  function ensureLogoOverlayEl() {
    if (logoOverlayEl) {
      return logoOverlayEl;
    }
    const el = document.createElement("div");
    el.className = "bahn-delay-overlay__logo-fixed";

    const strike = document.createElement("span");
    strike.className = "bahn-delay-overlay__logo-strike";

    // A separate link (not the logo's own href="/") so hovering/clicking it points to the
    // plugin site instead of navigating home; stopPropagation keeps that click from also
    // triggering the logo's own home-navigation.
    const delta = document.createElement("a");
    delta.className = "bahn-delay-overlay__logo-delta";
    delta.href = PLUGIN_WEBSITE_URL;
    delta.target = "_blank";
    delta.rel = "noopener noreferrer";
    delta.title = "Bahn Delay Overlay";
    delta.textContent = `+${AVERAGE_DELAY_MINUTES}`;
    delta.addEventListener("click", (event) => event.stopPropagation());

    el.append(strike, delta);
    document.body.append(el);
    logoOverlayEl = el;
    return el;
  }

  function repositionLogoOverlay() {
    const logo = findVisibleLogo();
    const overlay = ensureLogoOverlayEl();
    if (!logo) {
      overlay.style.display = "none";
      return;
    }
    // Some bahn.de element (sticky header, cookie banner, ...) sits at the same max
    // z-index - on a tie, whichever is LAST in the DOM paints on top. Re-appending on
    // every reposition keeps this overlay last no matter what the SPA inserts later.
    if (document.body.lastElementChild !== overlay) {
      document.body.append(overlay);
    }
    const rect = logo.getBoundingClientRect();
    overlay.style.display = "block";
    overlay.style.left = `${rect.left + window.scrollX}px`;
    overlay.style.top = `${rect.top + window.scrollY}px`;
    overlay.style.width = `${rect.width}px`;
    overlay.style.height = `${rect.height}px`;
  }

  async function scan() {
    repositionLogoOverlay();

    // Reiseplan panels first: they carry the richer per-leg estimate (bahn.de's own official
    // times, not just our prediction). Once a summary row's time target is annotated it's
    // never revisited (see findTimeTargets), so the summary row must see this richer cache
    // BEFORE its own pass below, or it freezes onto its own poorer, separately-fetched
    // estimate forever and the two views permanently disagree on the same train's numbers.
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
        // No data available - just leave the page as bahn.de rendered it, no "unavailable" clutter.
        console.error("[bahn-delay-overlay] estimate failed for", journey.trainNumber, error);
      }
    }

    for (const [, { trainNumber, estimate }] of estimatesByTrain) {
      applyEstimateToTrain(trainNumber, estimate);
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
      // No data available - just leave the page as bahn.de rendered it, no "unavailable" clutter.
      console.error("[bahn-delay-overlay] itinerary estimate failed", error);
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

      applyTarget(leg.departureTimeTarget, info, leg, copy, { modalInfo });
      applyTarget(leg.arrivalTimeTarget, arrivalInfo, leg, copy, { modalInfo });

      // The collapsed summary row (a separate DOM element for the same train) and this
      // expanded Reiseplan panel used to fetch the same train's estimate independently via
      // two different endpoints, showing genuinely different modals (this Reiseplan panel
      // has bahn.de's own official departure/arrival times; the summary row never captured
      // those and fell back to guessing from its own prediction). Cache the FULL modalInfo
      // (not just the bare numbers) so the summary row's scan reuses this richer version
      // outright instead of rebuilding an inferior one from scratch.
      cacheLegEstimate(leg, info, modalInfo, copy);
    });
  }

  function cacheLegEstimate(leg, info, modalInfo, copy) {
    if (!leg.trainNumber) {
      return;
    }
    const legDelays = [info && info.kind === "inline" ? info.delayMinutes : null];
    const legDelaysHigh = [info && info.kind === "inline" ? info.worstCase : null];
    const meta = { trainNumber: leg.trainNumber, from: leg.from, to: leg.to };
    const reimbursementEligible = typeof legDelays[0] === "number" && legDelays[0] >= 60;
    estimatesByTrain.set(canonicalTrainNumber(leg.trainNumber), {
      trainNumber: leg.trainNumber,
      estimate: { hint: info ? info.hint : copy.noData, legDelays, legDelaysHigh, copy, reimbursementEligible, meta, modalInfo }
    });
  }

  function buildModalInfo(leg, info, copy) {
    return {
      hint: info ? info.hint : null,
      departure: {
        plannedTime: leg.departureTime,
        actualTime: leg.departureActualTime,
        worstCase: info && info.kind === "inline" ? info.worstCase : null
      },
      arrival: {
        plannedTime: leg.arrivalTime,
        actualTime: leg.arrivalActualTime,
        delayMinutes: info && info.kind === "inline" ? info.delayMinutes : null,
        worstCase: info && info.kind === "inline" ? info.worstCase : null,
        cancellationProbability: info && info.kind === "inline" ? info.cancellationProbability : null,
        spikeProbability: info && info.kind === "inline" ? info.spikeProbability : null
      }
    };
  }

  // Shared by the Reiseplan per-leg modal and the single-leg summary-row modal, so both
  // entry points into openDetailModal show the same summary line in the same format.
  function legSummaryLine(trainNumber, total, cancellationProbability, copy) {
    return `${trainNumber}: +${total} ${copy.minute}, ${Math.round((cancellationProbability || 0) * 100)}% ${copy.cancellationRisk}`;
  }

  function legDisplayInfo(leg, legResult, copy) {
    if (!legResult) {
      return null;
    }
    if (!leg.trainNumber) {
      return null; // non-DB leg, no prediction possible - stay silent, don't label it "unavailable"
    }

    const total = typeof legResult.estimatedDelayMinutes === "number" ? legResult.estimatedDelayMinutes : null;
    if (total === null) {
      return null; // no data for this train/route - stay silent
    }

    const hint = legSummaryLine(leg.trainNumber, total, legResult.cancellationProbability, copy);
    return {
      kind: "inline",
      status: total === 0 ? "on-time" : "delayed",
      hint,
      delayMinutes: total,
      worstCase: legResult.estimatedDelayMinutesHigh,
      cancellationProbability: legResult.cancellationProbability,
      spikeProbability: legResult.spikeProbability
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
  function applyTarget(target, info, leg, copy, { modalInfo = null } = {}) {
    if (!target || !info) {
      return;
    }
    target.dataset.delayOverlayAnnotated = "true";
    if (info.kind === "inline") {
      const scheduledTime = firstScheduledTime(target.textContent);
      const displayDelay = typeof info.worstCase === "number" ? info.worstCase : info.delayMinutes;
      const status = displayDelay === 0 ? "on-time" : "delayed";
      // Scheduled time stays visible (struck through) alongside the worst-case estimate,
      // for both departure and arrival - so a rider still sees the real scheduled time
      // to catch their train, without having to click through for the estimate.
      renderDetailTime(target, scheduledTime, displayDelay, status, info.hint, leg, copy, modalInfo || info);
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
  // Circular progress-ring gauge for the arrival cancellation chance, positioned top-right
  // of the modal - all interpolated values here are numbers we computed ourselves (never
  // user/page-controlled text), so building it via innerHTML is safe.
  function renderRiskGauge(pct, caption, color) {
    const size = 64;
    const stroke = 6;
    const radius = (size - stroke) / 2;
    const circumference = 2 * Math.PI * radius;
    const offset = circumference * (1 - Math.min(Math.max(pct, 0), 100) / 100);

    const wrapper = document.createElement("div");
    wrapper.className = "bahn-delay-overlay__modal-gauge";
    wrapper.setAttribute("role", "img");
    wrapper.setAttribute("aria-label", `${pct}% ${caption}`);
    wrapper.innerHTML = `
      <div class="bahn-delay-overlay__modal-gauge-ring">
        <svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
          <circle cx="${size / 2}" cy="${size / 2}" r="${radius}" fill="none" stroke="#e5e7eb" stroke-width="${stroke}" />
          <circle cx="${size / 2}" cy="${size / 2}" r="${radius}" fill="none" stroke="${color}" stroke-width="${stroke}"
            stroke-dasharray="${circumference}" stroke-dashoffset="${offset}" stroke-linecap="round"
            transform="rotate(-90 ${size / 2} ${size / 2})" />
        </svg>
        <span class="bahn-delay-overlay__modal-gauge-label">${pct}%</span>
      </div>
      <span class="bahn-delay-overlay__modal-gauge-caption">${caption}</span>
    `;
    return wrapper;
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

    const cancellationProbability = info.arrival && typeof info.arrival.cancellationProbability === "number"
      ? info.arrival.cancellationProbability
      : null;
    const spikeProbability = info.arrival && typeof info.arrival.spikeProbability === "number"
      ? info.arrival.spikeProbability
      : null;
    const gauges = document.createElement("div");
    gauges.className = "bahn-delay-overlay__modal-gauges";
    if (cancellationProbability !== null) {
      gauges.append(renderRiskGauge(Math.round(cancellationProbability * 100), copy.cancellationRisk, "#c62828"));
    }
    if (spikeProbability !== null) {
      gauges.append(renderRiskGauge(Math.round(spikeProbability * 100), copy.spikeRisk, "#e08b00"));
    }
    const gauge = gauges.childElementCount > 0 ? gauges : null;

    // Worst-case prediction by default, but once bahn.de has acknowledged a real delay
    // (actualTime known) that's ground truth - show it instead so title and body agree.
    const hasOfficialArrival = info.arrival && info.arrival.actualTime && info.arrival.actualTime !== info.arrival.plannedTime;
    const hasOfficialDeparture = info.departure && info.departure.actualTime && info.departure.actualTime !== info.departure.plannedTime;

    const departureClock = hasOfficialDeparture
      ? info.departure.actualTime
      : info.departure && info.departure.plannedTime && typeof info.departure.worstCase === "number"
        ? formatEstimatedTime(info.departure.plannedTime, info.departure.worstCase)
        : null;
    const arrivalClock = hasOfficialArrival
      ? info.arrival.actualTime
      : info.arrival && typeof info.arrival.worstCase === "number"
        ? formatEstimatedTime(info.arrival.plannedTime, info.arrival.worstCase)
        : null;

    // One combined "worst-case: departure -> arrival" row - a rider judging a connection
    // needs both ends at a glance, not two separate lines to cross-reference.
    const subtitleText = departureClock && arrivalClock
      ? copy.worstCaseRangeSubtitle(departureClock, arrivalClock)
      : arrivalClock
        ? (hasOfficialArrival ? copy.arrivalActualSubtitle(arrivalClock) : copy.arrivalWorstCaseSubtitle(arrivalClock))
        : null;

    const headerText = document.createElement("div");
    headerText.append(title);
    if (subtitleText) {
      const subtitle = document.createElement("p");
      subtitle.className = "bahn-delay-overlay__modal-subtitle";
      subtitle.textContent = subtitleText;
      headerText.append(subtitle);
    }

    // Gauge as a flex sibling of the title/subtitle (not absolutely positioned) so it can
    // never overlap content below it, regardless of how long the subtitle text runs.
    const header = document.createElement("div");
    header.className = "bahn-delay-overlay__modal-header";
    header.append(headerText);
    if (gauge) {
      header.append(gauge);
    }

    const elements = [closeButton, header];

    // Once bahn.de confirms a real delay, the subtitle switches to actual arrival time and
    // the planned time (still useful as a reference point) would otherwise never be shown.
    if (hasOfficialArrival && info.arrival.plannedTime) {
      const plannedLine = document.createElement("p");
      plannedLine.className = "bahn-delay-overlay__modal-times";
      plannedLine.textContent = copy.plannedArrivalCaption(info.arrival.plannedTime);
      elements.push(plannedLine);
    }

    // Average delay row - skipped once bahn.de has acknowledged a real delay (the subtitle
    // already shows that as ground truth) and when there's no prediction at all. This is the
    // one place delay/cancellation numbers are spelled out - no separate summary line repeating
    // the same figures.
    if (!hasOfficialArrival && info.arrival && typeof info.arrival.delayMinutes === "number") {
      const averageLine = document.createElement("p");
      averageLine.className = "bahn-delay-overlay__modal-times bahn-delay-overlay__modal-times--prediction";
      averageLine.textContent = `${info.arrival.plannedTime} → ${formatEstimatedTime(info.arrival.plannedTime, info.arrival.delayMinutes)} (${copy.averageDelayCaption(info.arrival.delayMinutes)})`;
      elements.push(averageLine);

      const explainer = document.createElement("p");
      explainer.className = "bahn-delay-overlay__modal-disclaimer";
      explainer.textContent = copy.modalExplainer;
      elements.push(explainer);
    }

    const disclaimer = document.createElement("p");
    disclaimer.className = "bahn-delay-overlay__modal-disclaimer";
    disclaimer.textContent = copy.disclaimer;
    elements.push(disclaimer);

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

  function departureTimeFromMatch(hhmm) {
    const match = (hhmm || "").match(/^(\d{1,2}):(\d{2})$/);
    if (!match) {
      return undefined;
    }
    const now = new Date();
    now.setHours(Number(match[1]), Number(match[2]), 0, 0);
    return now.toISOString();
  }

  // Uses the SAME /api/v1/estimate-itinerary endpoint and single-leg-array shape the
  // Reiseplan pipeline uses (a plain single-leg journey is just a one-leg itinerary) -
  // two different endpoints for what's conceptually the same request used to let the
  // collapsed summary row and the expanded Reiseplan panel show genuinely different
  // numbers for the same train, not just differently-formatted ones.
  async function fetchEstimate(journey) {
    const { type, number } = splitTrainNumber(journey.trainNumber);
    const payload = {
      legs: [{
        trainNumber: number,
        trainType: type,
        from: journey.departure || "",
        to: journey.destination || "",
        departureTime: journey.departureTime,
        transferMinutes: null
      }]
    };
    const result = await browser.runtime.sendMessage({ type: "estimate-itinerary", itinerary: payload });

    if (!result || !result.ok) {
      throw new Error((result && result.error) || "Local backend request failed");
    }

    return result.estimate;
  }

  function splitTrainNumber(combined) {
    const match = (combined || "").match(/^([A-Za-z]+)\s?(\d{1,5})$/);
    return match ? { type: match[1], number: match[2] } : { type: "unknown", number: combined };
  }

  // Built via the SAME legDisplayInfo function the Reiseplan pipeline uses (estimate is
  // itinerary-shaped now, see fetchEstimate) - one code path computing the numbers and the
  // hint text, so the summary row and a Reiseplan leg for the same train can't diverge.
  function renderEstimate(card, journey, estimate) {
    const copy = getCopy();
    const leg = { trainNumber: journey.trainNumber, from: journey.departure, to: journey.destination };
    const legResult = (estimate.legs || [])[0] || null;
    const info = legDisplayInfo(leg, legResult, copy);
    const hasInline = Boolean(info) && info.kind === "inline";

    const total = hasInline ? info.delayMinutes : null;
    const reimbursementEligible = typeof total === "number" && total >= 60;
    const hint = [info ? info.hint : copy.noData, reimbursementEligible ? copy.reimbursementHint : null]
      .filter(Boolean).join("\n");

    const legDelays = [hasInline ? info.delayMinutes : null];
    const legDelaysHigh = [hasInline ? info.worstCase : null];
    const legCancellation = [hasInline ? info.cancellationProbability : null];
    const legSpike = [hasInline ? info.spikeProbability : null];
    const meta = { trainNumber: journey.trainNumber, from: journey.departure, to: journey.destination };
    const renderedEstimate = { hint, legDelays, legDelaysHigh, legCancellation, legSpike, copy, reimbursementEligible, meta };
    estimatesByTrain.set(canonicalTrainNumber(journey.trainNumber), {
      trainNumber: journey.trainNumber,
      estimate: renderedEstimate
    });
    applyEstimateToTrain(journey.trainNumber, renderedEstimate);
  }

  // Click (not hover) opens the same detail modal Reiseplan legs use - see applyTarget.
  function attachHints(card, hint, legDelays, copy, reimbursementEligible, showOriginalTime = false, meta, legDelaysHigh, cachedModalInfo, legCancellation, legSpike) {
    const timeTargets = findTimeTargets(card);
    if (timeTargets.length === 0) {
      return;
    }

    // One shared modal for the whole journey (departure + arrival together) regardless of
    // which time was clicked - a rider deciding whether a connection is safe needs both.
    // Prefer the Reiseplan-built modalInfo when the cache has one (it has bahn.de's own
    // official times; this pipeline can't detect those from plain summary-row text at all) -
    // only fall back to building a plain prediction-only version when nothing richer exists.
    const arrivalIndex = timeTargets.length - 1;
    const modalInfo = cachedModalInfo || {
      hint,
      arrival: {
        plannedTime: normalize(timeTargets[arrivalIndex].textContent),
        actualTime: null,
        delayMinutes: delayForTimeTarget(arrivalIndex, timeTargets.length, legDelays),
        worstCase: delayForTimeTarget(arrivalIndex, timeTargets.length, legDelaysHigh),
        cancellationProbability: delayForTimeTarget(arrivalIndex, timeTargets.length, legCancellation),
        spikeProbability: delayForTimeTarget(arrivalIndex, timeTargets.length, legSpike)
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
        } else if (index !== 0) {
          // Top-level card: only the arrival gets the delay overlay. The departure time
          // is left completely untouched (no color, no click) - flagging it here risks
          // someone reading "delayed" and missing a train that's actually leaving on time.
          const displayDelay = typeof worstCase === "number" ? worstCase : delayMinutes;
          const status = displayDelay === 0 ? "on-time" : "delayed";
          timeTarget.textContent = formatEstimatedTime(plannedTime, displayDelay);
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

      // No data for this time - just leave it as bahn.de rendered it, no "unavailable" marker.
    }

    if (reimbursementEligible && timeTargets.length > 0) {
      attachReimbursementHint(timeTargets[timeTargets.length - 1], copy, hint, meta);
    }

    const spikeProbability = Array.isArray(legSpike)
      ? legSpike.filter((v) => typeof v === "number").reduce((max, v) => Math.max(max, v), -Infinity)
      : -Infinity;
    if (spikeProbability > PRICE_RISK_PROBABILITY_THRESHOLD) {
      const priceTarget = findPriceTarget(card);
      if (priceTarget) {
        attachPriceRiskHint(priceTarget, spikeProbability, copy);
      }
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
        estimate.legDelaysHigh,
        estimate.modalInfo,
        estimate.legCancellation,
        estimate.legSpike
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

  const PRICE_PATTERN = /(\d{1,3}(?:\.\d{3})*,\d{2})\s*€/;

  function parsePriceEUR(text) {
    const match = PRICE_PATTERN.exec(text || "");
    if (!match) {
      return null;
    }
    return Number.parseFloat(match[1].replace(/\./g, "").replace(",", "."));
  }

  function formatPriceEUR(value) {
    return `${value.toFixed(2).replace(".", ",")} €`;
  }

  // The one price line on a journey card (e.g. "ab 64,99 €") - found the same way
  // findTimeTargets locates a time, but never mutated: this only ever appends an
  // additional badge next to bahn.de's real price, never replaces or recolors it, since
  // this is a risk-adjusted estimate, not an actual discount bahn.de is granting.
  function findPriceTarget(card) {
    const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      if (node.parentElement && node.parentElement.closest("[data-delay-overlay-annotated='true']")) {
        continue;
      }
      if (!PRICE_PATTERN.test(node.textContent || "")) {
        continue;
      }
      const parent = node.parentElement;
      if (parent && normalize(parent.innerText) === normalize(node.textContent)) {
        return parent;
      }
      const hintTarget = document.createElement("span");
      hintTarget.textContent = node.textContent;
      node.replaceWith(hintTarget);
      return hintTarget;
    }
    return null;
  }

  function attachPriceRiskHint(priceTarget, spikeProbability, copy) {
    const price = parsePriceEUR(priceTarget.textContent);
    if (price === null) {
      return;
    }
    priceTarget.dataset.delayOverlayAnnotated = "true";
    const adjustedPrice = formatPriceEUR(price * (1 - PRICE_RISK_DISCOUNT));
    const probabilityPct = Math.round(spikeProbability * 100);

    const riskHint = document.createElement("span");
    riskHint.className = "bahn-delay-overlay__price-risk-hint";
    riskHint.textContent = ` · ${copy.priceRiskMarker(adjustedPrice)}`;
    riskHint.setAttribute("aria-label", copy.priceRiskHint(probabilityPct, adjustedPrice));
    riskHint.title = copy.priceRiskHint(probabilityPct, adjustedPrice);
    priceTarget.append(riskHint);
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
        minute: "Min.",
        total: "insgesamt",
        cancellationRisk: "Ausfallrisiko",
        spikeRisk: "Risiko einer Extremverspätung",
        averageDelayCaption: (avgDelay) => `Ø Verspätung: ${avgDelay} Min.`,
        // A p90 prediction IS the delay threshold for the worst 10% of cases, not a
        // per-trip "10% chance this one is worse" - phrase it as the statistical
        // definition it actually is, not a probability-of-this-trip framing.
        modalExplainer: "Die Verspätung im schlimmsten Fall basiert auf den 10 % der Fahrten mit der größten Verspätung. „Durchschnittliche Verspätung“ ist der typische Wert über alle Fahrten.",
        arrivalWorstCaseSubtitle: (worstTime) => `Ankunft im schlimmsten Fall: ${worstTime}`,
        arrivalActualSubtitle: (actualTime) => `Ankunft: ${actualTime}`,
        worstCaseRangeSubtitle: (departureTime, arrivalTime) => `Schlimmster Fall: ${departureTime} → ${arrivalTime}`,
        plannedArrivalCaption: (plannedTime) => `Geplante Ankunft: ${plannedTime}`,
        disclaimer: "Schätzung auf Basis historischer Daten, kein offizielles DB-Angebot.",
        noData: "Keine Daten für diesen Zug/diese Strecke",
        reimbursementMarker: "25 % Erstattung",
        reimbursementHint: "Voraussichtlich mindestens 60 Min. Verspätung am Ziel. Bei Einzelfahrkarten können 25 % des Fahrpreises erstattet werden.",
        priceRiskMarker: (adjustedPrice) => `Risikoausgleich: ${adjustedPrice}`,
        priceRiskHint: (probabilityPct, adjustedPrice) =>
          `${probabilityPct} % Risiko für eine Verspätung von 60+ Min. Risikoausgleichspreis (−25 %): ${adjustedPrice}.`,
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
      minute: "min",
      total: "total",
      cancellationRisk: "cancellation risk",
      spikeRisk: "big-delay risk",
      averageDelayCaption: (avgDelay) => `Ø delay: ${avgDelay} min`,
      // A p90 prediction IS the delay threshold for the worst 10% of cases, not a
      // per-trip "10% chance this one is worse" - phrase it as the statistical
      // definition it actually is, not a probability-of-this-trip framing.
      modalExplainer: "The worst-case delay is based on the 10% of trips with the biggest delay. \"Average delay\" is the typical value across all trips.",
      arrivalWorstCaseSubtitle: (worstTime) => `Worst-case arrival: ${worstTime}`,
      arrivalActualSubtitle: (actualTime) => `Arrival: ${actualTime}`,
      worstCaseRangeSubtitle: (departureTime, arrivalTime) => `Worst-case: ${departureTime} → ${arrivalTime}`,
      plannedArrivalCaption: (plannedTime) => `Planned arrival: ${plannedTime}`,
      disclaimer: "Estimate based on historical data, not an official DB source.",
      noData: "No data for this train/route",
      reimbursementMarker: "25% refund",
      reimbursementHint: "Expected arrival delay of at least 60 minutes. Single tickets may qualify for a 25% fare refund.",
      priceRiskMarker: (adjustedPrice) => `risk-adjusted: ${adjustedPrice}`,
      priceRiskHint: (probabilityPct, adjustedPrice) =>
        `${probabilityPct}% chance of a 60+ min delay. Risk-adjusted price (−25%): ${adjustedPrice}.`,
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
    module.exports = { legsFromAbschnittData, parseDurationMinutes, dbTrainNumberFromChipText, trainNumbersIn, isDurationLine, parseJourney, historyEventLine, firstScheduledTime, secondScheduledTime, parsePriceEUR, formatPriceEUR };
  } else {
    boot();
  }
})();
