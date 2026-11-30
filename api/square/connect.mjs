/*
 * GET /api/square/connect
 * One-time setup: sends the shop's Square owner to Square to approve this site.
 * Switched off once SQUARE_REFRESH_TOKEN is set.
 */
import { randomBytes } from "node:crypto";
import { connectBlocked, stateCookie } from "../_lib/setup-page.mjs";
import { SCOPES, SQUARE_URL } from "../_lib/square.mjs";

export function GET() {
  const blocked = connectBlocked();
  if (blocked) return blocked;

  const state = randomBytes(32).toString("base64url");
  const query = new URLSearchParams({
    client_id: process.env.SQUARE_APPLICATION_ID,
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
