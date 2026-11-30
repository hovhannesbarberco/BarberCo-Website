/* Square Bookings and Customers calls used by the booking API. */
import { createHash } from "node:crypto";
import { SHOP, shopDate, shopMidnight } from "./shop.mjs";
import { square } from "./square.mjs";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const iso = (ms) => new Date(ms).toISOString();

/** Open times for a service between two moments. Square needs a range of 24 hours to 31 days. */
export async function searchTimes(serviceId, from, to, token) {
  const data = await square("POST", "/v2/bookings/availability/search", {
    query: {
      filter: {
        start_at_range: { start_at: iso(from), end_at: iso(Math.max(to, from + 24 * HOUR)) },
        location_id: SHOP.locationId,
        segment_filters: [
          { service_variation_id: serviceId, team_member_id_filter: { any: [SHOP.teamMemberId] } }
        ]
      }
    }
  }, token);
  return data.availabilities || [];
}

/** Open times in a month ("2026-12"), grouped by the shop's date: { "2026-12-02": ["...Z", ...] } */
export async function monthTimes(serviceId, month, now = Date.now()) {
  const [y, m] = month.split("-").map(Number);
  // Start a minute from now so the range can't begin in the past by the time Square reads it.
  const from = Math.max(shopMidnight(y, m, 1), now + MINUTE);
  const days = {};
  for (const slot of await searchTimes(serviceId, from, shopMidnight(y, m + 1, 1))) {
    const date = shopDate(Date.parse(slot.start_at));
    if (date.startsWith(month)) (days[date] ??= []).push(slot.start_at);
  }
  for (const times of Object.values(days)) times.sort();
  return days;
}

/** The exact open slot, or undefined if it's no longer free. */
export async function findSlot(serviceId, startMs, now = Date.now()) {
  // Search from the start of that day, as the calendar does.
  const [y, m, d] = shopDate(startMs).split("-").map(Number);
  const from = Math.max(shopMidnight(y, m, d), now + MINUTE);
  const slots = await searchTimes(serviceId, from, from + 25 * HOUR);
  return slots.find((s) => Date.parse(s.start_at) === startMs);
}

/* ---------- Customers ---------- */

const same = (a, b) => (a || "").trim().toLowerCase() === (b || "").trim().toLowerCase();

/**
 * An existing customer whose phone, name and (if given) email all match. Anything else
 * becomes a new customer: someone typing another person's number must never be able to
 * change that person's profile.
 */
export async function findCustomer(who) {
  const data = await square("POST", "/v2/customers/search", {
    query: { filter: { phone_number: { exact: who.phone } } },
    limit: 100
  });
  return (data.customers || []).find((c) =>
    same([c.given_name, c.family_name].filter(Boolean).join(" "), who.name) &&
    (!who.email || same(c.email_address, who.email)));
}

export async function createCustomer(who, requestId) {
  const [first, ...rest] = who.name.split(" ");
  const data = await square("POST", "/v2/customers", {
    idempotency_key: requestKey("customer", requestId, who.phone, who.name, who.email),
    given_name: first,
    family_name: rest.join(" ") || undefined,
    phone_number: who.phone,
    email_address: who.email || undefined
  });
  return data.customer;
}

/** The same request always gets the same key, so Square won't make duplicates if we send it twice. */
function requestKey(...parts) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/* ---------- Bookings ---------- */

const ACTIVE = ["ACCEPTED", "PENDING"];

/** This customer's booking of this service at this time, if our app already made it. */
export async function findBooking(customerId, serviceId, startMs) {
  const query = new URLSearchParams({
    customer_id: customerId,
    location_id: SHOP.locationId,
    start_at_min: iso(startMs),
    start_at_max: iso(startMs + MINUTE)
  });
  const data = await square("GET", `/v2/bookings?${query}`);
  return (data.bookings || []).find((b) =>
    ACTIVE.includes(b.status) &&
    Date.parse(b.start_at) === startMs &&
    (b.appointment_segments || []).some((s) => s.service_variation_id === serviceId));
}

/** Books the slot. If Square doesn't answer clearly, sends the identical request once more. */
export async function createBooking(slot, customerId, note, requestId) {
  const segment = slot.appointment_segments[0];
  const booking = {
    start_at: slot.start_at,
    location_id: SHOP.locationId,
    customer_id: customerId,
    customer_note: note || undefined,
    // No duration_minutes or seller_note: buyer-level apps can't set them.
    appointment_segments: [{
      team_member_id: segment.team_member_id,
      service_variation_id: segment.service_variation_id,
      service_variation_version: segment.service_variation_version
    }]
  };
  const body = { idempotency_key: requestKey("booking", requestId, booking), booking };
  try {
    return (await square("POST", "/v2/bookings", body)).booking;
  } catch (err) {
    if (!err.unclear) throw err;
    return (await square("POST", "/v2/bookings", body)).booking;
  }
}
