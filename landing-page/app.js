document.documentElement.classList.add("js");

const HISTORY_URL = "/data/sample/train_stop_events_sample.csv";
const STATIONS_URL = "/data/app/stations.json";
const FORECAST_URL = "https://api.open-meteo.com/v1/forecast";
const GEOCODING_URL = "https://geocoding-api.open-meteo.com/v1/search";

const state = {
  events: [],
  stations: [],
  stationByName: new Map()
};

const elements = {
  form: document.querySelector("#route-form"),
  origin: document.querySelector("#origin-input"),
  destination: document.querySelector("#destination-input"),
  departure: document.querySelector("#departure-input"),
  swap: document.querySelector("#swap-button"),
  datalist: document.querySelector("#station-options"),
  selectedRoute: document.querySelector("#selected-route"),
  dataBadge: document.querySelector("#data-badge"),
  riskGauge: document.querySelector("#risk-gauge"),
  delayRisk: document.querySelector("#delay-risk"),
  expectedDelay: document.querySelector("#expected-delay"),
  cancelRisk: document.querySelector("#cancel-risk"),
  weatherRisk: document.querySelector("#weather-risk"),
  originWeather: document.querySelector("#origin-weather"),
  destinationWeather: document.querySelector("#destination-weather"),
  weatherDrivers: document.querySelector("#weather-drivers"),
  historyCount: document.querySelector("#history-count"),
  routeTable: document.querySelector("#route-table"),
  riskDrivers: document.querySelector("#risk-drivers")
};

boot();

async function boot() {
  setDefaultDepartureTime();

  try {
    const [eventsText, stations] = await Promise.all([
      fetchText(HISTORY_URL),
      fetchJSON(STATIONS_URL)
    ]);

    state.events = parseCSV(eventsText).map(enrichEvent);
    state.stations = mergeStations(stations, state.events);
    state.stationByName = buildStationIndex(state.stations);

    renderStationOptions();
    renderRouteTable(summarizeRoutes(state.events));
    elements.historyCount.textContent = `${state.events.length} stop events`;
    bindEvents();
    await updateRiskView();
  } catch (error) {
    renderError(error);
  }
}

function bindEvents() {
  elements.form.addEventListener("submit", async (event) => {
    event.preventDefault();
    await updateRiskView();
  });

  elements.swap.addEventListener("click", async () => {
    const previousOrigin = elements.origin.value;
    elements.origin.value = elements.destination.value;
    elements.destination.value = previousOrigin;
    await updateRiskView();
  });

  elements.routeTable.addEventListener("click", async (event) => {
    const row = event.target.closest("tr[data-origin]");
    if (!row) {
      return;
    }

    elements.origin.value = row.dataset.origin;
    elements.destination.value = row.dataset.destination;
    await updateRiskView();
  });
}

async function updateRiskView() {
  const origin = await resolveStation(elements.origin.value);
  const destination = await resolveStation(elements.destination.value);
  const travelTime = new Date(elements.departure.value || Date.now());
  const profile = buildHistoricalProfile(origin.name, destination.name);

  setLoadingWeather();
  elements.selectedRoute.textContent = `${origin.name} -> ${destination.name}`;
  elements.dataBadge.textContent = profile.routeRows.length
    ? `${profile.routeRows.length} matching local stop rows`
    : "Fallback: station/global history";

  const [originWeather, destinationWeather] = await Promise.all([
    fetchWeather(origin, travelTime),
    fetchWeather(destination, travelTime)
  ]);

  const weatherProfile = combineWeather(originWeather, destinationWeather);
  const risk = combineRisk(profile, weatherProfile, travelTime);

  renderRisk(risk, profile, weatherProfile);
  renderWeather(origin, destination, originWeather, destinationWeather, weatherProfile);
}

async function fetchText(url) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Could not load ${url}`);
  }
  return response.text();
}

async function fetchJSON(url) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Could not load ${url}`);
  }
  return response.json();
}

function parseCSV(text) {
  const lines = text.trim().split(/\r?\n/);
  const headers = splitCSVLine(lines.shift());

  return lines.map((line) => {
    const values = splitCSVLine(line);
    return headers.reduce((row, header, index) => {
      row[header] = values[index] || "";
      return row;
    }, {});
  });
}

function splitCSVLine(line) {
  const values = [];
  let current = "";
  let inQuotes = false;

  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (char === "," && !inQuotes) {
      values.push(current);
      current = "";
      continue;
    }
    current += char;
  }

  values.push(current);
  return values;
}

function enrichEvent(row) {
  const plannedArrival = parseDate(row.planned_arrival_time);
  const actualArrival = parseDate(row.actual_arrival_time);
  const arrivalDelay = actualArrival && plannedArrival
    ? Math.round((actualArrival - plannedArrival) / 60000)
    : null;

  return {
    ...row,
    stop_sequence: Number(row.stop_sequence || 0),
    cancelled: normalizeBool(row.cancelled),
    plannedArrival,
    actualArrival,
    arrivalDelay,
    routeKey: `${row.origin_station} -> ${row.destination_station}`
  };
}

function parseDate(value) {
  if (!value) {
    return null;
  }
  const parsed = new Date(value.replace(" ", "T"));
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function normalizeBool(value) {
  return ["1", "true", "yes", "y"].includes(String(value).trim().toLowerCase());
}

function mergeStations(stations, events) {
  const byId = new Map(stations.map((station) => [station.id, station]));

  events.forEach((event) => {
    if (byId.has(event.station_id)) {
      return;
    }
    byId.set(event.station_id, {
      id: event.station_id,
      name: event.station_name,
      city: event.station_name.replace(/\sHbf$/, ""),
      state: "Unknown",
      latitude: null,
      longitude: null
    });
  });

  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function buildStationIndex(stations) {
  const index = new Map();
  stations.forEach((station) => {
    [station.name, station.city, station.id].forEach((value) => {
      if (value) {
        index.set(normalizeStation(value), station);
      }
    });
  });
  return index;
}

function renderStationOptions() {
  elements.datalist.innerHTML = state.stations
    .map((station) => `<option value="${escapeHTML(station.name)}">${escapeHTML(station.city)}</option>`)
    .join("");
}

async function resolveStation(input) {
  const normalized = normalizeStation(input);
  const known = state.stationByName.get(normalized);
  if (known) {
    return known;
  }

  const geocoded = await geocodeGermanStation(input);
  state.stations.push(geocoded);
  state.stationByName.set(normalizeStation(geocoded.name), geocoded);
  renderStationOptions();
  return geocoded;
}

async function geocodeGermanStation(input) {
  const cityName = input.replace(/\b(Hbf|Hauptbahnhof|Bahnhof)\b/gi, "").trim() || input;
  const url = new URL(GEOCODING_URL);
  url.searchParams.set("name", cityName);
  url.searchParams.set("count", "1");
  url.searchParams.set("language", "en");
  url.searchParams.set("format", "json");
  url.searchParams.set("countryCode", "DE");

  const response = await fetch(url);
  if (!response.ok) {
    throw new Error("Station was not found and geocoding failed");
  }

  const payload = await response.json();
  const match = payload.results?.[0];
  if (!match) {
    throw new Error(`No German station/city match found for "${input}"`);
  }

  return {
    id: slugify(`${match.name}_HBF`),
    name: input.includes("Hbf") ? input : `${match.name} Hbf`,
    city: match.name,
    state: match.admin1 || "Germany",
    latitude: match.latitude,
    longitude: match.longitude
  };
}

function buildHistoricalProfile(originName, destinationName) {
  const routeRows = state.events.filter(
    (event) => sameStation(event.origin_station, originName) && sameStation(event.destination_station, destinationName)
  );
  const destinationRows = state.events.filter((event) => sameStation(event.station_name, destinationName));
  const sourceRows = routeRows.length ? routeRows : destinationRows.length ? destinationRows : state.events;
  const completed = sourceRows.filter((event) => !event.cancelled && Number.isFinite(event.arrivalDelay));
  const delayed15 = completed.filter((event) => event.arrivalDelay >= 15).length;
  const delayed30 = completed.filter((event) => event.arrivalDelay >= 30).length;
  const cancelled = sourceRows.filter((event) => event.cancelled).length;
  const averageDelay = completed.length
    ? completed.reduce((sum, event) => sum + Math.max(event.arrivalDelay, 0), 0) / completed.length
    : 0;

  return {
    routeRows,
    sourceRows,
    completed,
    averageDelay,
    delay15Rate: completed.length ? delayed15 / completed.length : globalRate("delay15"),
    delay30Rate: completed.length ? delayed30 / completed.length : globalRate("delay30"),
    cancelRate: sourceRows.length ? cancelled / sourceRows.length : globalRate("cancelled")
  };
}

function globalRate(kind) {
  const completed = state.events.filter((event) => !event.cancelled && Number.isFinite(event.arrivalDelay));
  if (kind === "cancelled") {
    return state.events.filter((event) => event.cancelled).length / Math.max(state.events.length, 1);
  }
  if (kind === "delay30") {
    return completed.filter((event) => event.arrivalDelay >= 30).length / Math.max(completed.length, 1);
  }
  return completed.filter((event) => event.arrivalDelay >= 15).length / Math.max(completed.length, 1);
}

async function fetchWeather(station, travelTime) {
  if (!Number.isFinite(station.latitude) || !Number.isFinite(station.longitude)) {
    return weatherFallback("No coordinates");
  }

  const url = new URL(FORECAST_URL);
  url.searchParams.set("latitude", station.latitude);
  url.searchParams.set("longitude", station.longitude);
  url.searchParams.set("timezone", "Europe/Berlin");
  url.searchParams.set("forecast_days", "7");
  url.searchParams.set("wind_speed_unit", "kmh");
  url.searchParams.set("hourly", [
    "temperature_2m",
    "precipitation",
    "precipitation_probability",
    "snowfall",
    "weather_code",
    "wind_speed_10m",
    "wind_gusts_10m",
    "visibility"
  ].join(","));

  try {
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`Weather status ${response.status}`);
    }
    const payload = await response.json();
    return pickWeatherHour(payload.hourly, travelTime);
  } catch (error) {
    return weatherFallback(error.message);
  }
}

function pickWeatherHour(hourly, travelTime) {
  if (!hourly?.time?.length) {
    return weatherFallback("No hourly forecast");
  }

  const target = travelTime.getTime();
  let closestIndex = 0;
  let closestDistance = Infinity;

  hourly.time.forEach((time, index) => {
    const distance = Math.abs(new Date(time).getTime() - target);
    if (distance < closestDistance) {
      closestDistance = distance;
      closestIndex = index;
    }
  });

  return {
    ok: true,
    time: hourly.time[closestIndex],
    temperature: numberAt(hourly.temperature_2m, closestIndex),
    precipitation: numberAt(hourly.precipitation, closestIndex),
    precipitationProbability: numberAt(hourly.precipitation_probability, closestIndex),
    snowfall: numberAt(hourly.snowfall, closestIndex),
    weatherCode: numberAt(hourly.weather_code, closestIndex),
    windSpeed: numberAt(hourly.wind_speed_10m, closestIndex),
    windGust: numberAt(hourly.wind_gusts_10m, closestIndex),
    visibility: numberAt(hourly.visibility, closestIndex)
  };
}

function numberAt(values, index) {
  const value = values?.[index];
  return Number.isFinite(value) ? value : 0;
}

function weatherFallback(reason) {
  return {
    ok: false,
    reason,
    temperature: 0,
    precipitation: 0,
    precipitationProbability: 0,
    snowfall: 0,
    weatherCode: 0,
    windSpeed: 0,
    windGust: 0,
    visibility: 10000
  };
}

function combineWeather(originWeather, destinationWeather) {
  const worst = {
    windGust: Math.max(originWeather.windGust, destinationWeather.windGust),
    precipitation: Math.max(originWeather.precipitation, destinationWeather.precipitation),
    precipitationProbability: Math.max(
      originWeather.precipitationProbability,
      destinationWeather.precipitationProbability
    ),
    snowfall: Math.max(originWeather.snowfall, destinationWeather.snowfall),
    weatherCode: Math.max(originWeather.weatherCode, destinationWeather.weatherCode),
    visibility: Math.min(originWeather.visibility || 10000, destinationWeather.visibility || 10000),
    temperatureHigh: Math.max(originWeather.temperature, destinationWeather.temperature),
    temperatureLow: Math.min(originWeather.temperature, destinationWeather.temperature),
    ok: originWeather.ok || destinationWeather.ok
  };

  const drivers = [];
  let score = 0;

  if (worst.windGust >= 70) {
    score += 30;
    drivers.push(["Wind gusts", "Very strong gusts can trigger speed limits or blocked tracks", 90]);
  } else if (worst.windGust >= 50) {
    score += 18;
    drivers.push(["Wind gusts", "Elevated wind risk along the route", 62]);
  }

  if (worst.precipitation >= 5 || worst.precipitationProbability >= 80) {
    score += 18;
    drivers.push(["Heavy rain", "High precipitation signal for the selected travel hour", 68]);
  } else if (worst.precipitation >= 2 || worst.precipitationProbability >= 55) {
    score += 10;
    drivers.push(["Rain", "Moderate precipitation signal", 42]);
  }

  if (worst.snowfall > 0) {
    score += 20;
    drivers.push(["Snow or ice", "Snowfall is forecast near the route endpoints", 76]);
  }

  if (worst.visibility <= 500) {
    score += 14;
    drivers.push(["Visibility", "Low visibility can add operational risk", 55]);
  }

  if (worst.weatherCode >= 95) {
    score += 22;
    drivers.push(["Thunderstorm", "Storm code appears in the forecast", 82]);
  }

  if (worst.temperatureHigh >= 34 || worst.temperatureLow <= -6) {
    score += 10;
    drivers.push(["Extreme temperature", "Temperature may stress infrastructure", 48]);
  }

  if (!drivers.length) {
    drivers.push(["Weather", "No severe weather signal for the selected hour", 18]);
  }

  return {
    score: clamp(score, 0, 100),
    drivers
  };
}

function combineRisk(profile, weatherProfile, travelTime) {
  const weekendBoost = [0, 6].includes(travelTime.getDay()) ? 0.03 : 0;
  const baseRisk = profile.delay15Rate;
  const weatherRisk = weatherProfile.score / 100;
  const combinedDelay15 = clamp((baseRisk * 0.72 + weatherRisk * 0.22 + weekendBoost) * 100, 0, 96);
  const expectedDelay = Math.max(profile.averageDelay + weatherProfile.score * 0.12, 0);
  const delay30 = clamp((profile.delay30Rate * 0.75 + weatherRisk * 0.18) * 100, 0, 88);
  const cancelRisk = clamp((profile.cancelRate * 0.82 + weatherRisk * 0.08) * 100, 0, 80);

  return {
    delay15: combinedDelay15,
    delay30,
    cancelRisk,
    expectedDelay
  };
}

function renderRisk(risk, profile, weatherProfile) {
  setGauge(risk.delay15);
  elements.delayRisk.textContent = `${Math.round(risk.delay15)}%`;
  elements.expectedDelay.textContent = `${Math.round(risk.expectedDelay)} min`;
  elements.cancelRisk.textContent = `${Math.round(risk.cancelRisk)}%`;
  elements.weatherRisk.textContent = `${Math.round(weatherProfile.score)}%`;

  const source = profile.routeRows.length ? "route match" : "fallback history";
  const drivers = [
    `Historical ${source}: ${Math.round(profile.delay15Rate * 100)}% of comparable completed stops were 15+ min late.`,
    `Cancellation baseline: ${Math.round(profile.cancelRate * 100)}% across ${profile.sourceRows.length} local rows.`,
    `Weather contribution: ${Math.round(weatherProfile.score)}% route endpoint weather risk.`,
    `Expected delay blends local average delay with current weather stress.`
  ];

  elements.riskDrivers.innerHTML = drivers.map((driver) => `<li>${escapeHTML(driver)}</li>`).join("");
}

function renderWeather(origin, destination, originWeather, destinationWeather, weatherProfile) {
  elements.originWeather.textContent = formatWeather(origin, originWeather);
  elements.destinationWeather.textContent = formatWeather(destination, destinationWeather);
  elements.weatherDrivers.innerHTML = weatherProfile.drivers
    .map(([label, description, value]) => {
      return `
        <div class="driver-row">
          <span>${escapeHTML(label)}</span>
          <div class="bar"><i style="width: ${value}%"></i></div>
          <strong>${value}%</strong>
          <small>${escapeHTML(description)}</small>
        </div>
      `;
    })
    .join("");
}

function formatWeather(station, weather) {
  if (!weather.ok) {
    return `${station.name}: unavailable (${weather.reason || "network blocked"})`;
  }
  return `${Math.round(weather.temperature)}C, gust ${Math.round(weather.windGust)} km/h, rain ${weather.precipitation} mm`;
}

function renderRouteTable(routes) {
  elements.routeTable.innerHTML = routes
    .map((route) => {
      const riskClass = route.delay15Rate >= 0.5 ? "risk-high" : route.delay15Rate >= 0.25 ? "risk-med" : "risk-low";
      return `
        <tr data-origin="${escapeHTML(route.origin)}" data-destination="${escapeHTML(route.destination)}">
          <td>${escapeHTML(route.trainNumbers.join(", "))}</td>
          <td>${escapeHTML(route.origin)} -> ${escapeHTML(route.destination)}</td>
          <td>${route.rows}</td>
          <td>${Math.round(route.averageDelay)} min</td>
          <td><strong class="${riskClass}">${Math.round(route.delay15Rate * 100)}%</strong></td>
        </tr>
      `;
    })
    .join("");
}

function summarizeRoutes(events) {
  const groups = new Map();

  events.forEach((event) => {
    const key = `${event.origin_station}||${event.destination_station}`;
    if (!groups.has(key)) {
      groups.set(key, []);
    }
    groups.get(key).push(event);
  });

  return [...groups.values()].map((rows) => {
    const completed = rows.filter((event) => !event.cancelled && Number.isFinite(event.arrivalDelay));
    const averageDelay = completed.length
      ? completed.reduce((sum, event) => sum + Math.max(event.arrivalDelay, 0), 0) / completed.length
      : 0;
    const delay15Rate = completed.length
      ? completed.filter((event) => event.arrivalDelay >= 15).length / completed.length
      : 0;

    return {
      origin: rows[0].origin_station,
      destination: rows[0].destination_station,
      trainNumbers: [...new Set(rows.map((event) => event.train_number))],
      rows: rows.length,
      averageDelay,
      delay15Rate
    };
  });
}

function setGauge(value) {
  const rounded = Math.round(value);
  elements.riskGauge.style.setProperty("--risk-angle", `${rounded * 3.6}deg`);
}

function setLoadingWeather() {
  elements.originWeather.textContent = "Loading";
  elements.destinationWeather.textContent = "Loading";
  elements.weatherDrivers.innerHTML = "";
}

function renderError(error) {
  elements.delayRisk.textContent = "ERR";
  elements.expectedDelay.textContent = "--";
  elements.cancelRisk.textContent = "--";
  elements.weatherRisk.textContent = "--";
  elements.riskDrivers.innerHTML = `<li>${escapeHTML(error.message)}</li>`;
}

function setDefaultDepartureTime() {
  const now = new Date();
  now.setHours(now.getHours() + 3, 0, 0, 0);
  const local = new Date(now.getTime() - now.getTimezoneOffset() * 60000);
  elements.departure.value = local.toISOString().slice(0, 16);
}

function normalizeStation(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/ü/g, "ue")
    .replace(/ö/g, "oe")
    .replace(/ä/g, "ae")
    .replace(/ß/g, "ss")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function sameStation(left, right) {
  return normalizeStation(left) === normalizeStation(right);
}

function slugify(value) {
  return normalizeStation(value).replace(/\s+/g, "_").toUpperCase();
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function escapeHTML(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
