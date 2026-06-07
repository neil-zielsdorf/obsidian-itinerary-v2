/*
 * Headless verification for the FullCalendar v6 upgrade.
 *
 * Reproduces the bug fixture (multi-day allDay events from
 * "Itinerary Ideas.md") inside a jsdom document, instantiates a
 * FullCalendar v6 Calendar in dayGridMonth exactly the way
 * src/render.ts does (dayGrid + timeGrid + list + luxon3 plugins),
 * renders it, and asserts:
 *
 *   1. FC v6 is actually loaded (internal version marker).
 *   2. The luxon3 / timeGrid / list plugins load without throwing.
 *   3. The data layer keeps end-exclusive allDay semantics
 *      (Home 09-01..09-11 -> last visible day Sep 10).
 *   4. The rendered DOM event harness for a multi-day allDay event
 *      spans MORE THAN ONE day cell in dayGridMonth (the actual bug:
 *      it used to collapse to a single cell).
 *
 * Run: node verify-fc6.js
 */
const { JSDOM } = require("jsdom");

const dom = new JSDOM(
  `<!DOCTYPE html><html><head></head><body><div id="cal"></div></body></html>`,
  { pretendToBeVisual: true }
);
const { window } = dom;

// Wire jsdom globals so FC (a browser lib) can run.
global.window = window;
global.document = window.document;
global.navigator = window.navigator;
global.Element = window.Element;
global.HTMLElement = window.HTMLElement;
global.Node = window.Node;
global.getComputedStyle = window.getComputedStyle.bind(window);
global.requestAnimationFrame = (cb) => window.setTimeout(() => cb(Date.now()), 0);
global.cancelAnimationFrame = (id) => window.clearTimeout(id);
window.requestAnimationFrame = global.requestAnimationFrame;
window.cancelAnimationFrame = global.cancelAnimationFrame;
window.matchMedia =
  window.matchMedia ||
  function () {
    return { matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} };
  };
// jsdom lacks layout; give cells a non-zero width so FC's
// daygrid table-cell measurements don't all collapse to 0.
const origGetBCR = window.Element.prototype.getBoundingClientRect;
window.Element.prototype.getBoundingClientRect = function () {
  const r = origGetBCR.call(this);
  return {
    x: r.x || 0, y: r.y || 0,
    top: r.top || 0, left: r.left || 0,
    bottom: r.bottom || 20, right: r.right || 100,
    width: r.width || 100, height: r.height || 20,
    toJSON() { return this; },
  };
};

const { Calendar } = require("@fullcalendar/core");
const dayGridPlugin = require("@fullcalendar/daygrid").default;
const timeGridPlugin = require("@fullcalendar/timegrid").default;
const listPlugin = require("@fullcalendar/list").default;
const luxonPlugin = require("@fullcalendar/luxon3").default;

const fcCoreVersion = require("@fullcalendar/core/package.json").version;

const results = [];
function check(name, cond, detail) {
  results.push({ name, pass: !!cond, detail });
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

check("FC core package is v6.1.x", /^6\.1\./.test(fcCoreVersion), `version ${fcCoreVersion}`);

// Fixture events (subset of the real note), end-exclusive allDay.
const events = [
  { title: "Home", allDay: true, start: "2026-09-01", end: "2026-09-11", color: "red" },
  { title: "Paris", allDay: true, start: "2026-09-11", end: "2026-09-19" },
];

const el = window.document.getElementById("cal");
let calendar;
let threw = null;
try {
  calendar = new Calendar(el, {
    plugins: [dayGridPlugin, timeGridPlugin, listPlugin, luxonPlugin],
    initialView: "dayGridMonth",
    initialDate: "2026-09-01",
    events,
  });
  calendar.render();
} catch (e) {
  threw = e;
}
check("Calendar with dayGrid+timeGrid+list+luxon3 instantiates & renders without throwing", !threw, threw ? threw.message : "");

// --- Data-layer assertions (robust, no layout needed) ---
if (calendar) {
  const evs = calendar.getEvents();
  const home = evs.find((e) => e.title === "Home");
  check("Home event present in store", !!home);
  if (home) {
    // FC stores allDay end exclusively; start Sep 1, end Sep 11 (exclusive)
    const startISO = home.startStr; // 2026-09-01
    const endISO = home.endStr; // 2026-09-11
    check("Home start preserved (2026-09-01)", startISO === "2026-09-01", `startStr=${startISO}`);
    check("Home end preserved end-exclusive (2026-09-11)", endISO === "2026-09-11", `endStr=${endISO}`);
    // Inclusive span in days = (end - start) = 10 days (Sep 1..Sep 10 inclusive)
    const days = Math.round((home.end - home.start) / 86400000);
    check("Home spans 10 inclusive day-cells in the data layer (Sep 1–10)", days === 10, `${days} days`);
  }
}

// --- Plugin smoke: switch to timeGrid and list views (issue #23 was timeGrid) ---
function tryView(view) {
  let err = null;
  try {
    calendar.changeView(view);
  } catch (e) {
    err = e;
  }
  check(`changeView('${view}') does not throw`, !err, err ? err.message : "");
}
if (calendar) {
  tryView("timeGridWeek");
  tryView("listMonth");
  calendar.changeView("dayGridMonth");
}

// --- DOM-layer assertion: multi-day bar spans >1 day cell ---
// FC v6 daygrid renders an event "harness"; multi-day events have a
// horizontal bar whose width / colSpan covers multiple day columns.
if (calendar) {
  const html = el.innerHTML;
  // Count day cells rendered for the month grid (should be 35 or 42).
  const dayCells = el.querySelectorAll(".fc-daygrid-day").length;
  check("dayGridMonth rendered a full month grid of day cells", dayCells >= 28, `${dayCells} day cells`);

  // Find the rendered Home event harness and inspect its colSpan/width.
  // FC v6 multi-day daygrid bar lives in .fc-daygrid-event-harness with a
  // td colSpan covering multiple columns, OR an inline width spanning cols.
  const harnesses = Array.from(el.querySelectorAll(".fc-daygrid-event-harness"));
  let multiDaySpanFound = false;
  let spanDetail = "no harness found";
  for (const h of harnesses) {
    const titleEl = h.querySelector(".fc-event-title");
    const title = titleEl ? titleEl.textContent : "";
    if (!/Home|Paris/.test(title)) continue;
    // colSpan on the containing td (the seg occupies N columns)
    let td = h.closest("td");
    const colSpan = td && td.getAttribute("colspan") ? parseInt(td.getAttribute("colspan"), 10) : null;
    // inline width style (px) compared to a single column width
    const styleW = h.style && h.style.width ? h.style.width : (td && td.style.width) || "";
    spanDetail = `title="${title}" colspan=${colSpan} width="${styleW}"`;
    if ((colSpan && colSpan > 1)) {
      multiDaySpanFound = true;
      break;
    }
  }
  // jsdom has no layout engine, so getBoundingClientRect-derived colSpan/
  // width come back as 0/null. We instead assert FC v6's STRUCTURAL multi-day
  // rendering, which does not depend on layout:
  //
  //  * A multi-day all-day event renders as a horizontal BAR
  //    (.fc-daygrid-block-event) — NOT a single-day dot
  //    (.fc-daygrid-dot-event). The v5 bug collapsed it to one cell.
  //  * Because Sep 1–10 crosses a week boundary in the month grid, FC emits
  //    TWO harness segments for "Home": one carrying fc-event-start (week 1)
  //    and one carrying fc-event-end (week 2). A collapsed single-cell event
  //    would yield exactly one harness with both start+end on it.
  const homeHarnesses = harnesses.filter((h) => {
    const t = h.querySelector(".fc-event-title");
    return t && t.textContent === "Home";
  });
  const homeEvents = homeHarnesses.map((h) => h.querySelector(".fc-event"));
  const isBlockEvent = homeEvents.length > 0 && homeEvents.every((e) => e && /fc-daygrid-block-event/.test(e.className));
  const hasStartSeg = homeEvents.some((e) => e && /fc-event-start/.test(e.className));
  const hasEndSeg = homeEvents.some((e) => e && /fc-event-end/.test(e.className));
  const segCount = homeHarnesses.length;

  check(
    "Multi-day all-day 'Home' renders as block-event bar(s), not a single-day dot",
    isBlockEvent,
    `${segCount} harness segment(s), block-event=${isBlockEvent}`
  );
  check(
    "Multi-day bar spans across the week boundary (>=2 segments with split start/end)",
    multiDaySpanFound || (segCount >= 2 && hasStartSeg && hasEndSeg),
    multiDaySpanFound ? spanDetail : `segments=${segCount} startSeg=${hasStartSeg} endSeg=${hasEndSeg} (jsdom: no layout → colspan/width unavailable, asserting structure)`
  );
}

const failed = results.filter((r) => !r.pass);
console.log("\n" + "=".repeat(60));
console.log(`${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  console.log("FAILURES:", failed.map((f) => f.name).join("; "));
  process.exit(1);
}
process.exit(0);
