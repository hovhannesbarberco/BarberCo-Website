/*
 * POST /api/booking/book
 * { service, startAt, name, phone, email?, note?, requestId, retry?, extra }
 *
 * requestId: one random ID per booking attempt. Sending the same request again never books twice.
 * retry:     true when the page didn't get a clear answer and is sending the same request again.
 * extra:     a hidden field people never see. If it's filled in, it was probably a bot.
 *
 * Errors: invalid (with `fields`), slot_taken, rate_limited, phone_limit, rejected, unavailable
 * (nothing was booked), unconfirmed (it might have been booked, so retry the same request).
 */
import { createCounter, isSameSite, json, overLimit } from "../_lib/http.mjs";
import { SERVICE_IDS } from "../_lib/shop.mjs";
import { isConnected } from "../_lib/square.mjs";
import { createBooking, createCustomer, findBooking, findCustomer, findSlot } from "../_lib/bookings.mjs";

const MAX_BODY = 4000;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const LINK = /https?:\/\/|www\./i;
const HIDDEN = /[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu; // control and text-direction characters

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/*
 * Limits on fake bookings. Each one counts different bookings, so "Try again" isn't counted
 * twice. The shop limits cover everyone together. One barber has at most 19 half-hour times
 * a day, so real customers shouldn't reach them. If they do, they can still book on Square or call.
 */
const PER_PHONE_A_DAY = 5;
const PER_SHOP_AN_HOUR = 15;
const PER_SHOP_A_DAY = 40;
const phoneBookings = createCounter();
const shopBookings = createCounter();

function shopLimitReached(attempt) {
  const over = shopBookings("hour", PER_SHOP_AN_HOUR, HOUR, attempt) || shopBookings("day", PER_SHOP_A_DAY, DAY, attempt);
  if (over) console.error("book: shop limit reached, possible fake bookings");
  return over;
}

function clean(value, max) {
  return typeof value === "string" ? value.replace(HIDDEN, " ").replace(/\s+/g, " ").trim().slice(0, max).trim() : "";
}

/** US/Canada numbers with or without the 1, or an international number starting with +. */
function normalizePhone(value) {
  const text = clean(value, 40);
  const digits = text.replace(/\D/g, "");
  if (text.startsWith("+") && !digits.startsWith("1")) {
    return digits.length >= 9 && digits.length <= 15 ? "+" + digits : "";
  }
  const local = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
  return /^[2-9]\d{2}[2-9]\d{6}$/.test(local) ? "+1" + local : "";
}

function booked(booking) {
  return json(200, { status: booking.status === "PENDING" ? "pending" : "confirmed", startAt: booking.start_at });
}

function failed(err, maybeBooked) {
  console.error("book:", err.message);
  const codes = err.codes || [];
  if (codes.includes("INVALID_PHONE_NUMBER")) {
    return json(400, { error: "invalid", fields: { phone: "We couldn't use this phone number. Check it and try again." } });
  }
  if (codes.includes("INVALID_EMAIL_ADDRESS")) {
    return json(400, { error: "invalid", fields: { email: "Check your email address, or leave it blank." } });
  }
  return json(502, { error: maybeBooked ? "unconfirmed" : "unavailable" });
}

export async function POST(request) {
  if (!isSameSite(request) || !/^application\/json\b/i.test(request.headers.get("content-type") || "")) {
    return json(403, { error: "rejected" });
  }
  if (!isConnected()) return json(503, { error: "unavailable" });
  if (overLimit(request, "book", 8, HOUR / 6)) return json(429, { error: "rate_limited" });
  if (Number(request.headers.get("content-length")) > MAX_BODY * 4) return json(413, { error: "invalid" });

  let input;
  try {
    const text = await request.text();
    input = text.length <= MAX_BODY ? JSON.parse(text) : null;
  } catch {
    input = null;
  }
  if (!input || typeof input !== "object") return json(400, { error: "invalid" });
  if (input.extra) return json(400, { error: "rejected" });

  const { service, requestId } = input;
  const startMs = typeof input.startAt === "string" ? Date.parse(input.startAt) : NaN;
  if (!SERVICE_IDS.has(service) || !Number.isFinite(startMs) ||
      typeof requestId !== "string" || !/^[\w-]{16,64}$/.test(requestId)) {
    return json(400, { error: "invalid" });
  }

  const who = { name: clean(input.name, 100), phone: normalizePhone(input.phone), email: clean(input.email, 254) };
  const note = clean(input.note, 500);
  const fields = {};
  if (who.name.length < 2 || LINK.test(who.name)) fields.name = "Enter your name.";
  if (!who.phone) fields.phone = "Enter a valid phone number, with area code.";
  if (who.email && !EMAIL.test(who.email)) fields.email = "Check your email address, or leave it blank.";
  if (LINK.test(note)) fields.note = "Please leave out links.";
  if (Object.keys(fields).length) return json(400, { error: "invalid", fields });

  const attempt = JSON.stringify([requestId, service, startMs, who.phone]);
  if (phoneBookings(who.phone, PER_PHONE_A_DAY, DAY, attempt)) return json(429, { error: "phone_limit" });

  // On a retry, the first try may have gone through, so "unavailable" would be a guess.
  const retry = input.retry === true;
  let customer, slot;
  try {
    if (retry) {
      if (shopLimitReached(attempt)) return json(503, { error: "unconfirmed" });
      customer = await findCustomer(who) || await createCustomer(who, requestId);
      const earlier = await findBooking(customer.id, service, startMs);
      if (earlier) return booked(earlier);
    }
    slot = startMs > Date.now() && await findSlot(service, startMs);
    if (!slot) return json(409, { error: "slot_taken" });
    if (shopLimitReached(attempt)) return json(503, { error: "unavailable" });
    customer ||= await findCustomer(who) || await createCustomer(who, requestId);
  } catch (err) {
    return failed(err, retry);
  }

  try {
    return booked(await createBooking(slot, customer.id, note, requestId));
  } catch (err) {
    if (err.unclear) return failed(err, true);

    // Square said no. Usually someone else just took the time. But if the first of our two
    // tries did go through, that booking is ours.
    try {
      const mine = await findBooking(customer.id, service, startMs);
      if (mine) return booked(mine);
      if (!await findSlot(service, startMs)) {
        console.error("book:", err.message);
        return json(409, { error: "slot_taken" });
      }
    } catch (checkErr) {
      console.error("book:", err.message);
      return failed(checkErr, true);
    }
    return failed(err, false);
  }
}
