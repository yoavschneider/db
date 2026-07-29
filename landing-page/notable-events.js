// Three side-by-side example slots, each a small card deck: every ROTATE_MS, one slot
// (round robin) gets a new opaque card dropped on top, and the older cards it displaced
// sink further back in the stack (still visible, peeking out) until they age out.
// Paginates through the ranked list via skip/limit instead of looping the same handful.
import { animate } from "https://cdn.jsdelivr.net/npm/motion@10.18.0/+esm";

const NOTABLE_EVENTS_URL = "api/v1/stats/notable";
const PAGE_SIZE = 5;
const SLOT_COUNT = 3;
const ROTATE_MS = 7000;
const CLOCK_SWEEP_SECONDS = 2.5;
const MAX_STACK_DEPTH = 3;

async function fetchPage(skip) {
  try {
    const response = await fetch(`${NOTABLE_EVENTS_URL}?skip=${skip}&limit=${PAGE_SIZE}`);
    const { events = [] } = await response.json();
    return events;
  } catch {
    return [];
  }
}

// Fills like a pie chart as delay minutes accumulate: 0-60min is one lap in --db-red,
// 60-120min is a second lap stacked in --db-red-dark, so a glance at the color tells you
// whether a delay is "bad" (under an hour) or "very bad" (over an hour). The hour/minute
// hands point at the planned arrival time, so the dial doubles as an actual clock reading.
function clockDial(event) {
  const cancelled = event.cancelled;
  const ticks = Array.from({ length: 12 }, (_, i) => {
    const major = i % 3 === 0;
    const len = major ? 5 : 2.5;
    return `<line x1="22" y1="3" x2="22" y2="${3 + len}" stroke="var(--ink)" stroke-opacity="0.3"
                  stroke-width="${major ? 1.6 : 1}" stroke-linecap="round" transform="rotate(${i * 30} 22 22)" />`;
  }).join("");

  const [hours = 0, minutes = 0] = (event.scheduledTime || "").split(":").map(Number);
  const hourAngle = (hours % 12) * 30 + minutes * 0.5;
  const minuteAngle = minutes * 6;

  return `
    <div class="clock-dial" data-delay="${event.delayMinutes || 0}" data-cancelled="${cancelled}"
         data-start-angle="${minuteAngle}" data-start-hour-angle="${hourAngle}">
      <div class="clock-fill"></div>
      <svg class="clock-face" viewBox="0 0 44 44" width="44" height="44">
        ${ticks}
        <circle cx="22" cy="22" r="20.5" fill="none" stroke="var(--ink)" stroke-opacity="0.15" stroke-width="1.5" />
        <line x1="22" y1="22" x2="22" y2="12" stroke="var(--ink)" stroke-opacity="0.4" stroke-width="1.5"
              stroke-dasharray="1.5 2" stroke-linecap="round" transform="rotate(${hourAngle} 22 22)" />
        <line x1="22" y1="22" x2="22" y2="7" stroke="var(--ink)" stroke-opacity="0.4" stroke-width="1.2"
              stroke-dasharray="1.5 2" stroke-linecap="round" transform="rotate(${minuteAngle} 22 22)" />
        ${
          cancelled
            ? ""
            : `<line x1="22" y1="22" x2="22" y2="12" class="delay-hand-hour" stroke="var(--ink)" stroke-width="2"
                     stroke-linecap="round" transform="rotate(${hourAngle} 22 22)" />
               <line x1="22" y1="22" x2="22" y2="7" class="delay-hand-minute" stroke="var(--ink)" stroke-width="1.5"
                     stroke-linecap="round" transform="rotate(${minuteAngle} 22 22)" />`
        }
        <circle cx="22" cy="22" r="2" fill="var(--ink)" fill-opacity="0.55" />
        ${
          cancelled
            ? `<line x1="11" y1="11" x2="33" y2="33" stroke="var(--db-red)" stroke-width="3.5" stroke-linecap="round" />
               <line x1="33" y1="11" x2="11" y2="33" stroke="var(--db-red)" stroke-width="3.5" stroke-linecap="round" />`
            : ""
        }
      </svg>
    </div>
  `;
}

// Scheduled time + delay, wrapped to HH:MM.
function arrivedTime(event) {
  const [hours = 0, minutes = 0] = (event.scheduledTime || "").split(":").map(Number);
  const total = (hours * 60 + minutes + (event.delayMinutes || 0) + 1440) % 1440;
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

function buildCard(event) {
  const cancelled = event.cancelled;
  const card = document.createElement("div");
  card.className = "example-card" + (cancelled ? " example-card--cancelled" : "");
  card.innerHTML = `
    <div class="example-card__status">
      <div class="example-card__icon">${clockDial(event)}</div>
      <span class="example-card__status-label">${cancelled ? "Cancelled" : `<span class="minute-count">0</span> min`}</span>
    </div>
    <p class="example-card__title">${event.trainType || "Train"} ${event.trainNumber}</p>
    <p class="example-card__route">from: ${event.origin}</p>
    <p class="example-card__route">to: ${event.destination}</p>
    <p class="example-card__schedule">Scheduled ${
      cancelled || !event.delayMinutes
        ? event.scheduledTime
        : `<span class="example-card__schedule-original">${event.scheduledTime}</span> <span class="example-card__schedule-actual">${arrivedTime(event)}</span>`
    }</p>
    <p class="example-card__date">${event.date}</p>
  `;
  return card;
}

function animateClock(card) {
  const dial = card.querySelector(".clock-dial");
  const counter = card.querySelector(".minute-count");
  if (!dial || dial.dataset.cancelled === "true") return;

  const targetMinutes = Number(dial.dataset.delay);
  const startAngle = Number(dial.dataset.startAngle) || 0;
  const startHourAngle = Number(dial.dataset.startHourAngle) || 0;
  const fill = dial.querySelector(".clock-fill");
  const minuteHand = dial.querySelector(".delay-hand-minute");
  const hourHand = dial.querySelector(".delay-hand-hour");
  animate(
    (progress) => {
      const minutes = progress * Math.min(targetMinutes, 120);
      const lap1 = Math.min(minutes, 60) / 60;
      const lap2 = Math.max(0, Math.min(minutes - 60, 60)) / 60;
      fill.style.background = `conic-gradient(from ${startAngle}deg, var(--db-red-dark) 0% ${lap2 * 100}%, var(--db-red) ${lap2 * 100}% ${lap1 * 100}%, #fff ${lap1 * 100}% 100%)`;
      if (minuteHand) minuteHand.setAttribute("transform", `rotate(${startAngle + minutes * 6} 22 22)`);
      if (hourHand) hourHand.setAttribute("transform", `rotate(${startHourAngle + minutes * 0.5} 22 22)`);
      if (counter) counter.textContent = String(Math.round(progress * targetMinutes));
    },
    { duration: CLOCK_SWEEP_SECONDS, easing: "ease-out" }
  );
}

function depthStyle(depth) {
  return {
    zIndex: MAX_STACK_DEPTH - depth,
    opacity: Math.max(0.4, 1 - depth * 0.28),
    y: depth * 12,
    scale: 1 - depth * 0.06,
  };
}

function settleStack(slot) {
  slot.cards.forEach((card, depth) => {
    const { zIndex, opacity, y, scale } = depthStyle(depth);
    card.style.zIndex = String(zIndex);
    animate(card, { opacity, y, scale }, { duration: 0.5, easing: [0.22, 1, 0.36, 1] });
  });
}

function dropIn(slot, event) {
  const incoming = buildCard(event);
  incoming.style.zIndex = String(MAX_STACK_DEPTH + 1);
  incoming.style.opacity = "1";
  slot.el.appendChild(incoming);
  slot.cards.unshift(incoming);

  // Opaque from the start - it lands on top and fully covers the card underneath
  // instead of cross-fading text through a semi-transparent overlap.
  animate(incoming, { y: [-26, 0], scale: [1.03, 1] }, { duration: 0.5, easing: [0.22, 1, 0.36, 1] });
  animateClock(incoming);

  while (slot.cards.length > MAX_STACK_DEPTH) {
    const evicted = slot.cards.pop();
    animate(evicted, { opacity: 0, y: MAX_STACK_DEPTH * 12 + 16, scale: 0.85 }, { duration: 0.4, easing: "ease-in" }).finished.then(
      () => evicted.remove()
    );
  }
  settleStack(slot);
}

async function initNotableEvents() {
  const row = document.getElementById("example-row");
  if (!row) return;

  let events = await fetchPage(0);
  if (events.length === 0) return;

  const slots = Array.from({ length: SLOT_COUNT }, () => {
    const el = document.createElement("div");
    el.className = "example-slot";
    row.appendChild(el);
    return { el, cards: [] };
  });

  let pointer = 0;
  let page = 0;
  let exhausted = false;
  const nextEvent = async () => {
    if (pointer >= events.length && !exhausted) {
      page += 1;
      const more = await fetchPage(page * PAGE_SIZE);
      if (more.length > 0) events = events.concat(more);
      else exhausted = true;
    }
    if (pointer >= events.length) pointer = 0;
    return events[pointer++];
  };

  for (const slot of slots) {
    const card = buildCard(await nextEvent());
    slot.el.appendChild(card);
    slot.cards.push(card);
    animateClock(card);
  }
  row.hidden = false;

  let tick = 0;
  setInterval(async () => {
    const slot = slots[tick % SLOT_COUNT];
    tick += 1;
    dropIn(slot, await nextEvent());
  }, ROTATE_MS);
}

initNotableEvents();
