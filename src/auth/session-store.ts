import * as fs from "node:fs";
import * as path from "node:path";
import { configPath, sessionPath } from "./paths.js";

export interface StoredCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  /** Unix seconds, or -1 for a session cookie. */
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite: "Strict" | "Lax" | "None";
}

export interface StoredOrigin {
  origin: string;
  localStorage: { name: string; value: string }[];
}

/** What the browser held after sign-in. Never contains a password. */
export interface BrowserSession {
  version: 1;
  baseUrl: string;
  savedAt: string;
  displayName: string | null;
  cookies: StoredCookie[];
  origins: StoredOrigin[];
}

export interface StoredConfig {
  baseUrl?: string;
}

type Env = Record<string, string | undefined>;

/** Write a private file (owner read/write only) by replacing it in one step. */
export function writePrivateFile(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(path.dirname(file), 0o700);
  } catch {
    // Windows does not use POSIX modes.
  }
  const temp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(temp, text, { mode: 0o600 });
  fs.renameSync(temp, file);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Windows does not use POSIX modes.
  }
}

export function readStoredConfig(env?: Env): StoredConfig {
  try {
    const data = JSON.parse(fs.readFileSync(configPath(env), "utf8"));
    return data && typeof data === "object" ? (data as StoredConfig) : {};
  } catch {
    return {};
  }
}

export function writeStoredConfig(update: StoredConfig, env?: Env): StoredConfig {
  const next = { ...readStoredConfig(env), ...update };
  writePrivateFile(configPath(env), JSON.stringify(next, null, 2) + "\n");
  return next;
}

export function loadSession(env?: Env): BrowserSession | null {
  try {
    const data = JSON.parse(fs.readFileSync(sessionPath(env), "utf8")) as BrowserSession;
    if (!data || typeof data.baseUrl !== "string" || !Array.isArray(data.cookies)) return null;
    return { ...data, origins: Array.isArray(data.origins) ? data.origins : [] };
  } catch {
    return null;
  }
}

export function saveSession(session: BrowserSession, env?: Env): void {
  writePrivateFile(sessionPath(env), JSON.stringify(session, null, 2) + "\n");
}

export function clearSession(env?: Env): void {
  fs.rmSync(sessionPath(env), { force: true });
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/** True when a cookie's domain covers the given host. */
export function domainMatches(cookieDomain: string, host: string): boolean {
  const d = cookieDomain.replace(/^\./, "").toLowerCase();
  if (!d) return false;
  if (cookieDomain.startsWith(".")) return host === d || host.endsWith("." + d);
  return host === d;
}

/** Cookies that belong to the Canvas site itself (not to a separate sign-in provider). */
export function canvasCookies(cookies: StoredCookie[], baseUrl: string): StoredCookie[] {
  const host = hostOf(baseUrl);
  return cookies.filter((c) => domainMatches(c.domain, host));
}

/** Build the Cookie header to send to one URL, honouring domain, path, Secure and expiry. */
export function cookieHeaderFor(cookies: StoredCookie[], url: string, nowMs = Date.now()): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return "";
  }
  const host = u.hostname.toLowerCase();
  const now = nowMs / 1000;
  return cookies
    .filter((c) => {
      if (!domainMatches(c.domain, host)) return false;
      if (c.expires > 0 && c.expires < now) return false;
      if (c.secure && u.protocol !== "https:" && host !== "127.0.0.1" && host !== "localhost") return false;
      const p = c.path || "/";
      if (p === "/") return true;
      return u.pathname === p || u.pathname.startsWith(p.endsWith("/") ? p : p + "/");
    })
    .map((c) => `${c.name}=${c.value}`)
    .join("; ");
}

/** Canvas puts its CSRF token in the _csrf_token cookie, URL encoded. */
export function csrfTokenFrom(cookies: StoredCookie[], baseUrl: string): string | undefined {
  const cookie = canvasCookies(cookies, baseUrl).find((c) => c.name === "_csrf_token");
  if (!cookie) return undefined;
  try {
    return decodeURIComponent(cookie.value);
  } catch {
    return cookie.value;
  }
}

/** True when the saved session has a Canvas session cookie that has not expired. */
export function hasLiveCanvasSession(session: BrowserSession, nowMs = Date.now()): boolean {
  const own = canvasCookies(session.cookies, session.baseUrl);
  const now = nowMs / 1000;
  return own.some(
    (c) => (c.name === "_canvas_session" || c.name === "canvas_session" || c.name === "log_session_id") && !(c.expires > 0 && c.expires < now),
  );
}
