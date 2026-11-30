/* Booking API tests, run against a pretend Square: node --test tests/booking.test.mjs */
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { installFakeSquare } from "./fake-square.mjs";
import { clearLimits, visitorAddress } from "../api/_lib/http.mjs";
import { SERVICE_IDS, addMonths, shopDate, shopMidnight } from "../api/_lib/shop.mjs";
import { SCOPES } from "../api/_lib/square.mjs";
import { monthTimes } from "../api/_lib/bookings.mjs";
import { GET as availability } from "../api/booking/availability.mjs";
import { POST as book } from "../api/booking/book.mjs";
import { GET as connect } from "../api/square/connect.mjs";
import { GET as callback } from "../api/square/callback.mjs";

const SITE = "https://hovhannesbarberco.com";
const SERVICE = [...SERVICE_IDS][0];
const DAY = 24 * 60 * 60 * 1000;

let square;
let visitor = 0;

beforeEach(() => {
  process.env.SQUARE_APPLICATION_ID = "sq0idp-fake";
  process.env.SQUARE_APPLICATION_SECRET = "sq0csp-fake";
  process.env.SQUARE_REFRESH_TOKEN = "fake-refresh-token";
  square = installFakeSquare();
  clearLimits();
  visitor += 1; // a new visitor each test, so the limits don't carry over
  console.error = () => {};
});
afterEach(() => square.uninstall());

const headers = (extra = {}) => ({ host: "hovhannesbarberco.com", "x-real-ip": `10.0.0.${visitor}`, ...extra });

async function getTimes(query) {
  const res = await availability(new Request(`${SITE}/api/booking/availability?${new URLSearchParams(query)}`, { headers: headers() }));
  return { status: res.status, body: await res.json(), res };
}

async function postBooking(body, extraHeaders = {}) {
  const res = await book(new Request(`${SITE}/api/booking/book`, {
    method: "POST",
    headers: headers({ origin: SITE, "content-type": "application/json", ...extraHeaders }),
    body: typeof body === "string" ? body : JSON.stringify(body)
  }));
  return { status: res.status, body: await res.json() };
}

/** An open time a few days from now. */
function openTime(index = 0) {
  const from = Date.now() + 3 * DAY;
  return new Date(square.openTimes(from, from + 5 * DAY)[index]).toISOString();
}

const person = (extra = {}) => ({
  service: SERVICE, startAt: openTime(), name: "Alex Rivera", phone: "(818) 555-0123", requestId: randomUUID(), ...extra
});
const callsTo = (path) => square.calls.filter((c) => c.path === path);

/* ---------- Dates ---------- */

test("shop dates use Pacific time, including when the clocks change", () => {
  assert.equal(new Date(shopMidnight(2026, 12, 1)).toISOString(), "2026-12-01T08:00:00.000Z");
  assert.equal(new Date(shopMidnight(2027, 7, 1)).toISOString(), "2027-07-01T07:00:00.000Z");
  assert.equal(new Date(shopMidnight(2027, 3, 14)).toISOString(), "2027-03-14T08:00:00.000Z"); // clocks go forward at 2am
  assert.equal(new Date(shopMidnight(2027, 3, 15)).toISOString(), "2027-03-15T07:00:00.000Z");
  assert.equal(new Date(shopMidnight(2026, 11, 1)).toISOString(), "2026-11-01T07:00:00.000Z"); // clocks go back at 2am
  assert.equal(new Date(shopMidnight(2026, 11, 2)).toISOString(), "2026-11-02T08:00:00.000Z");
  assert.equal(shopDate(Date.parse("2026-12-01T07:59:00Z")), "2026-11-30");
  assert.equal(addMonths("2026-11", 2), "2027-01");
  assert.equal(addMonths("2026-11", 11), "2027-10");
});

test("every month in the next year is a search Square accepts", async () => {
  const first = shopDate(Date.now()).slice(0, 7);
  for (let i = 0; i <= 11; i++) {
    const month = addMonths(first, i);
    const days = await monthTimes(SERVICE, month);
    for (const date of Object.keys(days)) assert.ok(date.startsWith(month), `${date} is in ${month}`);
  }
});

/* ---------- Availability ---------- */

test("availability groups open times by shop date and skips Tuesdays", async () => {
  const month = addMonths(shopDate(Date.now()).slice(0, 7), 1);
  const { status, body, res } = await getTimes({ service: SERVICE, month });
  assert.equal(status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(body.month, month);
  const dates = Object.keys(body.days);
  assert.ok(dates.length > 20);
  for (const date of dates) {
    assert.notEqual(new Date(date + "T12:00:00Z").getUTCDay(), 2, `${date} is a Tuesday`);
    for (const t of body.days[date]) assert.equal(shopDate(Date.parse(t)), date);
  }
});

test("availability rejects unknown services and bad months without calling Square", async () => {
  for (const query of [
    { service: "NOPE" }, {}, { service: SERVICE, month: "2020-01" }, { service: SERVICE, month: "2099-01" },
    { service: SERVICE, month: "2026-13" }, { service: SERVICE, month: "abc" }
  ]) {
    assert.equal((await getTimes(query)).status, 400, JSON.stringify(query));
  }
  assert.equal(square.calls.length, 0);
});

test("availability limits each visitor", async () => {
  let last;
  for (let i = 0; i < 61; i++) last = await getTimes({ service: "NOPE" });
  assert.equal(last.status, 429);
});

/* ---------- Booking ---------- */

test("booking creates the customer and an accepted booking with buyer-level fields only", async () => {
  const request = person({ email: "alex@example.com", note: "Low  fade\nplease" });
  const { status, body } = await postBooking(request);
  assert.equal(status, 200);
  assert.equal(body.status, "confirmed");
  assert.equal(Date.parse(body.startAt), Date.parse(request.startAt));
  assert.equal(square.customers.length, 1);
  assert.deepEqual(
    [square.customers[0].given_name, square.customers[0].family_name, square.customers[0].phone_number, square.customers[0].email_address],
    ["Alex", "Rivera", "+18185550123", "alex@example.com"]);
  assert.equal(square.bookings.length, 1);
  assert.equal(square.bookings[0].customer_note, "Low fade please");
});

test("tokens are short-lived, limited to our scopes, and never include ALL_WRITE", async () => {
  await postBooking(person());
  for (const { body } of callsTo("POST /oauth2/token")) {
    assert.deepEqual(body.scopes, SCOPES);
    assert.equal(body.short_lived, true);
  }
  assert.ok(!SCOPES.includes("APPOINTMENTS_ALL_WRITE"));
});

test("a booking that needs approval is reported as pending", async () => {
  square.policy = "REQUIRES_ACCEPTANCE";
  assert.equal((await postBooking(person())).body.status, "pending");
});

test("returning customers are matched only when every detail agrees, and are never changed", async () => {
  const existing = { id: "existing", given_name: "Alex", family_name: "Rivera", phone_number: "+18185550123", email_address: "alex@example.com" };
  square.customers.push({ ...existing });

  await postBooking(person({ name: "alex rivera", startAt: openTime(0) }));
  assert.equal(square.bookings[0].customer_id, "existing");

  await postBooking(person({ name: "Sam Rivera", startAt: openTime(1) }));
  assert.notEqual(square.bookings[1].customer_id, "existing");

  await postBooking(person({ email: "other@example.com", startAt: openTime(2) }));
  assert.notEqual(square.bookings[2].customer_id, "existing");

  assert.deepEqual(square.customers[0], existing);
});

test("a taken time returns slot_taken and creates nobody", async () => {
  const request = person();
  square.bookings.push({ start_at: request.startAt, status: "ACCEPTED", customer_id: "someone-else" });
  const { status, body } = await postBooking(request);
  assert.equal(status, 409);
  assert.equal(body.error, "slot_taken");
  assert.equal(square.customers.length, 0);
});

test("times in the past or off the schedule can't be booked", async () => {
  const off = new Date(Date.parse(openTime()) + 7 * 60 * 1000).toISOString();
  for (const startAt of ["2020-01-01T18:00:00Z", off]) {
    assert.equal((await postBooking(person({ startAt }))).body.error, "slot_taken");
  }
  assert.equal(callsTo("POST /v2/bookings").length, 0);
});

test("losing a race for a time returns slot_taken", async () => {
  const request = person();
  square.intercept = ({ path }) => {
    if (path === "POST /v2/customers") square.bookings.push({ start_at: request.startAt, status: "ACCEPTED", customer_id: "someone-else" });
  };
  const { status, body } = await postBooking(request);
  assert.equal(status, 409);
  assert.equal(body.error, "slot_taken");
});

test("a clear refusal from Square while the time is still open is 'unavailable'", async () => {
  square.intercept = ({ path }) => path === "POST /v2/bookings" &&
    { status: 403, errors: [{ code: "FORBIDDEN", detail: "Merchant subscription does not support write operations." }] };
  const { status, body } = await postBooking(person());
  assert.equal(status, 502);
  assert.equal(body.error, "unavailable");
});

test("a lost answer is retried with the identical request and books once", async () => {
  let first = true;
  square.intercept = ({ path }) => {
    if (path === "POST /v2/bookings" && first) { first = false; return "lost"; }
  };
  assert.equal((await postBooking(person())).body.status, "confirmed");
  assert.equal(square.bookings.length, 1);
  const sent = callsTo("POST /v2/bookings");
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0].body, sent[1].body);
});

test("an unconfirmed booking can be retried by the page without booking twice", async () => {
  square.intercept = ({ path }) => (path === "POST /v2/bookings" ? "lost" : undefined);
  const request = person();
  const first = await postBooking(request);
  assert.equal(first.status, 502);
  assert.equal(first.body.error, "unconfirmed");

  square.intercept = null;
  const second = await postBooking({ ...request, retry: true });
  assert.equal(second.status, 200);
  assert.equal(second.body.status, "confirmed");
  assert.equal(square.bookings.length, 1);
  assert.equal(square.customers.length, 1);
});

test("if Square never got the first try, the retry books normally", async () => {
  square.intercept = ({ path }) => (path === "POST /v2/bookings" ? "timeout" : undefined);
  const request = person();
  assert.equal((await postBooking(request)).body.error, "unconfirmed");
  square.intercept = null;
  assert.equal((await postBooking({ ...request, retry: true })).body.status, "confirmed");
  assert.equal(square.bookings.length, 1);
  assert.equal(square.customers.length, 1);
});

test("if Square can't be reached before booking, the answer is 'unavailable' on a first try", async () => {
  square.intercept = ({ path }) => (path.endsWith("availability/search") ? "timeout" : undefined);
  assert.equal((await postBooking(person())).body.error, "unavailable");
  assert.equal((await postBooking(person({ retry: true }))).body.error, "unconfirmed");
});

test("bad details come back as field errors", async () => {
  const { status, body } = await postBooking(person({ name: " ", phone: "555", email: "nope" }));
  assert.equal(status, 400);
  assert.deepEqual(Object.keys(body.fields).sort(), ["email", "name", "phone"]);
  assert.equal(square.calls.length, 0);

  const refused = await postBooking(person({ phone: "+1 (800) 555-0000" }));
  assert.equal(refused.status, 400);
});

test("phone formats", async () => {
  const cases = {
    "818-555-0123": "+18185550123", "1 818 555 0123": "+18185550123", "+1 (818) 555.0123": "+18185550123",
    "+374 91 123456": "+37491123456"
  };
  let i = 0;
  for (const [typed, saved] of Object.entries(cases)) {
    assert.equal((await postBooking(person({ phone: typed, startAt: openTime(i++) }))).status, 200, typed);
    assert.equal(square.customers.at(-1).phone_number, saved);
  }
  for (const bad of ["118-555-0123", "818-055-0123", "8185550123456", "+374"]) {
    assert.ok((await postBooking(person({ phone: bad }))).body.fields?.phone, bad);
  }
});

test("bots, other websites and junk are rejected before Square is called", async () => {
  assert.equal((await postBooking(person({ extra: "spam" }))).body.error, "rejected");
  assert.equal((await postBooking(person(), { origin: "https://evil.example" })).status, 403);
  assert.equal((await postBooking(person(), { "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await postBooking(person(), { "content-type": "text/plain" })).status, 403);
  clearLimits();
  assert.equal((await postBooking(person(), { "content-length": "999999" })).status, 413);
  assert.equal((await postBooking("{nope")).status, 400);
  assert.equal((await postBooking("null")).status, 400);
  assert.equal((await postBooking(person({ note: "x".repeat(5000) }))).status, 400);
  assert.equal((await postBooking(person({ service: "NOPE" }))).status, 400);
  assert.equal(square.calls.length, 0);
});

test("booking attempts are limited per visitor", async () => {
  let last;
  for (let i = 0; i < 9; i++) last = await postBooking(person({ extra: "spam" }));
  assert.equal(last.status, 429);
});

/** Each booking comes from a different visitor, so only the limit being tested applies. */
const fromAnyone = (body, i) => postBooking(body, { "x-real-ip": `203.0.113.${i}`, "sec-fetch-site": "same-origin" });
const otherPhone = (i) => `(818) 555-${String(1000 + i)}`;

test("bookings are limited per phone number, and trying again doesn't count twice", async () => {
  const first = person({ startAt: openTime(0) });
  for (let i = 0; i < 4; i++) assert.equal((await fromAnyone({ ...first, retry: i > 0 }, i)).status, 200);
  for (let i = 1; i < 5; i++) assert.equal((await fromAnyone(person({ startAt: openTime(0) }), 10 + i)).status, 200);
  const calls = square.calls.length;
  const blocked = await fromAnyone(person({ startAt: openTime(0), phone: "+1 818.555.0123" }), 20);
  assert.deepEqual([blocked.status, blocked.body.error], [429, "phone_limit"]);
  assert.equal(square.calls.length, calls);
  assert.equal((await fromAnyone({ ...first, retry: true }, 21)).status, 200); // still gets its answer
  assert.equal((await fromAnyone(person({ startAt: openTime(0), phone: otherPhone(0) }), 22)).status, 200);
  assert.equal(square.bookings.length, 6);
});

test("the whole shop has a limit, whoever is booking, and 'retry' doesn't get around it", async () => {
  for (let i = 0; i < 15; i++) {
    assert.equal((await fromAnyone(person({ startAt: openTime(0), phone: otherPhone(i) }), i)).status, 200);
  }
  const [bookings, customers] = [square.bookings.length, square.customers.length];
  const next = await fromAnyone(person({ startAt: openTime(0), phone: otherPhone(50) }), 50);
  assert.deepEqual([next.status, next.body.error], [503, "unavailable"]);
  const asRetry = await fromAnyone(person({ startAt: openTime(0), phone: otherPhone(51), retry: true }), 51);
  assert.deepEqual([asRetry.status, asRetry.body.error], [503, "unconfirmed"]);
  assert.deepEqual([square.bookings.length, square.customers.length], [bookings, customers]);
});

test("a time that's already taken doesn't use up the shop limit", async () => {
  const taken = new Date(Date.now() - DAY).toISOString();
  for (let i = 0; i < 20; i++) assert.equal((await fromAnyone(person({ startAt: taken, phone: otherPhone(i) }), i)).status, 409);
  assert.equal((await fromAnyone(person({ phone: otherPhone(60) }), 60)).status, 200);
});

test("calendar searches are limited for all visitors together", async () => {
  const load = (i) => availability(new Request(`${SITE}/api/booking/availability?service=${SERVICE}`, {
    headers: headers({ "x-real-ip": `198.51.100.${i % 200}` })
  }));
  for (let i = 0; i < 300; i++) assert.equal((await load(i)).status, 200);
  const calls = square.calls.length;
  assert.equal((await load(300)).status, 503);
  assert.equal(square.calls.length, calls);
});

test("links are refused, and hidden characters are removed", async () => {
  const links = await postBooking(person({ name: "www.spam.example", note: "See https://spam.example" }));
  assert.equal(links.status, 400);
  assert.deepEqual(Object.keys(links.body.fields).sort(), ["name", "note"]);
  assert.equal(square.calls.length, 0);
  assert.equal((await postBooking(person({ note: "Low\u0000 fade \u202Eplease" }))).status, 200);
  assert.equal(callsTo("POST /v2/bookings")[0].body.booking.customer_note, "Low fade please");
});

test("an IPv6 block counts as one visitor", () => {
  const address = (ip) => visitorAddress(new Request(SITE, { headers: { "x-real-ip": ip } }));
  assert.equal(address("203.0.113.9"), "203.0.113.9");
  assert.equal(address("::ffff:203.0.113.9"), "203.0.113.9");
  assert.equal(address("2001:db8:1:2:aaaa::1"), "2001:db8:1:2");
  assert.equal(address("2001:0DB8:1:2:ffff:1:2:3"), "2001:db8:1:2");
  assert.equal(address("2001:db8::5"), "2001:db8:0:0");
  assert.notEqual(address("2001:db8:1:3::1"), address("2001:db8:1:2::1"));
});

test("the security policy allows exactly the inline scripts on the pages", () => {
  const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const policy = JSON.parse(read("vercel.json")).headers[0].headers
    .find(({ key }) => key.startsWith("Content-Security-Policy")).value;
  const used = new Set();
  for (const page of ["index.html", "services.html"]) {
    for (const [, attributes, code] of read(page).matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)) {
      if (attributes.includes("src=") || attributes.includes("ld+json")) continue;
      used.add(`'sha256-${createHash("sha256").update(code).digest("base64")}'`);
    }
  }
  assert.deepEqual([...used].sort(), policy.match(/'sha256-[^']+'/g).sort());
});

test("a revoked token is replaced automatically", async () => {
  await getTimes({ service: SERVICE });
  square.tokens.clear();
  assert.equal((await getTimes({ service: SERVICE })).status, 200);
});

test("without the Square settings, nothing is called", async () => {
  delete process.env.SQUARE_REFRESH_TOKEN;
  assert.equal((await getTimes({ service: SERVICE })).status, 503);
  assert.equal((await postBooking(person())).status, 503);
  assert.equal(square.calls.length, 0);
});

/* ---------- Connecting Square ---------- */

const openConnect = (query = "") => connect(new Request(`${SITE}/api/square/connect${query}`, { headers: headers() }));

test("connecting is switched off once Square is connected or before the app is set up", async () => {
  assert.equal((await openConnect()).status, 403);
  assert.equal((await callback(new Request(`${SITE}/api/square/callback?code=good-code`))).status, 403);
  delete process.env.SQUARE_REFRESH_TOKEN;
  delete process.env.SQUARE_APPLICATION_SECRET;
  assert.equal((await openConnect()).status, 503);
  assert.equal(square.calls.length, 0);
});

test("mixed-up Square settings are caught before signing in, without showing them", async () => {
  delete process.env.SQUARE_REFRESH_TOKEN;
  for (const [name, value] of [
    ["SQUARE_APPLICATION_SECRET", "EAAA-an-access-token"],
    ["SQUARE_APPLICATION_SECRET", "sandbox-sq0csb-fake"],
    ["SQUARE_APPLICATION_ID", "sandbox-sq0idb-fake"]
  ]) {
    const good = process.env[name];
    process.env[name] = value;
    const res = await openConnect();
    const text = await res.text();
    assert.equal(res.status, 503);
    assert.ok(text.includes(`${name}</code> isn't`));
    assert.ok(!text.includes(value));
    process.env[name] = good;
  }
  assert.equal(square.calls.length, 0);
});

test("spaces and line breaks around the Square settings are ignored", async () => {
  process.env.SQUARE_APPLICATION_ID = " sq0idp-fake\n";
  process.env.SQUARE_APPLICATION_SECRET = "sq0csp-fake\r\n";
  delete process.env.SQUARE_REFRESH_TOKEN;
  const start = await openConnect();
  const target = new URL(start.headers.get("location"));
  assert.equal(target.searchParams.get("client_id"), "sq0idp-fake");
  const query = new URLSearchParams({ code: "good-code", state: target.searchParams.get("state") });
  const res = await callback(new Request(`${SITE}/api/square/callback?${query}`, {
    headers: { cookie: start.headers.get("set-cookie").split(";")[0] }
  }));
  assert.equal(res.status, 200);
});

test("a failed connection says which step failed and why, without secrets", async () => {
  delete process.env.SQUARE_REFRESH_TOKEN;
  const attempt = async () => {
    const start = await openConnect();
    const state = new URL(start.headers.get("location")).searchParams.get("state");
    const res = await callback(new Request(`${SITE}/api/square/callback?${new URLSearchParams({ code: "good-code", state })}`, {
      headers: { cookie: start.headers.get("set-cookie").split(";")[0] }
    }));
    assert.equal(res.status, 502);
    return res.text();
  };

  process.env.SQUARE_APPLICATION_SECRET = "sq0csp-wrong";
  const wrongSecret = await attempt();
  assert.ok(wrongSecret.includes("Step 1 of 4"));
  assert.ok(wrongSecret.includes("/oauth2/token 401: service.not_authorized Not Authorized"));
  assert.ok(!wrongSecret.includes("sq0csp-wrong"));

  process.env.SQUARE_APPLICATION_SECRET = "sq0csp-fake";
  square.intercept = ({ body }) => body?.grant_type === "refresh_token" && { status: 401, errors: [{ code: "UNAUTHORIZED" }] };
  const limited = await attempt();
  assert.ok(limited.includes("Step 2 of 4"));
  assert.ok(!limited.includes("fake-refresh-token"));
});

test("the app ID and secret can be checked without signing in", async () => {
  assert.equal((await openConnect("?check")).status, 403); // off once connected
  delete process.env.SQUARE_REFRESH_TOKEN;

  const good = await (await openConnect("?check")).text();
  assert.ok(good.includes("fake.invalid Invalid refresh_token: [hidden]"));

  process.env.SQUARE_APPLICATION_SECRET = "sq0csp-wrong";
  const bad = await (await openConnect("?check")).text();
  assert.ok(bad.includes("service.not_authorized Not Authorized"));
  assert.ok(!bad.includes("sq0csp-wrong"));

  for (let i = 0; i < 3; i++) await openConnect("?check");
  assert.equal((await openConnect("?check")).status, 429);
  assert.equal(square.calls.length, 5);
});

test("Square's token errors never repeat our login values", async () => {
  delete process.env.SQUARE_REFRESH_TOKEN;
  square.intercept = ({ body }) => ({
    status: 401, errors: [{ code: "UNAUTHORIZED", detail: `bad ${body.client_secret} ${body.refresh_token || body.code}` }]
  });
  const text = await (await openConnect("?check")).text();
  assert.ok(text.includes("UNAUTHORIZED bad [hidden] [hidden]"));
  assert.ok(!text.includes("sq0csp-fake"));
});

test("the owner can connect, and the token is shown only after a working check", async () => {
  delete process.env.SQUARE_REFRESH_TOKEN;
  const start = await openConnect();
  assert.equal(start.status, 302);
  const target = new URL(start.headers.get("location"));
  assert.equal(target.origin + target.pathname, "https://connect.squareup.com/oauth2/authorize");
  assert.equal(target.searchParams.get("session"), "false");
  assert.equal(target.searchParams.get("scope"), SCOPES.join(" "));
  assert.ok(!target.href.includes("sq0csp-fake"));
  const cookie = start.headers.get("set-cookie");
  assert.match(cookie, /HttpOnly; Secure; SameSite=Lax/);

  const state = target.searchParams.get("state");
  const back = (query, sent = cookie.split(";")[0]) =>
    callback(new Request(`${SITE}/api/square/callback?${new URLSearchParams(query)}`, { headers: { cookie: sent } }));

  // Wrong or missing state, declined, and a bad code never show a token.
  for (const res of [
    await back({ code: "good-code", state: "wrong" }), await back({ code: "good-code", state }, "x=1"),
    await back({ code: "good-code" }, "hbc_square_state="), await back({ error: "access_denied", state }), await back({ code: "bad", state })
  ]) {
    assert.ok(res.status >= 400);
    assert.ok(!(await res.text()).includes("fake-refresh-token"));
  }

  // A check that fails (for example, the wrong Square account) doesn't show one either.
  square.intercept = ({ path }) => path.endsWith("availability/search") && { status: 400, errors: [{ code: "NOT_FOUND", detail: "<location>" }] };
  const failed = await (await back({ code: "good-code", state })).text();
  assert.ok(!failed.includes("fake-refresh-token"));
  assert.ok(failed.includes("&lt;location&gt;"));

  square.intercept = null;
  const ok = await back({ code: "good-code", state });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("cache-control"), "no-store");
  assert.ok((await ok.text()).includes("fake-refresh-token"));
});
