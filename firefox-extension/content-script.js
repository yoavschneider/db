(function () {
  const API_URL = "http://localhost:8080/api/v1/estimate";
  const CARD_SELECTOR = "section, article, li, div";
  const MAX_CARDS = 8;
  const SCAN_INTERVAL_MS = 2500;

  let scanTimer = null;

  function boot() {
    scan();
    scanTimer = window.setInterval(scan, SCAN_INTERVAL_MS);
  }

  async function scan() {
    const candidates = findJourneyCards();
    for (const card of candidates) {
      if (card.dataset.delayOverlayProcessed === "true") {
        continue;
      }

      const journey = parseJourney(card);
      if (!journey) {
        continue;
      }

      card.dataset.delayOverlayProcessed = "true";

      try {
        const estimate = await fetchEstimate(journey);
        renderEstimate(card, journey, estimate);
      } catch (error) {
        renderError(card, error);
      }
    }
  }

  function findJourneyCards() {
    const nodes = Array.from(document.querySelectorAll(CARD_SELECTOR));
    return nodes
      .filter((node) => {
        if (!(node instanceof HTMLElement)) {
          return false;
        }

        if (node.dataset.delayOverlayRoot === "true") {
          return false;
        }

        const text = normalize(node.innerText);
        if (!text || text.length > 500) {
          return false;
        }

        return /\bICE\b|\bIC\b|\bEC\b|\bRE\b|\bRB\b|\bS\b/.test(text) && /\d{1,2}:\d{2}/.test(text);
      })
      .slice(0, MAX_CARDS);
  }

  function parseJourney(card) {
    const rawText = card.innerText || "";
    const text = normalize(rawText);
    if (!text) {
      return null;
    }

    const trainMatch = text.match(/\b(ICE|IC|EC|RE|RB|S)\s?\d{1,5}\b/);
    const timeMatches = [...text.matchAll(/\b(\d{1,2}:\d{2})\b/g)].map((match) => match[1]);

    if (!trainMatch || timeMatches.length < 2) {
      return null;
    }

    const stationCandidates = rawText
      .split("\n")
      .map((value) => normalize(value))
      .filter((value) => value && !/\d{1,2}:\d{2}/.test(value) && !/^\d+\s*(min|h)$/.test(value));

    const departure = stationCandidates[0] || "Unknown departure";
    const destination = stationCandidates[1] || "Unknown destination";

    return {
      trainNumber: trainMatch[0],
      departure,
      destination,
      legs: [
        {
          from: departure,
          to: destination
        }
      ]
    };
  }

  async function fetchEstimate(journey) {
    const response = await fetch(API_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify(journey)
    });

    if (!response.ok) {
      throw new Error("Backend returned " + response.status);
    }

    return response.json();
  }

  function renderEstimate(card, journey, estimate) {
    const overlay = buildOverlay();
    const total = estimate.totalEstimatedDelayMinutes || 0;
    const legMarkup = (estimate.legs || [])
      .map((leg) => {
        return `<li>${escapeHTML(leg.from)} -> ${escapeHTML(leg.to)}: +${leg.estimatedDelayMinutes} min</li>`;
      })
      .join("");

    overlay.innerHTML = [
      `<div class="bahn-delay-overlay__title">Estimated delay</div>`,
      `<div class="bahn-delay-overlay__summary">${escapeHTML(journey.trainNumber)}: +${total} min total</div>`,
      `<ul class="bahn-delay-overlay__legs">${legMarkup}</ul>`,
      `<div class="bahn-delay-overlay__disclaimer">Experimental estimate from local mock backend.</div>`
    ].join("");

    attachOverlay(card, overlay);
  }

  function renderError(card, error) {
    const overlay = buildOverlay();
    overlay.innerHTML = [
      `<div class="bahn-delay-overlay__title">Estimated delay unavailable</div>`,
      `<div class="bahn-delay-overlay__summary">${escapeHTML(error.message)}</div>`,
      `<div class="bahn-delay-overlay__disclaimer">Start the local backend on port 8080.</div>`
    ].join("");

    attachOverlay(card, overlay);
  }

  function buildOverlay() {
    const overlay = document.createElement("aside");
    overlay.className = "bahn-delay-overlay";
    overlay.dataset.delayOverlayRoot = "true";
    return overlay;
  }

  function attachOverlay(card, overlay) {
    if (!(card instanceof HTMLElement)) {
      return;
    }

    if (getComputedStyle(card).position === "static") {
      card.style.position = "relative";
    }

    const existing = card.querySelector(".bahn-delay-overlay");
    if (existing) {
      existing.remove();
    }

    card.appendChild(overlay);
  }

  function normalize(value) {
    return (value || "").replace(/\s+/g, " ").trim();
  }

  function escapeHTML(value) {
    return String(value)
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;");
  }

  boot();
})();
