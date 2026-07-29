const assert = require("assert");
const { legsFromAbschnittData, parseDurationMinutes, dbTrainNumberFromChipText, isDurationLine, parseJourney, historyEventLine, firstScheduledTime, secondScheduledTime, parsePriceEUR, formatPriceEUR, buildTripBreakdown } = require("./content-script.js");

// Real per-leg data as scraped from bahn.de's Reiseplan panel for Berlin -> Köln -> Bruxelles -> Lyon
// (.verbindungs-abschnitt elements; chipText comes from the <ri-transport-chip> shadow root).
const ABSCHNITT_DATA = [
  {
    departureTime: "15:04",
    departureTimeTarget: { id: "dep0" },
    arrivalTime: "20:09",
    arrivalTimeTarget: { id: "arr0" },
    from: "Berlin Hbf",
    to: "Köln Hbf",
    transferText: "53min",
    chipText: "ICE 556nach Köln Hbf"
  },
  {
    departureTime: "21:02",
    departureTimeTarget: { id: "dep1" },
    arrivalTime: "23:54",
    arrivalTimeTarget: { id: "arr1" },
    from: "Köln Hbf",
    to: "Bruxelles Midi",
    transferText: "6h 33min",
    chipText: "ICE 318nach Bruxelles Midi"
  },
  {
    departureTime: "06:27",
    departureTimeTarget: { id: "dep2" },
    arrivalTime: "10:28",
    arrivalTimeTarget: { id: "arr2" },
    from: "Bruxelles Midi",
    to: "Lyon Part Dieu",
    transferText: null,
    chipText: "TGV 9810"
  }
];

{
  const legs = legsFromAbschnittData(ABSCHNITT_DATA);

  assert.strictEqual(legs.length, 3);

  assert.strictEqual(legs[0].trainNumber, "ICE 556");
  assert.strictEqual(legs[0].transferMinutes, 53);
  assert.strictEqual(legs[0].from, "Berlin Hbf");
  assert.strictEqual(legs[0].to, "Köln Hbf");

  assert.strictEqual(legs[1].trainNumber, "ICE 318");
  assert.strictEqual(legs[1].transferMinutes, 6 * 60 + 33);

  // TGV is not a DB type prefix -> no prediction possible for this leg.
  assert.strictEqual(legs[2].trainNumber, null);
  assert.strictEqual(legs[2].transferMinutes, undefined, "no transfer after the last leg");

  assert.strictEqual(legs.every((leg) => leg.chipPending === false), true);
}

// Regression: <ri-transport-chip> hydrates its shadow DOM asynchronously. A chip element
// that exists but hasn't produced text yet must be flagged pending (retry later), not
// mistaken for a confirmed non-DB operator (null trainNumber, chipPending false).
{
  const pendingLeg = { ...ABSCHNITT_DATA[0], chipText: null, chipPending: true };
  const legs = legsFromAbschnittData([pendingLeg]);
  assert.strictEqual(legs[0].trainNumber, null);
  assert.strictEqual(legs[0].chipPending, true);
}

assert.strictEqual(parseDurationMinutes("53min"), 53);
assert.strictEqual(parseDurationMinutes("6h 33min"), 393);
assert.strictEqual(parseDurationMinutes("4h 1min"), 241);
assert.strictEqual(parseDurationMinutes(""), undefined);

assert.strictEqual(dbTrainNumberFromChipText("ICE 556nach Köln Hbf"), "ICE 556");
assert.strictEqual(dbTrainNumberFromChipText("TGV 9810"), null);
assert.strictEqual(dbTrainNumberFromChipText("IC 844nach Bruxelles Midi"), "IC 844");
assert.strictEqual(dbTrainNumberFromChipText(null), null);

// Regression: int.bahn.de's regional-leg chip text is "RE7 (11178)to Flensburg" - "RE7" is
// just the line brand, "11178" is DB's actual train number (what the backend's data is keyed
// by). Extracting "RE 7" instead found no matching train and silently dropped the leg's
// estimate - the modal showed nothing for that leg with no error anywhere.
assert.strictEqual(dbTrainNumberFromChipText("RE7 (11178)to Flensburg"), "RE 11178");
assert.strictEqual(dbTrainNumberFromChipText("S3to Pinneberg"), "S 3");

// Regression: "4h 4min" and spelled-out "4 Stunden 4 Minuten" both used to slip past the
// duration filter (only bare "4min"/"4h" matched) and get picked up as a fake station name,
// showing up as the parseJourney-derived modal title instead of the real departure/destination.
assert.strictEqual(isDurationLine("4h 4min"), true);
assert.strictEqual(isDurationLine("53min"), true);
assert.strictEqual(isDurationLine("4 Stunden 4 Minuten"), true);
assert.strictEqual(isDurationLine("53 Minuten"), true);
assert.strictEqual(isDurationLine("Berlin Hbf"), false);
assert.strictEqual(isDurationLine("Köln Hbf"), false);

// Regression: on English-locale bahn.de, "Duration" (header) / "37 minutes" (value) render
// as two separate lines with no German "min"/"Stunden" wording - both used to slip past the
// filter and get picked up as a fake departure/destination, showing "Duration → 37 minutes"
// as the modal title instead of the real station names.
assert.strictEqual(isDurationLine("37 minutes"), true);
assert.strictEqual(isDurationLine("4 hours 4 minutes"), true);

// Regression: the generic "any non-time, non-duration line with a letter" fallback has
// repeatedly picked up noise (durations, prices, section headings) as fake station names.
// bahn.de's own explicit "Von: X" / "Nach: Y" labels are unambiguous - prefer those.
{
  const card = {
    innerText: [
      "15:04",
      "Von: Berlin Hbf",
      "ICE 502",
      "ab 64,99 €",
      "Verkehrsmittel",
      "4h 4min",
      "4 Stunden 4 Minuten",
      "Nach: München Hbf",
      "19:08"
    ].join("\n")
  };
  const journey = parseJourney(card);
  assert.strictEqual(journey.departure, "Berlin Hbf");
  assert.strictEqual(journey.destination, "München Hbf");
}

// Regression: same as above but with the English-locale duration label bahn.de renders as a
// standalone "Duration" header line with no Von:/Nach: labels present, falling back to the
// station-candidate list where "Duration" / "37 minutes" used to be mistaken for stations.
{
  const card = {
    innerText: [
      "ICE 123 11:01",
      "Frankfurt(Main)Hbf",
      "37min",
      "Duration",
      "37 minutes",
      "Paris Est",
      "11:54"
    ].join("\n")
  };
  const journey = parseJourney(card);
  assert.strictEqual(journey.departure, "Frankfurt(Main)Hbf");
  assert.strictEqual(journey.destination, "Paris Est");
}

// Regression (BUG.png): on English-locale bahn.de the explicit labels are "From:"/"To:", not
// "Von:"/"Nach:" - the regex only matched the German labels, so vonMatch/nachMatch were null
// and it fell back to the station-candidate list. There, "14h 55min2 Transfers" and "Mode of
// transport" - two summary-row lines bahn.de renders adjacently with no newline between them -
// got mistaken for the departure/destination, producing a modal titled
// "14h 55min2 Transfers → Mode of transport" instead of the real station names.
{
  const card = {
    innerText: [
      "18:42",
      "From: Kiel Hbf",
      "ICE 502",
      "14h 55min2 Transfers → Mode of transport",
      "To: Wien Hbf",
      "09:53"
    ].join("\n")
  };
  const journey = parseJourney(card);
  assert.strictEqual(journey.departure, "Kiel Hbf");
  assert.strictEqual(journey.destination, "Wien Hbf");
}

// Regression: with its "Details" expanded and no Von:/Nach: labels anywhere on the card
// (bahn.de's itinerary sub-panel just lists station names plainly), the station-candidate
// fallback picked up the price line and the "Mode of transport" column label as the first
// two candidates, producing a modal titled "from €73.99 → Mode of transport" instead of the
// real station names further down the card.
{
  const card = {
    innerText: [
      "10:37",
      "ICE 1007",
      "from €73.99",
      "Mode of transport",
      "Berlin Hbf",
      "München Hbf",
      "14:57"
    ].join("\n")
  };
  const journey = parseJourney(card);
  assert.strictEqual(journey.departure, "Berlin Hbf");
  assert.strictEqual(journey.destination, "München Hbf");
}

// Regression: a Kiel Hbf -> Wien Hbf itinerary with a Nightjet ("NJ 493") second leg. Only the
// first leg's "RE" number matches trainNumbersIn's DB-only prefix list, so trainNumbers.length
// was 1 and isMultiLeg came out false - the collapsed summary row then went down the single-train
// estimate pipeline (a bare "Worst-case" gauge, no "Legs" breakdown) instead of the shared
// trip-wide modal the expanded Reiseplan panel uses, so clicking the row showed a DIFFERENT modal
// than clicking a stop inside the expanded panel for the exact same trip. The row's own "2
// Transfers" wording is present regardless of which operators are involved, so it's used as a
// fallback multi-leg signal.
{
  const card = {
    innerText: [
      "18:42",
      "From: Kiel Hbf",
      "RE 21",
      "14h 55min",
      "2 Transfers",
      "NJ 493",
      "To: Wien Hbf",
      "09:53"
    ].join("\n")
  };
  const journey = parseJourney(card);
  assert.strictEqual(journey.isMultiLeg, true);
}

{
  const copy = { minute: "min", historyCancelled: "cancelled" };
  assert.strictEqual(
    historyEventLine({ date: "2026-05-16T07:36:00", station: "Bremerhaven-Lehe", delayMinutes: 3, cancelled: false }, copy),
    `${new Date("2026-05-16T07:36:00").toLocaleDateString()} — Bremerhaven-Lehe: +3 min`
  );
  assert.strictEqual(
    historyEventLine({ date: "2026-05-16T07:36:00", station: "X", delayMinutes: null, cancelled: true }, copy),
    `${new Date("2026-05-16T07:36:00").toLocaleDateString()} — X: cancelled`
  );
}

// Regression: bahn.de sometimes shows its own real-time delay as a second clock time in the
// same element ("17:19 17:24"), which used to produce a nonsensical "17:19 17:24 → 17:19 17:24"
// modal line because formatEstimatedTime couldn't parse the concatenated string at all.
assert.strictEqual(firstScheduledTime("17:19 17:24"), "17:19");
assert.strictEqual(firstScheduledTime("17:19"), "17:19");
assert.strictEqual(firstScheduledTime("  09:05  "), "09:05");

assert.strictEqual(secondScheduledTime("17:19 17:24"), "17:24");
assert.strictEqual(secondScheduledTime("17:19"), null);

// The risk-adjusted price hint: parse bahn.de's "ab 64,99 €" price text, apply a 25%
// discount, and format it back the same German comma-decimal way.
assert.strictEqual(parsePriceEUR("ab 64,99 €"), 64.99);
assert.strictEqual(parsePriceEUR("119,00 €"), 119);
assert.strictEqual(parsePriceEUR("1.234,56 €"), 1234.56);
assert.strictEqual(parsePriceEUR("4h 4min"), null);
assert.strictEqual(formatPriceEUR(64.99 * 0.75), "48,74 €");

// Regression: a walking transfer between two trains is its own abschnitt block with no
// station names or train number (see legsFromAbschnittData) - it used to still get a "leg" row
// in the modal's breakdown, showing a nonsensical "? → ?: ? → ?" line, and its own change row
// showed "Change at ?" instead of the real station. Walking is just another kind of change.
{
  const copy = { missedConnectionSubtitle: (s) => `missed at ${s}` };
  const iceLeg = { leg: { from: "Freiburg(Breisgau) Hbf", to: "Hamburg Hbf", arrivalTime: "17:29" }, info: null, connection: null, riskInfo: null };
  const walkLeg = {
    leg: { from: null, to: null, arrivalTime: null },
    info: null,
    connection: { transferMinutes: 27, risk: "unknown" },
    riskInfo: { markerClass: "bahn-delay-overlay__time-hint--risk-unknown" }
  };
  const sBahnLeg = { leg: { from: "Hamburg Hbf (S-Bahn)", to: "Pinneberg", arrivalTime: "18:33" }, info: null, connection: null, riskInfo: null };

  const rows = buildTripBreakdown([iceLeg, walkLeg, sBahnLeg], copy);
  assert.deepStrictEqual(rows.map((r) => r.type), ["leg", "change", "leg"]);
  assert.strictEqual(rows[1].station, "Hamburg Hbf");
}

console.log("reiseplan.test.js: all assertions passed");
