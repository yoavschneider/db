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
  // Keyed by the ordered sequence of DB train numbers in a multi-leg itinerary (see
  // itineraryKeyFromTrainNumbers) - lets the collapsed summary row pick up the real per-leg
  // estimate once the rider expands the Reiseplan panel for that same trip, instead of being
  // stuck showing the "expand for estimate" hint forever.
  const estimatesByItinerary = new Map();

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

      if (journey.isMultiLeg) {
        // A transfer's own leg only has its own from/to a click away in the expanded
        // Reiseplan panel - faking a single-leg estimate off just the first train's number
        // would misreport the whole trip, so point at the real per-leg numbers instead.
        // If the rider already expanded that Reiseplan panel (see estimatesByItinerary),
        // show the real numbers right away instead of the hint.
        const cachedItinerary = estimatesByItinerary.get(journey.itineraryKey);
        if (cachedItinerary) {
          applyEstimateToItinerary(journey.itineraryKey, cachedItinerary);
        } else {
          renderMultiLegHint(card);
        }
        continue;
      }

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

    for (const [itineraryKey, estimate] of estimatesByItinerary) {
      applyEstimateToItinerary(itineraryKey, estimate);
    }
  }

  // ponytail: the collapsed summary card and the expanded Reiseplan panel are
  // separate, non-nested DOM elements that can render the same train number
  // with different whitespace/casing - normalize before using it as a cache
  // key, or the mismatch causes a duplicate /api/v1/estimate request.
  function canonicalTrainNumber(raw) {
    return (raw || "").replace(/\s+/g, "").toUpperCase();
  }

  // Identifies a multi-leg itinerary by its ordered sequence of DB train numbers - the
  // collapsed summary row (parseJourney) and the expanded Reiseplan panel (handleReiseplanCard)
  // compute this from their own independent data and meet in the middle via estimatesByItinerary.
  function itineraryKeyFromTrainNumbers(trainNumbers) {
    return trainNumbers.filter(Boolean).map(canonicalTrainNumber).join(">");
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

    // A single result row - even with a transfer or two - only ever lists a handful of
    // distinct trains and clock times. Without this upper bound, a wrapper div around
    // SEVERAL rows also satisfies ">= 1 train", and findJourneyCards' ancestor-exclusion
    // filter would then prefer that wrapper over the real per-row card, swallowing it.
    const trainCount = trainNumbersIn(text).length;
    const timeCount = (text.match(/\b\d{1,2}:\d{2}\b/g) || []).length;
    return trainCount >= 1 && trainCount <= 4 && timeCount >= 2 && timeCount <= 6;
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

    // A leg run by a non-DB operator (Nightjet "NJ", EuroNight "EN", TGV, ...) never matches
    // trainNumbersIn's DB-only prefix list, so counting recognized train numbers alone
    // undercounts legs and can misclassify a real multi-leg itinerary as single-leg - sending
    // it down the wrong (single-train) estimate pipeline instead of the shared trip-wide modal
    // every other leg uses (see isMultiLeg below). bahn.de's own transfer-count wording
    // ("2 Umstiege" / "2 Transfers") is a locale-independent-enough signal that doesn't depend
    // on recognizing every operator's chip format.
    const transferCountMatch = text.match(/\b(\d+)\s*(?:Umstiege?|Transfers?)\b/i);
    const hasTransfer = Boolean(transferCountMatch && Number(transferCountMatch[1]) > 0);

    // bahn.de labels these lines explicitly ("Von: Berlin Hbf" / "Nach: Lyon Part Dieu" in
    // German, "From: Berlin Hbf" / "To: Lyon Part Dieu" in English), which is far more
    // reliable than guessing from arbitrary lines - the fallback below has repeatedly
    // picked up duration text, prices, and section headings as fake "station names" since
    // none of those are reliably distinguishable by shape alone.
    const vonMatch = rawText.match(/^\s*(?:Von|From):\s*(.+)$/im);
    const nachMatch = rawText.match(/^\s*(?:Nach|To):\s*(.+)$/im);

    // Regression: on a card with its "Details" expanded and no Von:/Nach: labels anywhere
    // (bahn.de's own itinerary sub-panel just lists station names plainly), the fallback
    // below picked up the price line ("from €73.99") and the "Mode of transport" column
    // label as the first two candidates, producing a modal titled "from €73.99 → Mode of
    // transport" instead of the real station names further down the card.
    const stationCandidates = rawText
      .split("\n")
      .map((value) => normalize(value))
      .filter((value) =>
        value &&
        !/\d{1,2}:\d{2}/.test(value) &&
        !isDurationLine(value) &&
        !/^dauer\b/i.test(value) &&
        !/^duration\b/i.test(value) &&
        !/[€$]/.test(value) &&
        !/^mode of transport$/i.test(value) &&
        !/^verkehrsmittel$/i.test(value) &&
        !/^(?:ICE|IC|EC|RE|RB|S|NJ|EN|TGV)\s?\d{1,5}$/i.test(value) &&
        /[a-zA-ZÀ-ÿ]/.test(value)
      );

    const departure = (vonMatch && normalize(vonMatch[1])) || stationCandidates[0] || "Unknown departure";
    const destination = (nachMatch && normalize(nachMatch[1])) || stationCandidates[1] || "Unknown destination";
    return {
      // Cards with a transfer (1+ Umstieg) list every leg's train number, but the collapsed
      // summary row only ever exposes the overall departure/destination and times - not the
      // interim stations/times where legs actually split, so there's no real route to predict
      // on here (see isMultiLeg below - those cards get a "expand for estimate" hint instead).
      trainNumber: trainNumbers[0],
      isMultiLeg: trainNumbers.length > 1 || hasTransfer,
      itineraryKey: itineraryKeyFromTrainNumbers(trainNumbers),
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
      const stationNameTargets = Array.from(el.querySelectorAll(".verbindungs-halt-bahnhofsinfos__name"));
      const stationNames = stationNameTargets.map((n) => normalize(n.textContent));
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
        fromNameTarget: stationNameTargets[0] || null,
        toNameTarget: stationNameTargets[1] || null,
        transferText: transferEl ? normalize(transferEl.textContent) : null,
        transferTimeTarget: transferEl,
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
    return abschnittData.map((leg, i) => {
      // The final leg's arrival IS the trip's destination - there's no transfer after it by
      // definition, whatever stray element bahn.de's own markup might put there (e.g. a
      // platform note or walking-directions block reusing similar structure/classes to a
      // real transfer). Without this, that got misread as a connection risk on the
      // destination's own arrival time.
      const isFinalLeg = i === abschnittData.length - 1;
      return {
        departureTime: leg.departureTime,
        departureActualTime: leg.departureActualTime,
        departureTimeTarget: leg.departureTimeTarget,
        arrivalTime: leg.arrivalTime,
        arrivalActualTime: leg.arrivalActualTime,
        arrivalTimeTarget: leg.arrivalTimeTarget,
        from: leg.from,
        to: leg.to,
        fromNameTarget: leg.fromNameTarget,
        toNameTarget: leg.toNameTarget,
        transferMinutes: isFinalLeg || !leg.transferText ? undefined : parseDurationMinutes(leg.transferText),
        transferTimeTarget: isFinalLeg ? null : leg.transferTimeTarget,
        trainNumber: dbTrainNumberFromChipText(leg.chipText),
        chipPending: Boolean(leg.chipPending)
      };
    });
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
  // On int.bahn.de, a regional leg's chip instead reads "RE7 (11178)to Flensburg" - "RE7" is
  // just the customer-facing line brand, the parenthesised number is DB's actual train number
  // (the one the backend's own IRIS-derived data is keyed by, see db-timetables-poller's
  // train_number field) - using the line brand there finds no matching train and silently
  // drops that leg's estimate.
  function dbTrainNumberFromChipText(text) {
    const match = (text || "").match(/^([A-Za-z]+)\s?(\d{1,5})\s*(?:\((\d{1,6})\))?/);
    if (!match || !/^(ICE|IC|EC|RE|RB|S)$/i.test(match[1])) {
      return null;
    }
    return `${match[1]} ${match[3] || match[2]}`;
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

    // First pass: compute each leg's own info/risk (needed for the shared modal below) without
    // touching the DOM yet, since the shared modal needs the LAST leg's data even though it's
    // used for the FIRST leg's targets too.
    const legEntries = legs.map((leg, i) => {
      const info = legDisplayInfo(leg, response.legs[i], copy);
      const connection = connectionByLegIndex.get(i);
      const riskInfo = connection ? connectionRiskInfo(connection, copy) : null;
      return { leg, info, connection, riskInfo };
    });
    // A walking transfer (see legsFromAbschnittData) has no train of its own to be late -
    // its own worst-case/remaining-buffer numbers below should reflect the REAL leg you're
    // actually arriving on just before it, exactly like any other change (matches the same
    // fix server-side for its qualitative risk, see connectionRisk's delaySource).
    for (let i = 1; i < legEntries.length; i++) {
      const { leg } = legEntries[i];
      if (!leg.from && !leg.to) {
        legEntries[i].info = legEntries[i - 1].info;
      }
    }

    const lastEntry = legEntries[legEntries.length - 1];
    const firstLeg = legs[0];
    const lastLeg = lastEntry.leg;
    const lastLegInfo = lastEntry.info;

    // ONE modal for the WHOLE trip - every leg's departure, arrival, and transfer opens the
    // SAME modal (same title, same overall arrival, same "Legs" list), not a different one
    // per leg. A rider judging any part of this trip needs the same overall picture, not a
    // patchwork that changes depending on exactly which time they happened to click.
    const tripLeg = { trainNumber: lastLeg.trainNumber, from: firstLeg.from, to: lastLeg.to };
    const tripModalInfo = buildModalInfo(lastLeg, lastLegInfo, copy);
    tripModalInfo.legs = buildTripBreakdown(legEntries, copy);
    // A transfer with 5 min of buffer or less (see missedConnectionMinutes server-side) is
    // risky enough that the trip's worst case isn't just "later arrival" - it's "you don't
    // make a later connection at all", called out by name wherever it happens in the trip.
    // "tight" (6-15 min) is still worth a warning, but isn't treated as a miss.
    const riskyIndex = legEntries.findIndex(({ connection }) => connection && connection.risk === "high");
    if (riskyIndex !== -1) {
      // A walking transfer (see buildTripBreakdown) has no station of its own - fall back to
      // the nearest preceding real leg's arrival, or the missed-connection line reads "at ?".
      for (let i = riskyIndex; i >= 0; i--) {
        if (legEntries[i].leg.to) {
          tripModalInfo.missedConnectionStation = legEntries[i].leg.to;
          break;
        }
      }
    }

    legEntries.forEach(({ leg, info, connection, riskInfo }) => {
      const arrivalInfo = mergeWithRisk(info, riskInfo);

      applyTarget(leg.departureTimeTarget, info, tripLeg, copy, { modalInfo: tripModalInfo });
      applyTarget(leg.arrivalTimeTarget, arrivalInfo, tripLeg, copy, { modalInfo: tripModalInfo });
      // riskInfo also gets folded into the arrival time's hover text above, but that's
      // invisible whenever the arrival already has its own delay estimate to show - so flag
      // it visibly right on the "14 min Umstieg" line too, where a rider is actually looking.
      const worstCaseDelay = info && info.kind === "inline"
        ? (typeof info.worstCase === "number" ? info.worstCase : info.delayMinutes)
        : null;
      const remainingBuffer = connection && typeof worstCaseDelay === "number"
        ? connection.transferMinutes - worstCaseDelay
        : null;
      applyConnectionRiskMarker(leg.transferTimeTarget, riskInfo, remainingBuffer, tripLeg, copy, tripModalInfo, connection && connection.risk === "high");

      // The collapsed summary row (a separate DOM element for the same train) fetches this
      // same leg's train independently elsewhere on the page (a genuinely different, unrelated
      // trip using the same train number) - that reuse is per-LEG, not per-trip, so it keeps
      // its own from/to/modal instead of this trip's shared one (and skips the trip-wide
      // "Legs" breakdown, which wouldn't make sense out of context).
      cacheLegEstimate(leg, info, buildModalInfo(leg, info, copy), copy);
    });

    // Same "off-script in the worst case" treatment as the modal's collapsed remaining-legs
    // chain, right on the Reiseplan panel itself - cross out every station name AND time past
    // the missed connection so it reads as unreachable at a glance, not just inside the modal.
    // Runs AFTER the loop above (which already colored these same times with their own delay
    // estimate) so this crossed-out version wins instead of being overwritten by it - just
    // adding a CSS class to bahn.de's own elements didn't reliably override its own styling.
    if (riskyIndex !== -1) {
      const missedHint = copy.missedConnectionSubtitle(tripModalInfo.missedConnectionStation);
      for (let i = riskyIndex + 1; i < legEntries.length; i++) {
        const { leg } = legEntries[i];
        for (const target of [leg.fromNameTarget, leg.toNameTarget, leg.departureTimeTarget, leg.arrivalTimeTarget]) {
          markUnreachable(target, missedHint);
        }
      }
    }

    // The trip's OVERALL arrival is just the last leg's own arrival - cache it under the
    // full itinerary's train-number sequence so a matching collapsed summary row (which only
    // ever shows that one overall arrival time) can pick it up too, see estimatesByItinerary.
    if (legs.length > 1 && lastLegInfo && lastLegInfo.kind === "inline") {
      const itineraryKey = itineraryKeyFromTrainNumbers(legs.map((leg) => leg.trainNumber));
      const reimbursementEligible = typeof lastLegInfo.delayMinutes === "number" && lastLegInfo.delayMinutes >= 60;
      estimatesByItinerary.set(itineraryKey, {
        hint: lastLegInfo.hint,
        legDelays: [lastLegInfo.delayMinutes],
        legDelaysHigh: [lastLegInfo.worstCase],
        legCancellation: [lastLegInfo.cancellationProbability],
        legSpike: [lastLegInfo.spikeProbability],
        copy,
        reimbursementEligible,
        meta: tripLeg,
        modalInfo: tripModalInfo
      });
    }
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
        actualTime: leg.departureActualTime
      },
      arrival: {
        plannedTime: leg.arrivalTime,
        actualTime: leg.arrivalActualTime,
        delayMinutes: info && info.kind === "inline" ? info.delayMinutes : null,
        worstCase: info && info.kind === "inline" ? info.worstCase : null,
        cancellationProbability: info && info.kind === "inline" ? info.cancellationProbability : null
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
    // Red, not just amber, for "tight" too - a transfer with 10 min of buffer or less left in
    // the worst case is risky enough to flag the same as one that's already blown, not merely
    // "worth a glance".
    tight: (copy) => ["bahn-delay-overlay__time-hint--delayed", "⚠", copy.connectionRiskTight],
    // Still shown (green), not suppressed - the modal's "Changes" list already shows every
    // connection's realistic buffer regardless of risk, so the page itself must match that or
    // a comfortable connection just looks silently un-updated ("wasn't updated") next to it.
    ok: (copy) => ["bahn-delay-overlay__time-hint--on-time", "✓", copy.connectionRiskOk]
  };

  function connectionRiskInfo(connection, copy) {
    const marker = CONNECTION_RISK_COPY[connection.risk];
    if (!marker) {
      return null;
    }
    const [markerClass, label, hint] = marker(copy);
    return { markerClass, label, hint };
  }

  // Puts the risk marker directly on the "14 min Umstieg" transfer line itself, not just
  // folded into the arrival time's hover text (see caller) - a rider scanning for whether
  // their transfer is safe is looking at this line, not the arrival clock.
  // "high"/"tight"/"unknown" -> the SAME crossed-out-original/colored-estimate styling used
  // for departure and arrival times (see renderDetailTime) - one visual language for "a time
  // got worse", instead of a second one just for transfers.
  function riskStatusSuffix(riskInfo) {
    return riskInfo.markerClass.replace("bahn-delay-overlay__time-hint--", "");
  }

  // REPLACES the target's content with a fresh crossed-out span, rather than just adding a
  // class to bahn.de's own element - a plain classList.add on their native markup didn't
  // reliably override their own styling, the same reason every other visual override in this
  // file (see renderDetailTime) replaces content instead of decorating what's already there.
  function markUnreachable(target, hint) {
    if (!target) {
      return;
    }
    const span = document.createElement("span");
    span.className = "bahn-delay-overlay__station-unreachable";
    span.textContent = target.textContent;
    if (hint) {
      span.title = hint;
      span.setAttribute("aria-label", hint);
    }
    target.replaceChildren(span);
  }

  // One row per leg (worst-case arrival) interleaved with one row per change (worst-case
  // remaining buffer) - the modal's "Legs" section. Once a change is risky enough to flag as a
  // missed connection, everything after it is off-script in the worst case: the exact times on
  // those later legs wouldn't mean anything, so they're collapsed into a single station chain
  // instead of pretending to predict them individually.
  function buildTripBreakdown(legEntries, copy) {
    const rows = [];
    // A walking transfer between two trains (see legsFromAbschnittData) is its own
    // abschnitt block with no station names or train number of its own - it's a change,
    // not a leg to ride, so it gets no "leg" row of its own (which would otherwise show
    // as a nonsensical "? → ?: ? → ?"). Its change/connection row still shows, labeled
    // with the nearest real leg's station since it has none of its own.
    let lastKnownStation = null;
    for (let i = 0; i < legEntries.length; i++) {
      const { leg, info, connection, riskInfo } = legEntries[i];
      const isWalkOnly = !leg.from && !leg.to;
      if (!isWalkOnly) {
        const hasInline = Boolean(info) && info.kind === "inline";
        const arrivalWorstCase = hasInline && typeof info.worstCase === "number"
          ? formatEstimatedTime(leg.arrivalTime, info.worstCase)
          : leg.arrivalTime;
        rows.push({ type: "leg", from: leg.from, to: leg.to, departureTime: leg.departureTime, arrivalWorstCase });
        lastKnownStation = leg.to;
      }

      if (!connection) {
        continue;
      }

      const hasInline = Boolean(info) && info.kind === "inline";
      const station = leg.to || lastKnownStation;
      const worstCaseDelay = hasInline
        ? (typeof info.worstCase === "number" ? info.worstCase : info.delayMinutes)
        : null;
      const worstCaseRemaining = typeof worstCaseDelay === "number" ? connection.transferMinutes - worstCaseDelay : null;
      rows.push({
        type: "change",
        station,
        transferMinutes: connection.transferMinutes,
        // Clamped at 0 for display - a negative buffer just means "already gone", not a
        // meaningful count of minutes.
        worstCaseRemaining: typeof worstCaseRemaining === "number" ? Math.max(0, worstCaseRemaining) : null,
        averageRemaining: hasInline && typeof info.delayMinutes === "number" ? connection.transferMinutes - info.delayMinutes : null,
        statusSuffix: riskInfo ? riskStatusSuffix(riskInfo) : (typeof worstCaseRemaining === "number" ? "on-time" : "risk-unknown")
      });

      if (connection.risk === "high") {
        rows.push({
          type: "remaining-chain",
          chain: [station, ...legEntries.slice(i + 1).map((entry) => entry.leg.to).filter(Boolean)],
          hint: copy.missedConnectionSubtitle(station)
        });
        break;
      }
    }
    return rows;
  }

  function applyConnectionRiskMarker(transferTarget, riskInfo, remainingBufferMinutes, leg, copy, modalInfo, likelyMiss) {
    if (!transferTarget || !riskInfo) {
      return;
    }
    // Whenever the numbers are known, REPLACE the element's own text (bahn.de's "14 min")
    // with it crossed out next to what's realistically left of it - exactly like a departure/
    // arrival time (see renderDetailTime). Appending alongside the original instead of
    // replacing it just duplicated the number ("14min 14 min 5 min"). Falls back to the plain
    // risk label only for "unknown" (no worst-case delay to subtract).
    if (typeof remainingBufferMinutes === "number") {
      const displayRemaining = Math.max(0, remainingBufferMinutes);
      const hint = likelyMiss ? copy.connectionLikelyMiss : riskInfo.hint;

      const original = document.createElement("span");
      original.className = "bahn-delay-overlay__original-time";
      original.textContent = transferTarget.textContent;

      const estimated = document.createElement("span");
      estimated.className = [
        "bahn-delay-overlay__estimated-time",
        `bahn-delay-overlay__estimated-time--${riskStatusSuffix(riskInfo)}`,
        "bahn-delay-overlay__estimated-time--clickable",
        // On its own row and never split mid-number - a flex/grid ancestor (bahn.de's own
        // layout) can lay OUR two children out as a row regardless of "display: block" on one
        // of them, since flex/grid items ignore that - the wrapper below (which WE fully
        // control the layout of) is what actually guarantees the stack, this is just belt and
        // braces for a plain block ancestor.
        "bahn-delay-overlay__estimated-time--block"
      ].join(" ");
      estimated.textContent = `${displayRemaining} ${copy.minute}`;
      estimated.setAttribute("aria-label", hint);
      estimated.title = hint;
      estimated.addEventListener("click", () => openDetailModal(leg, modalInfo, copy));

      // original/estimated stacked - a span WE fully own, so it stacks regardless of what
      // layout mode (flex/grid/block) bahn.de's own ancestor element around it happens to use.
      const timesColumn = document.createElement("span");
      timesColumn.className = "bahn-delay-overlay__transfer-times";
      timesColumn.append(original, estimated);

      // bahn.de's actual DOM here (confirmed by inspecting the live page, not guessed):
      //   .verbindungs-fussweg__zeile                     <- the whole grey row (2 levels up)
      //     .verbindungs-abschnitt-zeile__zeit             <- transferTarget's PARENT (just "13min")
      //     .verbindungs-abschnitt-zeile__icons
      //     .verbindungs-abschnitt-zeile__description      <- "Umstieg" + their own "verlängern" button
      // transferTarget.parentElement is only the time column, NOT the row - that's why both
      // the row-wide highlight and the "likely to miss" label ended up stuck on the left before.
      const row = transferTarget.closest(".verbindungs-fussweg__zeile") || transferTarget.parentElement;

      // The WHOLE grey "Umstieg" row (not just the time on its left) turns yellow - but only
      // when the connection is actually at risk (tight/high), not a comfortable one - a class
      // added straight to bahn.de's own row container. Their own grey background sets a plain
      // (non-!important) color, so ours - later in the cascade and marked !important as
      // insurance - wins where a plain class alone didn't visibly show through earlier.
      if (riskStatusSuffix(riskInfo) === "delayed") {
        // Red for a likely miss (buffer <= 5 min, see missedConnectionMinutes server-side),
        // yellow for tight-but-not-lost (6-15 min).
        row.classList.add(likelyMiss
          ? "bahn-delay-overlay__transfer-row-highlight--red"
          : "bahn-delay-overlay__transfer-row-highlight");
      }

      const wrapper = document.createElement("span");

      if (likelyMiss) {
        const bang = document.createElement("span");
        bang.className = "bahn-delay-overlay__transfer-bang";
        bang.textContent = "!";
        bang.setAttribute("aria-label", hint);
        bang.title = hint;
        wrapper.append(bang);
      }
      wrapper.append(timesColumn);

      transferTarget.replaceChildren(wrapper);
      return;
    }

    const marker = document.createElement("span");
    marker.className = `bahn-delay-overlay__time-hint bahn-delay-overlay__time-hint--clickable ${riskInfo.markerClass}`;
    marker.textContent = ` (${riskInfo.label})`;
    marker.setAttribute("aria-label", riskInfo.hint);
    marker.title = riskInfo.hint;
    marker.addEventListener("click", () => openDetailModal(leg, modalInfo, copy));
    transferTarget.append(marker);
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
  // of the modal, built with createElement/createElementNS rather than innerHTML so no
  // dynamic markup parsing is involved (also keeps AMO's linter happy).
  // pct is the raw (unrounded) percentage - below 1% we show "low" rather than a
  // misleadingly precise "0%", since it's rounding noise, not an actual zero risk.
  function renderRiskGauge(pct, caption, color, lowLabel) {
    const size = 64;
    const stroke = 6;
    const radius = (size - stroke) / 2;
    const circumference = 2 * Math.PI * radius;
    const offset = circumference * (1 - Math.min(Math.max(pct, 0), 100) / 100);
    const label = pct > 0 && pct < 1 ? lowLabel : `${Math.round(pct)}%`;
    const svgNs = "http://www.w3.org/2000/svg";

    const wrapper = document.createElement("div");
    wrapper.className = "bahn-delay-overlay__modal-gauge";
    wrapper.setAttribute("role", "img");
    wrapper.setAttribute("aria-label", `${label} ${caption}`);

    const ring = document.createElement("div");
    ring.className = "bahn-delay-overlay__modal-gauge-ring";

    const svg = document.createElementNS(svgNs, "svg");
    svg.setAttribute("width", size);
    svg.setAttribute("height", size);
    svg.setAttribute("viewBox", `0 0 ${size} ${size}`);

    const track = document.createElementNS(svgNs, "circle");
    track.setAttribute("cx", size / 2);
    track.setAttribute("cy", size / 2);
    track.setAttribute("r", radius);
    track.setAttribute("fill", "none");
    track.setAttribute("stroke", "#e5e7eb");
    track.setAttribute("stroke-width", stroke);

    const arc = document.createElementNS(svgNs, "circle");
    arc.setAttribute("cx", size / 2);
    arc.setAttribute("cy", size / 2);
    arc.setAttribute("r", radius);
    arc.setAttribute("fill", "none");
    arc.setAttribute("stroke", color);
    arc.setAttribute("stroke-width", stroke);
    arc.setAttribute("stroke-dasharray", circumference);
    arc.setAttribute("stroke-dashoffset", offset);
    arc.setAttribute("stroke-linecap", "round");
    arc.setAttribute("transform", `rotate(-90 ${size / 2} ${size / 2})`);

    svg.append(track, arc);

    const labelEl = document.createElement("span");
    labelEl.className = "bahn-delay-overlay__modal-gauge-label";
    labelEl.textContent = label;

    ring.append(svg, labelEl);

    const captionEl = document.createElement("span");
    captionEl.className = "bahn-delay-overlay__modal-gauge-caption";
    captionEl.textContent = caption;

    wrapper.append(ring, captionEl);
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
    dialog.className = info.missedConnectionStation
      ? "bahn-delay-overlay__modal bahn-delay-overlay__modal--risk"
      : "bahn-delay-overlay__modal";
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
    const gauges = document.createElement("div");
    gauges.className = "bahn-delay-overlay__modal-gauges";
    if (cancellationProbability !== null) {
      gauges.append(renderRiskGauge(cancellationProbability * 100, copy.cancellationRisk, "#c62828", copy.riskLow));
    }
    const gauge = gauges.childElementCount > 0 ? gauges : null;

    // Worst-case prediction by default, but once bahn.de has acknowledged a real delay
    // (actualTime known) that's ground truth - show it instead so title and body agree.
    const hasOfficialArrival = info.arrival && info.arrival.actualTime && info.arrival.actualTime !== info.arrival.plannedTime;

    const arrivalClock = hasOfficialArrival
      ? info.arrival.actualTime
      : info.arrival && typeof info.arrival.worstCase === "number"
        ? formatEstimatedTime(info.arrival.plannedTime, info.arrival.worstCase)
        : null;

    // The arrival's OWN scheduled time against its OWN worst-case estimate - departure and
    // arrival are two different stations, so pairing them here read like a single (wrong)
    // range instead of "how much later could THIS arrival be". Skipped entirely when the
    // worst case is actually "you miss the connection at X" - that single line below says
    // more than a bare time range would, not an addition to it.
    const subtitleText = info.missedConnectionStation
      ? copy.missedConnectionSubtitle(info.missedConnectionStation)
      : arrivalClock
        ? (hasOfficialArrival ? copy.arrivalActualSubtitle(arrivalClock) : copy.worstCaseRangeSubtitle(info.arrival.plannedTime, arrivalClock))
        : null;

    const headerText = document.createElement("div");
    headerText.append(title);
    if (subtitleText) {
      const subtitle = document.createElement("p");
      subtitle.className = info.missedConnectionStation
        ? "bahn-delay-overlay__modal-subtitle bahn-delay-overlay__modal-subtitle--risk"
        : "bahn-delay-overlay__modal-subtitle";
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

    // One row per leg (worst-case arrival) and one row per change (worst-case remaining
    // buffer) - a rider can see the whole trip's worst case at a glance, not just whichever
    // leg's modal they happened to open. Once a change is risky enough to be a missed
    // connection, the rows after it collapse into a single "these stops are off-script" chain.
    if (Array.isArray(info.legs) && info.legs.length > 0) {
      const heading = document.createElement("p");
      heading.className = "bahn-delay-overlay__modal-subheading";
      heading.textContent = copy.legsHeading;
      elements.push(heading);

      const list = document.createElement("ul");
      list.className = "bahn-delay-overlay__modal-connections";
      for (const row of info.legs) {
        const item = document.createElement("li");

        if (row.type === "leg") {
          item.append(`${row.from || "?"} → ${row.to || "?"}: ${row.departureTime || "?"} → ${row.arrivalWorstCase || "?"}`);
        } else if (row.type === "change") {
          // Prefixed so a change row reads as distinct from a leg row at a glance, not just
          // "another station name with a colon" easy to mistake for a leg's own arrival.
          item.append(`${copy.changeIcon} ${copy.changeAtLabel(row.station || "?")}: `);
          if (typeof row.worstCaseRemaining === "number") {
            const original = document.createElement("span");
            original.className = "bahn-delay-overlay__original-time";
            original.textContent = `${row.transferMinutes} ${copy.minute}`;

            const estimated = document.createElement("span");
            estimated.className = `bahn-delay-overlay__estimated-time bahn-delay-overlay__estimated-time--${row.statusSuffix}`;
            estimated.textContent = `${row.worstCaseRemaining} ${copy.minute}`;

            item.append(original, " ", estimated);
            if (typeof row.averageRemaining === "number") {
              item.append(` (${copy.connectionAverageNote(row.averageRemaining)})`);
            }
          } else {
            item.append(`${row.transferMinutes} ${copy.minute}`);
          }
        } else if (row.type === "remaining-chain") {
          item.className = "bahn-delay-overlay__modal-connections-item--unreachable";
          item.textContent = `${row.chain.join(" → ")} (${copy.remainingLegs})`;
          if (row.hint) {
            item.title = row.hint;
          }
        }
        list.append(item);
      }
      elements.push(list);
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

  // A transfer's own from/to (and thus a real per-leg estimate) only exist once the rider
  // expands the Reiseplan panel - flag that instead of faking a whole-trip number here.
  // bahn.de's own "Details" control expands the Reiseplan panel for this row - clicking the
  // greyed-out arrival time should do exactly that, not just poke the row and hope.
  function findDetailsToggle(card) {
    const candidates = Array.from(card.querySelectorAll("button, a, [role='button']"));
    return candidates.find((el) => /^details$/i.test(normalize(el.textContent))) || null;
  }

  function expandCardDetails(card) {
    (findDetailsToggle(card) || card).click();
  }

  function renderMultiLegHint(card) {
    const copy = getCopy();
    const timeTargets = findTimeTargets(card);
    if (!timeTargets.length) {
      return;
    }
    const arrivalTarget = timeTargets[timeTargets.length - 1];
    // Styled and wired up directly on the SAME element findTimeTargets already returned -
    // no wrapping child span - so its text content is untouched and this element is still
    // found (and cleanly upgraded, see applyEstimateToItinerary's cleanup) once the rider
    // expands the Reiseplan panel for this trip and a real estimate becomes available.
    arrivalTarget.classList.add(
      "bahn-delay-overlay__estimated-time",
      "bahn-delay-overlay__estimated-time--risk-unknown",
      "bahn-delay-overlay__estimated-time--clickable",
      "bahn-delay-overlay__multileg-pending"
    );
    arrivalTarget.title = copy.multiLegExpandHint;
    arrivalTarget.setAttribute("aria-label", copy.multiLegExpandHint);
    const onClick = (event) => {
      event.stopPropagation();
      expandCardDetails(card);
    };
    arrivalTarget.addEventListener("click", onClick);
    arrivalTarget.__multiLegPendingHandler = onClick;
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

  // Same idea as applyEstimateToTrain, but matches a collapsed multi-leg summary row by its
  // whole ordered train-number sequence instead of a single train number.
  function applyEstimateToItinerary(itineraryKey, estimate) {
    const matchingScopes = Array.from(document.querySelectorAll(CARD_SELECTOR))
      .filter((node) => {
        if (!(node instanceof HTMLElement)) {
          return false;
        }

        const trainNumbers = trainNumbersIn(normalize(node.innerText));
        return trainNumbers.length > 1 && itineraryKeyFromTrainNumbers(trainNumbers) === itineraryKey;
      });

    const scopes = matchingScopes.filter(
      (node) => !matchingScopes.some((ancestor) => ancestor !== node && ancestor.contains(node))
    );

    for (const scope of scopes) {
      // Strip the pending "expand for estimate" styling/listener first - renderMultiLegHint
      // put it directly on the SAME element attachHints is about to restyle (not tracked by
      // the delayOverlayAnnotated flag attachHints checks), so it would otherwise leave stale
      // grey styling and a stale click-to-expand handler behind alongside the real numbers.
      for (const pending of scope.querySelectorAll(".bahn-delay-overlay__multileg-pending")) {
        pending.classList.remove(
          "bahn-delay-overlay__estimated-time--risk-unknown",
          "bahn-delay-overlay__estimated-time--clickable",
          "bahn-delay-overlay__multileg-pending"
        );
        pending.removeAttribute("title");
        pending.removeAttribute("aria-label");
        if (pending.__multiLegPendingHandler) {
          pending.removeEventListener("click", pending.__multiLegPendingHandler);
          delete pending.__multiLegPendingHandler;
        }
      }
      attachHints(
        scope,
        estimate.hint,
        estimate.legDelays,
        estimate.copy,
        estimate.reimbursementEligible,
        false,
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

  // TRANSLATIONS comes from translations.js, loaded as a separate content script before this
  // one (see manifest.json); in Node (this file's own self-check) there's no such loading
  // order, so fall back to requiring it directly.
  const translations = typeof TRANSLATIONS !== "undefined" ? TRANSLATIONS : require("./translations.js");

  function getCopy() {
    // The overlay's own UI should match the user's browser language, not bahn.de's page
    // language - bahn.de declares lang="de" even for users with an English browser, which
    // used to force German copy on everyone regardless of their actual preference.
    const language = (navigator.language || document.documentElement.lang || "en").toLowerCase();
    const supported = ["de", "cs", "da", "es", "fr", "it", "nl", "pl"];
    const match = supported.find((code) => language.startsWith(code));
    return translations[match || "en"];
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
  // spelled-out German ("4 Stunden 4 Minuten") and English ("4 hours 4 minutes") forms
  // bahn.de renders depending on context and locale - a line that's ONLY a duration is
  // never a station name.
  function isDurationLine(value) {
    return (
      /^(?:\d+\s*h\s*)?\d+\s*min$/i.test(value) ||
      /^\d+\s*h$/i.test(value) ||
      /^\d+\s*stunden?\s*(?:\d+\s*minuten?)?$/i.test(value) ||
      /^\d+\s*minuten?$/i.test(value) ||
      /^\d+\s*hours?\s*(?:\d+\s*minutes?)?$/i.test(value) ||
      /^\d+\s*minutes?$/i.test(value)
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
    module.exports = { legsFromAbschnittData, parseDurationMinutes, dbTrainNumberFromChipText, trainNumbersIn, isDurationLine, parseJourney, historyEventLine, firstScheduledTime, secondScheduledTime, parsePriceEUR, formatPriceEUR, buildTripBreakdown };
  } else {
    boot();
  }
})();
