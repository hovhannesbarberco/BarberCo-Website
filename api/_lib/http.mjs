/* Small helpers shared by the booking API routes. */

export function json(status, body) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

/*
 * Simple limit per visitor. It's kept in this function instance's memory, so it slows
 * abuse down but isn't exact. A Vercel Firewall rate-limit rule is the stronger option
 * (see the README).
 */
const hits = new Map();

export function overLimit(request, name, max, windowMs) {
  const now = Date.now();
  if (hits.size > 5000) {
    for (const [key, hit] of hits) if (hit.resetAt <= now) hits.delete(key);
  }
  const ip = request.headers.get("x-real-ip") || "unknown";
  const key = `${name} ${ip}`;
  const hit = hits.get(key);
  if (!hit || hit.resetAt <= now) {
    hits.set(key, { count: 1, resetAt: now + windowMs });
    return false;
  }
  hit.count += 1;
  return hit.count > max;
}

/** Blocks other websites from posting bookings through a visitor's browser. */
export function isSameSite(request) {
  const host = request.headers.get("x-forwarded-host") || request.headers.get("host");
  try {
    return new URL(request.headers.get("origin")).host === host;
  } catch {
    return false;
  }
}
