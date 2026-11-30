/*
 * Shop settings used by the booking API. Nothing here is secret: the same IDs are in
 * data/services.json and assets/js/config.js. Secrets live in Vercel's environment
 * variables (see square.mjs).
 */
import { readFileSync } from "node:fs";

export const SHOP = {
  locationId: "LYPDVCS8S0YFS",
  teamMemberId: "TMljDILHGs-W5UIt", // Hovhannes
  timeZone: "America/Los_Angeles",
  monthsAhead: 11 // Square lets customers book up to 365 days ahead
};

// Only services on the site's own menu can be booked. vercel.json ships this file with the functions.
const menu = JSON.parse(readFileSync(new URL("../../data/services.json", import.meta.url), "utf8"));
export const SERVICE_IDS = new Set(menu.map((s) => s.squareVariationId).filter(Boolean));

/* ---------- Dates in the shop's time zone ---------- */

const shopClock = new Intl.DateTimeFormat("en-US", {
  timeZone: SHOP.timeZone,
  hourCycle: "h23",
  year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit"
});

function shopParts(ms) {
  return Object.fromEntries(shopClock.formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
}

/** "2026-12-02": the shop's calendar date at this moment. */
export function shopDate(ms) {
  const p = shopParts(ms);
  return `${p.year}-${p.month}-${p.day}`;
}

function offsetAt(ms) {
  const p = shopParts(ms);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}

/** Midnight at the shop, in ms. `month` is 1-12. Days and months past the end roll over, as in Date.UTC. */
export function shopMidnight(year, month, day) {
  const guess = Date.UTC(year, month - 1, day);
  return guess - offsetAt(guess - offsetAt(guess));
}

/** "2026-11" plus n months. */
export function addMonths(month, n) {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7);
}
