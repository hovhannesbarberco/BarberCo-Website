/*
 * GET /api/square/callback
 * Square sends the owner back here after they approve. This checks that the connection
 * really works for this shop, then shows the refresh token once, to paste into Vercel.
 * Nothing is stored here. Switched off once SQUARE_REFRESH_TOKEN is set.
 */
import { timingSafeEqual } from "node:crypto";
import { connectBlocked, escapeHtml, setupPage, STATE_COOKIE, stateCookie } from "../_lib/setup-page.mjs";
import { SERVICE_IDS } from "../_lib/shop.mjs";
import { newAccessToken, obtainToken, square } from "../_lib/square.mjs";
import { searchTimes } from "../_lib/bookings.mjs";

const DAY = 24 * 60 * 60 * 1000;
const AGAIN = '<p><a href="/api/square/connect">Start again</a></p>';

function stateMatches(request, state) {
  const cookie = (request.headers.get("cookie") || "")
    .split(/;\s*/).find((c) => c.startsWith(STATE_COOKIE + "="));
  const a = Buffer.from(cookie ? cookie.slice(STATE_COOKIE.length + 1) : "");
  const b = Buffer.from(state || "");
  return a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

export async function GET(request) {
  const blocked = connectBlocked();
  if (blocked) return blocked;

  const page = (status, title, body) => setupPage(status, title, body, { "Set-Cookie": stateCookie("", 0) });
  const params = new URL(request.url).searchParams;

  if (!stateMatches(request, params.get("state"))) {
    return page(400, "This link has expired", "<p>Start again in the same browser, and approve within 10 minutes.</p>" + AGAIN);
  }
  if (!params.get("code")) {
    return page(400, "Square wasn't connected", "<p>The request wasn't approved on Square.</p>" + AGAIN);
  }

  let step = "1 of 4 (exchanging the approval for a refresh token)";
  try {
    const granted = await obtainToken({ grant_type: "authorization_code", code: params.get("code") });
    // Test it the same way the booking API will use it, including the shop, barber and service IDs.
    step = "2 of 4 (getting a limited access token)";
    const { access_token: token } = await newAccessToken(granted.refresh_token);
    step = "3 of 4 (reading the booking settings)";
    const { business_booking_profile: profile = {} } =
      await square("GET", "/v2/bookings/business-booking-profile", null, token);
    step = "4 of 4 (finding open times)";
    const from = Date.now() + 60 * 1000;
    const times = await searchTimes([...SERVICE_IDS][0], from, from + 14 * DAY, token);

    return page(200, "Square is connected", `
      <p>The connection works: Square found <strong>${times.length}</strong> open times for the first service on the
      menu in the next 14 days. Booking policy: <code>${escapeHtml(profile.booking_policy || "unknown")}</code>.</p>
      <p><strong>Last step.</strong> In Vercel, add an environment variable named <code>SQUARE_REFRESH_TOKEN</code>
      (Production, Sensitive) with this value, then redeploy:</p>
      <code class="token">${escapeHtml(granted.refresh_token)}</code>
      <p>It works like a password, so don't share it or put it in the code. It's only shown here once. Close this page when you're done.</p>`);
  } catch (err) {
    const details = `Step ${step}: ${err.message}`;
    console.error("square connect:", details);
    return page(502, "Square approved, but the check failed",
      `<p>Nothing was saved. Details (no secrets here, so this is safe to share):</p><p><code>${escapeHtml(details)}</code></p>` + AGAIN);
  }
}
