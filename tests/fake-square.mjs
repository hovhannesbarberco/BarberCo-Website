/*
 * A pretend Square for tests and local preview. It replaces fetch() for Square's address,
 * follows the rules in Square's docs that our code relies on, and never touches the real
 * account. Anything not sent to Square is passed through to the real fetch().
 */
import { SERVICE_IDS, SHOP, shopDate, shopMidnight } from "../api/_lib/shop.mjs";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
// Shop hours as [open, close], Sunday first. Closed on Tuesday.
const HOURS = [[10, 17.5], [9, 18.5], null, [9, 18.5], [9, 18.5], [9, 18.5], [9, 18.5]];
const BUYER_SCOPES = ["APPOINTMENTS_READ", "APPOINTMENTS_WRITE"];
const SERVICE_VERSION = 1794867511324;

export function installFakeSquare(options = {}) {
  const realFetch = globalThis.fetch;
  const state = {
    policy: "ACCEPT_ALL",
    bookings: [],
    customers: [],
    tokens: new Map(),
    calls: [],
    /** Tests can set this: (call) => "timeout" | "lost" | { status, errors } | undefined. "lost" does the work, then drops the answer. */
    intercept: null,
    replies: new Map(),
    nextId: 1,
    ...options
  };
  const id = (prefix) => `${prefix}${state.nextId++}`;
  const reply = (status, body) => Response.json(body, { status });
  const error = (status, code, detail = "", field) => reply(status, { errors: [{ category: "INVALID_REQUEST_ERROR", code, detail, field }] });

  function openTimes(from, to) {
    const times = [];
    const [y, m, d] = shopDate(from).split("-").map(Number);
    for (let i = 0; i <= 32; i++) {
      const midnight = shopMidnight(y, m, d + i);
      if (midnight >= to) break;
      const hours = HOURS[new Date(Date.UTC(y, m - 1, d + i)).getUTCDay()];
      if (!hours) continue;
      // Hours are clock times, so count from noon to stay right on days the clocks change.
      const noon = shopMidnight(y, m, d + i + 1) - 12 * HOUR;
      for (let h = hours[0]; h < hours[1] - 0.5; h += 0.5) {
        const t = noon + (h - 12) * HOUR;
        if (t >= from && t < to && !state.bookings.some((b) => b.status !== "CANCELLED_BY_SELLER" && Date.parse(b.start_at) === t)) times.push(t);
      }
    }
    return times;
  }

  function once(body, make) {
    const key = body.idempotency_key;
    if (!key) return make();
    const text = JSON.stringify(body);
    const earlier = state.replies.get(key);
    if (earlier) return earlier.text === text ? reply(200, earlier.result) : error(400, "IDEMPOTENCY_KEY_REUSED");
    const res = make();
    if (res.ok) res.clone().json().then((result) => state.replies.set(key, { text, result }));
    return res;
  }

  const routes = {
    "POST /oauth2/token": (body) => {
      if (body.client_id !== "sq0idp-fake" || body.client_secret !== "sq0csp-fake") {
        return reply(401, { message: "Not Authorized", type: "service.not_authorized" });
      }
      const good = (body.grant_type === "authorization_code" && body.code === "good-code") ||
        (body.grant_type === "refresh_token" && body.refresh_token === "fake-refresh-token");
      if (!good) return reply(401, { message: `Invalid ${body.grant_type}: ${body.code || body.refresh_token}`, type: "fake.invalid" });
      const token = id("token-");
      const expires = Date.now() + (body.short_lived ? 1 : 30) * DAY;
      state.tokens.set(token, { scopes: body.scopes || ["EVERYTHING"], expires });
      return reply(200, {
        access_token: token, token_type: "bearer", expires_at: new Date(expires).toISOString(),
        refresh_token: "fake-refresh-token", short_lived: Boolean(body.short_lived)
      });
    },

    "GET /v2/bookings/business-booking-profile": () =>
      reply(200, { business_booking_profile: { booking_policy: state.policy, booking_enabled: true } }),

    "POST /v2/bookings/availability/search": (body) => {
      const filter = body.query.filter;
      const from = Date.parse(filter.start_at_range.start_at);
      const to = Date.parse(filter.start_at_range.end_at);
      const segment = filter.segment_filters[0];
      if (from < Date.now()) return error(400, "INVALID_TIME_RANGE", "starts in the past");
      if (to - from < DAY || to - from > 31 * DAY) return error(400, "INVALID_TIME_RANGE", "must be 24 hours to 31 days");
      if (filter.location_id !== SHOP.locationId) return error(400, "NOT_FOUND", "location");
      if (!SERVICE_IDS.has(segment.service_variation_id)) return error(400, "NOT_FOUND", "service");
      if (segment.team_member_id_filter.any[0] !== SHOP.teamMemberId) return error(400, "NOT_FOUND", "team member");
      return reply(200, {
        availabilities: openTimes(from, to).map((t) => ({
          start_at: new Date(t).toISOString().replace(".000", ""),
          location_id: SHOP.locationId,
          appointment_segments: [{
            duration_minutes: 30, team_member_id: SHOP.teamMemberId,
            service_variation_id: segment.service_variation_id, service_variation_version: SERVICE_VERSION
          }]
        })),
        errors: []
      });
    },

    "GET /v2/bookings": (_body, params) => {
      const from = Date.parse(params.get("start_at_min"));
      const to = Date.parse(params.get("start_at_max"));
      const bookings = state.bookings.filter((b) => b.byApp && b.customer_id === params.get("customer_id") &&
        Date.parse(b.start_at) >= from && Date.parse(b.start_at) <= to);
      return reply(200, bookings.length ? { bookings } : {});
    },

    "POST /v2/bookings": (body, _params, token) => once(body, () => {
      if (token.scopes.includes("APPOINTMENTS_ALL_WRITE") || token.scopes.includes("EVERYTHING")) {
        return error(403, "FORBIDDEN", "Merchant subscription does not support write operations.");
      }
      const b = body.booking;
      const segment = b.appointment_segments[0];
      if ("seller_note" in b || "duration_minutes" in segment) return error(403, "INSUFFICIENT_SCOPES");
      if (segment.service_variation_version !== SERVICE_VERSION) return error(400, "VERSION_MISMATCH");
      const customer = state.customers.find((c) => c.id === b.customer_id);
      if (!customer?.phone_number) return error(400, "MISSING_REQUIRED_PARAMETER", "", "phone");
      const t = Date.parse(b.start_at);
      if (!openTimes(t, t + 1).length) return error(400, "BAD_REQUEST", "That time is no longer available.");
      const booking = { id: id("booking-"), status: state.policy === "ACCEPT_ALL" ? "ACCEPTED" : "PENDING", version: 0, ...b };
      state.bookings.push({ ...booking, byApp: true });
      return reply(200, { booking });
    }),

    "POST /v2/customers/search": (body) => {
      const phone = body.query.filter.phone_number.exact;
      const customers = state.customers.filter((c) => c.phone_number === phone);
      return reply(200, customers.length ? { customers } : {});
    },

    "POST /v2/customers": (body) => once(body, () => {
      if (body.phone_number === "+18005550000") return error(400, "INVALID_PHONE_NUMBER", body.phone_number, "phone_number");
      const { idempotency_key, ...details } = body;
      const customer = { id: id("customer-"), ...details };
      state.customers.push(customer);
      return reply(200, { customer });
    })
  };

  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (url.origin !== "https://connect.squareup.com") return realFetch(input, init);

    const method = init.method || "GET";
    const path = `${method} ${url.pathname}`;
    const body = init.body ? JSON.parse(init.body) : null;
    const call = { path, body, params: url.searchParams };
    state.calls.push(call);

    const action = state.intercept?.(call);
    if (action === "timeout") throw new DOMException("timed out", "TimeoutError");
    if (action?.status) return reply(action.status, { errors: action.errors || [] });

    const route = routes[path];
    if (!route) return error(404, "NOT_FOUND", path);

    let token = null;
    if (url.pathname !== "/oauth2/token") {
      token = state.tokens.get((init.headers.Authorization || "").replace("Bearer ", ""));
      if (!token || token.expires < Date.now()) return error(401, "UNAUTHORIZED");
      const needed = url.pathname.startsWith("/v2/customers") ? ["CUSTOMERS_READ", "CUSTOMERS_WRITE"] : BUYER_SCOPES;
      if (!token.scopes.includes("EVERYTHING") && !needed.every((s) => token.scopes.includes(s))) return error(403, "INSUFFICIENT_SCOPES");
    }
    const res = route(body, url.searchParams, token);
    if (action === "lost") throw new DOMException("timed out", "TimeoutError");
    return res;
  };

  return Object.assign(state, {
    openTimes,
    uninstall() { globalThis.fetch = realFetch; }
  });
}
