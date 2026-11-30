/*
 * GET /api/booking/availability?service=<squareVariationId>&month=2026-12
 * Open times for one service in one month. Without `month`, the current one at the shop.
 */
import { createCounter, json, overLimit } from "../_lib/http.mjs";
import { SERVICE_IDS, SHOP, addMonths, shopDate } from "../_lib/shop.mjs";
import { isConnected } from "../_lib/square.mjs";
import { monthTimes } from "../_lib/bookings.mjs";

const MINUTE = 60 * 1000;
const searches = createCounter();

export async function GET(request) {
  if (!isConnected()) return json(503, { error: "unavailable" });
  if (overLimit(request, "availability", 60, MINUTE)) return json(429, { error: "rate_limited" });

  const params = new URL(request.url).searchParams;
  const service = params.get("service");
  const today = shopDate(Date.now());
  const firstMonth = today.slice(0, 7);
  const lastMonth = addMonths(firstMonth, SHOP.monthsAhead);
  const month = params.get("month") || firstMonth;

  if (!SERVICE_IDS.has(service) || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || month < firstMonth || month > lastMonth) {
    return json(400, { error: "invalid" });
  }

  // A limit for all visitors together, so a flood can't use up Square's own limits and stop bookings.
  if (searches("all", 300, MINUTE)) {
    console.error("availability: too many searches from all visitors");
    return json(503, { error: "unavailable" });
  }

  try {
    const days = await monthTimes(service, month);
    return json(200, { timeZone: SHOP.timeZone, today, month, firstMonth, lastMonth, days });
  } catch (err) {
    console.error("availability:", err.message);
    return json(502, { error: "unavailable" });
  }
}
