/* Plain page for the one-time Square connection (/api/square/connect and /callback). */
import { settings } from "./square.mjs";

const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (c) => ESCAPES[c]);

/** `body` is HTML: escape anything that isn't ours. */
export function setupPage(status, title, body, headers = {}) {
  return new Response(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  body { margin: 0; padding: 2rem 1rem; background: #f5ecdd; color: #2b1a12; font: 16px/1.6 system-ui, sans-serif; }
  main { max-width: 40rem; margin: auto; padding: 1.5rem; background: #fbf7f0; border: 1px solid rgba(43, 26, 18, .15); }
  h1 { margin: 0 0 1rem; color: #2c4535; font-size: 1.5rem; line-height: 1.25; }
  code { padding: .1em .3em; background: #eee3d0; overflow-wrap: anywhere; }
  .token { display: block; padding: 1rem; user-select: all; -webkit-user-select: all; }
</style>
</head>
<body><main><h1>${escapeHtml(title)}</h1>${body}</main></body>
</html>`, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex",
      ...headers
    }
  });
}

/** A page explaining why connecting isn't possible right now, or null if it is. */
export function connectBlocked() {
  const { appId, appSecret, refreshToken } = settings();
  if (refreshToken) {
    return setupPage(403, "Square is already connected",
      "<p>To connect it again, delete <code>SQUARE_REFRESH_TOKEN</code> in Vercel and redeploy, then come back to this page.</p>");
  }
  if (!appId || !appSecret) {
    return setupPage(503, "Not ready to connect yet",
      "<p>Add <code>SQUARE_APPLICATION_ID</code> and <code>SQUARE_APPLICATION_SECRET</code> in Vercel (Production) and redeploy, then come back to this page.</p>");
  }
  // Catch a mix-up (Sandbox values, or an access token instead of the secret) before anyone
  // signs in. This only says which setting looks wrong, never its value.
  const wrong = [
    appId.startsWith("sq0idp-") ? "" :
      "<p><code>SQUARE_APPLICATION_ID</code> isn't a Production application ID. It should start with <code>sq0idp-</code>.</p>",
    appSecret.startsWith("sq0csp-") ? "" :
      "<p><code>SQUARE_APPLICATION_SECRET</code> isn't a Production application secret. It should start with <code>sq0csp-</code>. An access token won't work here.</p>"
  ].join("");
  if (wrong) {
    return setupPage(503, "Check the Square settings", wrong +
      "<p>Copy both from the app's <strong>OAuth</strong> page in the Square Developer Console, with <strong>Production</strong> selected. Update them in Vercel and redeploy, then come back to this page.</p>");
  }
  return null;
}

export const STATE_COOKIE = "hbc_square_state";
export const stateCookie = (value, maxAge) =>
  `${STATE_COOKIE}=${value}; Path=/api/square; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
