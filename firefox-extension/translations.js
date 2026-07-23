// Loaded as a separate content script before content-script.js (see manifest.json), so this
// top-level const is visible there too - content scripts in the same isolated world share one
// global scope even though they're listed as separate files.
const TRANSLATIONS = {
  de: {
    minute: "Min.",
    total: "insgesamt",
    cancellationRisk: "Ausfallrisiko",
    riskLow: "gering",
    averageDelayCaption: (avgDelay) => `Ø Verspätung: ${avgDelay} Min.`,
    // A p90 prediction IS the delay threshold for the worst 10% of cases, not a
    // per-trip "10% chance this one is worse" - phrase it as the statistical
    // definition it actually is, not a probability-of-this-trip framing.
    modalExplainer: "Die Verspätung im schlimmsten Fall basiert auf den 10 % der Fahrten mit der größten Verspätung. „Durchschnittliche Verspätung“ ist der typische Wert über alle Fahrten.",
    arrivalActualSubtitle: (actualTime) => `Ankunft: ${actualTime}`,
    worstCaseRangeSubtitle: (plannedTime, worstCaseTime) => `Schlimmster Fall: ${plannedTime} → ${worstCaseTime}`,
    missedConnectionSubtitle: (station) => `Schlimmster Fall: Anschluss in ${station} verpasst.`,
    plannedArrivalCaption: (plannedTime) => `Geplante Ankunft: ${plannedTime}`,
    disclaimer: "Schätzung auf Basis historischer Daten, kein offizielles DB-Angebot.",
    noData: "Keine Daten für diesen Zug/diese Strecke",
    multiLegExpandHint: "Karte ausklappen, um eine Schätzung zu sehen.",
    reimbursementMarker: "25 % Erstattung",
    reimbursementHint: "Voraussichtlich mindestens 60 Min. Verspätung am Ziel. Bei Einzelfahrkarten können 25 % des Fahrpreises erstattet werden.",
    priceRiskMarker: (adjustedPrice) => `Risikoausgleich: ${adjustedPrice}`,
    priceRiskHint: (probabilityPct, adjustedPrice) =>
      `${probabilityPct} % Risiko für eine Verspätung von 60+ Min. Risikoausgleichspreis (−25 %): ${adjustedPrice}.`,
    nonDbLeg: "Kein DB-Zug erkannt (z. B. Thalys/Eurostar/TGV) – keine Verspätungsprognose verfügbar.",
    legsHeading: "Etappen",
    remainingLegs: "verbleibende Etappen",
    connectionAverageNote: (avgRemaining) => `im Schnitt ${avgRemaining} Min.`,
    changeIcon: "⇄",
    changeAtLabel: (station) => `Umstieg in ${station}`,
    connectionRiskUnknown: "Anschlussrisiko unbekannt: keine Verspätungsdaten für die vorherige Etappe.",
    connectionRiskHigh: "Anschluss gefährdet (schlimmster Fall): die erwartete Verspätung übersteigt die Umstiegszeit, selbst wenn der Anschlusszug pünktlich fährt.",
    connectionRiskTight: "Knapper Anschluss (schlimmster Fall): die erwartete Verspätung lässt kaum Puffer für den Umstieg, selbst wenn der Anschlusszug pünktlich fährt.",
    connectionRiskOk: "Anschluss komfortabel: selbst im schlimmsten Fall bleibt genug Puffer für den Umstieg.",
    connectionLikelyMiss: "Anschluss im schlimmsten Fall wahrscheinlich verpasst (unter 5 Minuten Umstiegszeit).",
    modalClose: "Schließen",
    historyLoading: "Lade Verspätungshistorie…",
    historyUnavailableNonDb: "Kein DB-Zug erkannt – keine Historie verfügbar.",
    historyUnavailable: "Verspätungshistorie nicht verfügbar",
    historyCancelled: "ausgefallen",
    worstDelaysHeading: "Größte Verspätungen der letzten 30 Tage"
  },
  en: {
    minute: "min",
    total: "total",
    cancellationRisk: "cancellation risk",
    riskLow: "low",
    averageDelayCaption: (avgDelay) => `Ø delay: ${avgDelay} min`,
    // A p90 prediction IS the delay threshold for the worst 10% of cases, not a
    // per-trip "10% chance this one is worse" - phrase it as the statistical
    // definition it actually is, not a probability-of-this-trip framing.
    modalExplainer: "The worst-case delay is based on the 10% of trips with the biggest delay. \"Average delay\" is the typical value across all trips.",
    arrivalActualSubtitle: (actualTime) => `Arrival: ${actualTime}`,
    worstCaseRangeSubtitle: (plannedTime, worstCaseTime) => `Worst-case: ${plannedTime} → ${worstCaseTime}`,
    missedConnectionSubtitle: (station) => `Worst case: missed connection at ${station}.`,
    plannedArrivalCaption: (plannedTime) => `Planned arrival: ${plannedTime}`,
    disclaimer: "Estimate based on historical data, not an official DB source.",
    noData: "No data for this train/route",
    multiLegExpandHint: "Expand the card to see an estimation.",
    reimbursementMarker: "25% refund",
    reimbursementHint: "Expected arrival delay of at least 60 minutes. Single tickets may qualify for a 25% fare refund.",
    priceRiskMarker: (adjustedPrice) => `risk-adjusted: ${adjustedPrice}`,
    priceRiskHint: (probabilityPct, adjustedPrice) =>
      `${probabilityPct}% chance of a 60+ min delay. Risk-adjusted price (−25%): ${adjustedPrice}.`,
    nonDbLeg: "No DB train detected (e.g. Thalys/Eurostar/TGV) – no delay prediction available.",
    legsHeading: "Legs",
    remainingLegs: "remaining legs",
    connectionAverageNote: (avgRemaining) => `average ${avgRemaining} min`,
    changeIcon: "⇄",
    changeAtLabel: (station) => `Change at ${station}`,
    connectionRiskUnknown: "Connection risk unknown: no delay data for the previous leg.",
    connectionRiskHigh: "Connection at risk (worst case): the expected delay exceeds the transfer time, even if the connecting train itself leaves on time.",
    connectionRiskTight: "Tight connection (worst case): the expected delay leaves little buffer for the transfer, even if the connecting train itself leaves on time.",
    connectionRiskOk: "Comfortable connection: plenty of buffer for the transfer, even in the worst case.",
    connectionLikelyMiss: "Likely to miss this connection (<5 minutes change time), in worst case.",
    modalClose: "Close",
    historyLoading: "Loading delay history…",
    historyUnavailableNonDb: "No DB train detected – no history available.",
    historyUnavailable: "Delay history unavailable",
    historyCancelled: "cancelled",
    worstDelaysHeading: "Worst delays over the last 30 days"
  }
};

// Node self-check (see content-script.js's own module.exports) has no <script> loading order,
// so hand it the same object directly instead of relying on a global.
if (typeof module !== "undefined" && module.exports) {
  module.exports = TRANSLATIONS;
}
