/*
 * Local preview with booking, using a pretend Square (no real bookings are ever made):
 *   node tests/preview.mjs
 * then open http://localhost:3000/services?booking=test
 *
 * To see how problems look, type one of these as the note when booking:
 *   "taken", "refused", "unclear" (works on the second try), "pending" or "firewall"
 *   (blocked by Vercel's firewall).
 */
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { installFakeSquare } from "./fake-square.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const TYPES = {
  ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".json": "application/json",
  ".webp": "image/webp", ".png": "image/png", ".jpg": "image/jpeg", ".ico": "image/x-icon"
};

process.env.SQUARE_APPLICATION_ID = "sq0idp-fake";
process.env.SQUARE_APPLICATION_SECRET = "sq0csp-fake";
process.env.SQUARE_REFRESH_TOKEN = "fake-refresh-token";

const square = installFakeSquare();
const tries = new Map();
square.intercept = ({ path, body }) => {
  if (path !== "POST /v2/bookings") return undefined;
  const note = (body.booking.customer_note || "").toLowerCase();
  square.policy = note === "pending" ? "REQUIRES_ACCEPTANCE" : "ACCEPT_ALL";
  if (note === "taken") square.bookings.push({ start_at: body.booking.start_at, status: "ACCEPTED", customer_id: "someone-else" });
  if (note === "refused") return { status: 403, errors: [{ code: "FORBIDDEN" }] };
  if (note === "unclear") {
    // The server tries twice. Fail both, then let the visitor's "Try again" work.
    const count = (tries.get(body.idempotency_key) || 0) + 1;
    tries.set(body.idempotency_key, count);
    if (count <= 2) return "timeout";
  }
  return undefined;
};

// The same security headers as the live site.
const { headers: [{ headers: siteHeaders }] } = JSON.parse(await readFile(join(ROOT, "vercel.json"), "utf8"));
const pageHeaders = Object.fromEntries(siteHeaders.map(({ key, value }) => [key, value]));

const routes = {
  "/api/booking/availability": await import("../api/booking/availability.mjs"),
  "/api/booking/book": await import("../api/booking/book.mjs")
};

createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const handler = routes[url.pathname]?.[req.method];
    if (handler) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      await new Promise((resolve) => setTimeout(resolve, 600)); // about as slow as Square
      if (/"note":"firewall"/.test(Buffer.concat(chunks))) {
        res.writeHead(429, { "Content-Type": "text/plain" });
        res.end("Too Many Requests");
        return;
      }
      const answer = await handler(new Request(url, {
        method: req.method, headers: req.headers, body: chunks.length ? Buffer.concat(chunks) : undefined
      }));
      res.writeHead(answer.status, Object.fromEntries(answer.headers));
      res.end(Buffer.from(await answer.arrayBuffer()));
      return;
    }
    let path = decodeURIComponent(url.pathname);
    if (path === "/") path = "/index.html";
    else if (!extname(path)) path += ".html";
    const file = normalize(join(ROOT, path));
    if (!file.startsWith(ROOT.endsWith(sep) ? ROOT : ROOT + sep)) throw new Error("outside the site folder");
    let data = await readFile(file);
    // Keep test visits out of the real Clarity data. Events still collect in window.clarity.q.
    if (extname(file) === ".html") data = data.toString().replace("https://www.clarity.ms/tag/", "/clarity-is-off/");
    res.writeHead(200, { ...pageHeaders, "Content-Type": TYPES[extname(file)] || "application/octet-stream", "Cache-Control": "no-store" });
    res.end(data);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found");
  }
}).listen(PORT, "127.0.0.1", () => {
  console.log(`Preview: http://localhost:${PORT}/services?booking=test (pretend Square, no real bookings)`);
});
