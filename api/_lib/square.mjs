/*
 * Square API client.
 *
 * Why OAuth and not a personal access token: on the free Appointments plan, Square only
 * lets apps make "buyer-level" bookings, and it decides the level by the token's scopes.
 * A personal access token has every scope (so it counts as seller-level and gets a 403).
 * Never add APPOINTMENTS_ALL_WRITE here: that turns bookings into seller-level ones,
 * which need Appointments Plus or Premium.
 *
 * Environment variables (Vercel, Production):
 *   SQUARE_APPLICATION_ID, SQUARE_APPLICATION_SECRET   from the Square Developer Console
 *   SQUARE_REFRESH_TOKEN                               shown once by /api/square/connect
 *
 * The refresh token doesn't expire. It is exchanged for 24-hour access tokens, which are
 * kept in memory only.
 */
export const SQUARE_URL = "https://connect.squareup.com";
const SQUARE_VERSION = "2026-11-18";
const TIMEOUT_MS = 8000;
const RENEW_EARLY_MS = 60 * 60 * 1000;

export const SCOPES = [
  "APPOINTMENTS_READ",
  "APPOINTMENTS_WRITE",
  "APPOINTMENTS_BUSINESS_SETTINGS_READ",
  "CUSTOMERS_READ",
  "CUSTOMERS_WRITE"
];

/** The Square settings, without any spaces or line breaks picked up when they were pasted. */
export function settings() {
  const read = (name) => (process.env[name] || "").trim();
  return {
    appId: read("SQUARE_APPLICATION_ID"),
    appSecret: read("SQUARE_APPLICATION_SECRET"),
    refreshToken: read("SQUARE_REFRESH_TOKEN")
  };
}

export function isConnected() {
  const { appId, appSecret, refreshToken } = settings();
  return Boolean(appId && appSecret && refreshToken);
}

export class SquareError extends Error {
  /** status 0 means we got no answer (network error or timeout). */
  constructor(status, errors, path) {
    const list = Array.isArray(errors) ? errors : [];
    // Customer errors can repeat what the person typed, so leave their text out of the logs.
    const text = list
      .map((e) => [e.category, e.code, e.field, path.startsWith("/v2/customers") ? "" : e.detail].filter(Boolean).join(" "))
      .join("; ");
    super(`Square ${path.split("?")[0]} ${status || "no answer"}${text ? ": " + text : ""}`);
    this.status = status;
    this.codes = list.map((e) => e.code);
  }
  /** True when we can't tell whether Square did what we asked. */
  get unclear() {
    return this.status === 0 || this.status >= 500;
  }
}

async function send(method, path, body, accessToken) {
  const headers = { Accept: "application/json", "Square-Version": SQUARE_VERSION };
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
  if (body) headers["Content-Type"] = "application/json";
  let res, data;
  try {
    res = await fetch(SQUARE_URL + path, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    data = await res.json().catch(() => ({}));
  } catch {
    throw new SquareError(0, [], path);
  }
  if (!res.ok) throw new SquareError(res.status, path === "/oauth2/token" ? tokenErrors(data, body) : data.errors, path);
  return data;
}

/**
 * /oauth2/token can answer with { type, message } instead of a list of errors. This also
 * hides the login values we sent, in case the answer repeats them.
 */
function tokenErrors(data, sent) {
  const list = Array.isArray(data?.errors) ? data.errors : [{ code: data?.type, detail: data?.message }];
  const secrets = [sent.client_secret, sent.code, sent.refresh_token].filter(Boolean);
  const hide = (text) => secrets.reduce((t, secret) => t.replaceAll(secret, "[hidden]"), String(text || ""));
  return list.map((e) => ({ category: hide(e.category), code: hide(e.code), field: hide(e.field), detail: hide(e.detail) }));
}

/** POST /oauth2/token with the app's credentials. */
export function obtainToken(body) {
  const { appId, appSecret } = settings();
  return send("POST", "/oauth2/token", { client_id: appId, client_secret: appSecret, ...body });
}

/** A 24-hour access token limited to SCOPES. */
export function newAccessToken(refreshToken) {
  return obtainToken({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    scopes: SCOPES,
    short_lived: true
  });
}

let saved = null;
let renewing = null;

function accessToken() {
  if (saved && saved.expiresAt - Date.now() > RENEW_EARLY_MS) return Promise.resolve(saved.token);
  renewing ??= newAccessToken(settings().refreshToken)
    .then((data) => {
      saved = { token: data.access_token, expiresAt: Date.parse(data.expires_at) || 0 };
      return saved.token;
    })
    .finally(() => { renewing = null; });
  return renewing;
}

/** Calls Square. Pass `token` to use a specific access token instead of the shop's saved one. */
export async function square(method, path, body, token) {
  if (token) return send(method, path, body, token);
  const current = await accessToken();
  try {
    return await send(method, path, body, current);
  } catch (err) {
    if (err.status !== 401) throw err;
    // The saved token was revoked: get a new one and try once more.
    if (saved?.token === current) saved = null;
    return send(method, path, body, await accessToken());
  }
}
