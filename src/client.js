// HTTP client for the Just Eat UK APIs used by just-eat.co.uk, with token refresh.
import fs from "node:fs";
import path from "node:path";
import { log } from "./debug.js";
import { fileURLToPath } from "node:url";

export const TENANT = "uk";
export const API = "https://uk.api.just-eat.io";
export const REST = "https://rest.api.eu-west-1.production.jet-external.com";
export const MENU_CDN = "https://menu-globalmenucdn.je-apis.com";
export const SITE = "https://www.just-eat.co.uk";
const TOKEN_URL = "https://auth.just-eat.co.uk/connect/token";
const CLIENT_ID = "consumer_web_je";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const TOKEN_FILE = process.env.JUST_EAT_TOKEN_FILE || path.join(ROOT, ".tokens.json");

const HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
  Accept: "application/json",
  "Accept-Language": "en-GB",
};

export class JustEatError extends Error {
  constructor(message, status, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

// ---------- tokens ----------
function readTokens() {
  try {
    return JSON.parse(fs.readFileSync(TOKEN_FILE, "utf8"));
  } catch {
    return {};
  }
}

export function saveTokens(t) {
  fs.writeFileSync(TOKEN_FILE, JSON.stringify(t, null, 2), { mode: 0o600 });
}

let tokens = null;
function loadTokens() {
  if (tokens) return tokens;
  tokens = readTokens();
  // Env vars seed the store the first time (or override if the file is empty).
  if (!tokens.refresh_token && process.env.JUST_EAT_REFRESH_TOKEN)
    tokens.refresh_token = process.env.JUST_EAT_REFRESH_TOKEN.trim();
  if (!tokens.access_token && process.env.JUST_EAT_ACCESS_TOKEN)
    tokens.access_token = process.env.JUST_EAT_ACCESS_TOKEN.trim();
  return tokens;
}

function jwtExp(token) {
  try {
    return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).exp * 1000;
  } catch {
    return 0;
  }
}

export function hasAuth() {
  const t = loadTokens();
  return Boolean(t.refresh_token || t.access_token);
}

let expiredHandler = null;
/** Called once Just Eat rejects the saved login, so a sign-in window can be offered. */
export function onSessionExpired(fn) {
  expiredHandler = fn;
}

export async function refreshAccessToken(candidate) {
  // With a candidate, the stored login is only replaced if the candidate works.
  const t = candidate ? { refresh_token: candidate } : loadTokens();
  if (!t.refresh_token) throw new JustEatError("Not logged in to Just Eat. Use the login tool or `npm run login`.", 401);
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { ...HEADERS, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: CLIENT_ID }),
  });
  const body = await res.json().catch(() => ({}));
  log("auth", `token refresh -> ${res.status}${candidate ? " (new login)" : ""}`);
  // Just Eat rejected the saved login (not a network blip): the session has expired.
  if (!candidate && (res.status === 400 || res.status === 401)) expiredHandler?.();
  if (!res.ok || !body.access_token)
    throw new JustEatError(
      `Token refresh failed (${res.status} ${body.error || ""}). Your Just Eat login has expired. A Just Eat sign-in window has opened: log in there, then try again (or call the login tool).`,
      res.status,
      body,
    );
  tokens = {
    ...t,
    access_token: body.access_token,
    refresh_token: body.refresh_token || t.refresh_token, // rotated tokens must be kept
    expires_at: Date.now() + (body.expires_in || 3600) * 1000,
  };
  saveTokens(tokens);
  return tokens.access_token;
}

async function accessToken() {
  const t = loadTokens();
  const exp = t.expires_at || (t.access_token ? jwtExp(t.access_token) : 0);
  if (t.access_token && exp - Date.now() > 60_000) return t.access_token;
  if (t.refresh_token) return refreshAccessToken();
  if (t.access_token) return t.access_token; // let the API decide
  throw new JustEatError(
    "This tool needs your Just Eat login. Run `npm run login` in the just-eat-mcp folder (see README).",
    401,
  );
}

/** The website's stored login (minus tokens), kept so the check browser can be signed in again. */
export function saveBrowserUser(user) {
  const { access_token, refresh_token, expires_at, ...rest } = user || {};
  tokens = { ...loadTokens(), browserUser: rest };
  saveTokens(tokens);
}
export const browserUser = () => loadTokens().browserUser || null;

/** Adopts tokens the check browser refreshed (refresh tokens rotate, so the newest one must be kept). */
export function adoptTokens({ access_token, refresh_token, expires_at }) {
  if (!refresh_token) return;
  log("auth", `adopted login from browser (changed=${refresh_token !== loadTokens().refresh_token})`);
  tokens = { ...loadTokens(), access_token, refresh_token, expires_at: expires_at ? expires_at * 1000 : 0 };
  saveTokens(tokens);
}

/** Valid tokens right now (refreshing if needed), for handing the login to the check browser. */
export async function currentTokens() {
  await accessToken();
  const t = loadTokens();
  return { access_token: t.access_token, refresh_token: t.refresh_token, expires_at: t.expires_at || jwtExp(t.access_token) };
}

// ---------- requests ----------
const cache = new Map();

export async function request(url, { auth = false, method = "GET", body, query, cacheMs = 0, headers = {} } = {}) {
  const u = new URL(url);
  if (query) for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== "") u.searchParams.set(k, String(v));
  const key = auth ? null : `${method} ${u}`;
  if (cacheMs && key) {
    const hit = cache.get(key);
    if (hit && hit.until > Date.now()) return hit.data;
  }

  const doFetch = async () => {
    const h = { ...HEADERS, ...headers };
    if (auth) {
      h.Authorization = `Bearer ${await accessToken()}`;
      h["Accept-Tenant"] = TENANT; // basket/checkout APIs reject requests without it
    }
    if (body !== undefined) h["Content-Type"] = "application/json";
    return fetch(u, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  };

  let res = await doFetch();
  if (auth && res.status === 401 && loadTokens().refresh_token) {
    await refreshAccessToken();
    res = await doFetch();
  }
  // Rate limited: wait as long as Just Eat asks (short waits only) and retry a few times.
  for (let i = 0; res.status === 429 && i < 3; i++) {
    const wait = Math.min(10, Number(res.headers.get("retry-after")) || 2 * (i + 1));
    await new Promise((r) => setTimeout(r, wait * 1000));
    res = await doFetch();
  }
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) log("http", `${method} ${u.pathname} -> ${res.status}`, typeof text === "string" ? text.slice(0, 200) : undefined);
  if (!res.ok) {
    const detail =
      typeof data === "object" && data
        ? data.message || data.error || data.fault?.errors?.[0]?.description || data.Errors?.[0]?.Description || ""
        : String(data).slice(0, 120);
    const err = new JustEatError(`Just Eat API ${res.status} for ${u.pathname}${detail ? `: ${detail}` : ""}`, res.status, data);
    err.retryAfter = res.headers.get("retry-after");
    throw err;
  }
  if (cacheMs && key) cache.set(key, { data, until: Date.now() + cacheMs });
  return data;
}
