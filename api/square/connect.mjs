/*
 * GET /api/square/connect
 * One-time setup: sends the shop's Square owner to Square to approve this site.
 * GET /api/square/connect?check tests the app ID and secret without signing in.
 * Both are switched off once SQUARE_REFRESH_TOKEN is set.
 */
import { randomBytes } from "node:crypto";
import { overLimit } from "../_lib/http.mjs";
import { connectBlocked, escapeHtml, setupPage, stateCookie } from "../_lib/setup-page.mjs";
import { obtainToken, SCOPES, SQUARE_URL, settings } from "../_lib/square.mjs";

/*
 * Sends a refresh token that doesn't exist, so it can't change anything. Square doesn't
 * document its answers. A developer found that "Not Authorized" means the app ID or secret is
 * wrong, and "Invalid refresh token" means they're right (Square developer forum, thread 27690).
 */
async function checkSecret(request) {
  if (overLimit(request, "square-check", 5, 60 * 1000)) {
    return setupPage(429, "Too many checks", "<p>Wait a minute, then try again.</p>");
  }
  let answer = "no error";
  try {
    await obtainToken({ grant_type: "refresh_token", refresh_token: "made-up-refresh-token" });
  } catch (err) {
    answer = err.message;
  }
  return setupPage(200, "Square's answer", `
    <p>We sent the app ID and secret with a made-up refresh token. Square answered:</p>
    <p><code>${escapeHtml(answer)}</code></p>
    <p><strong>Not Authorized</strong> should mean the ID or secret is wrong. <strong>Invalid refresh token</strong>
    should mean both are right, so you can connect.</p>
    <p><a href="/api/square/connect">Connect Square</a></p>`);
}

export async function GET(request) {
  const blocked = connectBlocked();
  if (blocked) return blocked;
  if (new URL(request.url).searchParams.has("check")) return checkSecret(request);

  const state = randomBytes(32).toString("base64url");
  const query = new URLSearchParams({
    client_id: settings().appId,
    scope: SCOPES.join(" "),
    session: "false",
    state
  });
  return new Response(null, {
    status: 302,
    headers: {
      Location: `${SQUARE_URL}/oauth2/authorize?${query}`,
      "Set-Cookie": stateCookie(state, 600),
      "Cache-Control": "no-store"
    }
  });
}
