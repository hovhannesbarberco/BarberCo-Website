/* Small helpers shared by the booking API routes. */

export function json(status, body) {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" }
  });
}

/*
 * Simple limits. They're kept in each function instance's memory, so they slow abuse down
 * but aren't exact, and they start again when the instance does. The Vercel Firewall
 * rate-limit rule works alongside them (see the README).
 */
const MAX_KEYS = 5000;
const counters = [];

/**
 * Makes a function that returns true once `key` has been used more than `max` times in
 * the window. Using the same `id` again isn't counted again.
 */
export function createCounter() {
  const entries = new Map();
  counters.push(entries);
  return function isOver(key, max, windowMs, id = Symbol()) {
    const now = Date.now();
    let entry = entries.get(key);
    if (!entry || entry.resetAt <= now) {
      entries.delete(key);
      if (entries.size >= MAX_KEYS) {
        for (const [k, e] of entries) if (e.resetAt <= now) entries.delete(k);
        // Still full: forget the oldest one, so this can't use up the memory.
        if (entries.size >= MAX_KEYS) entries.delete(entries.keys().next().value);
      }
      entry = { ids: new Set(), resetAt: now + windowMs };
      entries.set(key, entry);
    }
    if (entry.ids.has(id)) return false;
    if (entry.ids.size >= max) return true;
    entry.ids.add(id);
    return false;
  };
}

/** For the tests. */
export function clearLimits() {
  for (const entries of counters) entries.clear();
}

/**
 * The visitor's address, which Vercel sets. One IPv6 connection usually has a whole block
 * of addresses (a /64), so the block counts as one visitor.
 */
export function visitorAddress(request) {
  const ip = request.headers.get("x-real-ip") || "unknown";
  if (!ip.includes(":")) return ip;
  if (ip.includes(".")) return ip.slice(ip.lastIndexOf(":") + 1); // IPv4 written as IPv6
  const [start, end] = ip.toLowerCase().split("::").map((part) => (part ? part.split(":") : []));
  const groups = end ? [...start, ...Array(Math.max(0, 8 - start.length - end.length)).fill("0"), ...end] : start;
  return groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, "")).join(":");
}

const visits = createCounter();

/** Limits each visitor. */
export function overLimit(request, name, max, windowMs) {
  return visits(`${name} ${visitorAddress(request)}`, max, windowMs);
}

/** Blocks other websites from posting bookings through a visitor's browser. */
export function isSameSite(request) {
  const from = request.headers.get("sec-fetch-site"); // sent by current browsers
  if (from && from !== "same-origin") return false;
  const host = request.headers.get("x-forwarded-host") || request.headers.get("host");
  try {
    return new URL(request.headers.get("origin")).host === host;
  } catch {
    return false;
  }
}
