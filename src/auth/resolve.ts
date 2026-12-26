import { createClient, type HttpClient } from "../core/http.js";
import { normalizeBaseUrl } from "../config.js";
import { cookieHeaderFor, csrfTokenFrom, loadSession, readStoredConfig, type BrowserSession } from "./session-store.js";
import { SETUP_COMMAND } from "./paths.js";

type Env = Record<string, string | undefined>;

export type ResolvedAuth =
  | { ok: true; mode: "token" | "session"; baseUrl: string; client: HttpClient; session?: BrowserSession }
  | { ok: false; message: string; baseUrl?: string };

function sameSite(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/**
 * Decide how to talk to Canvas.
 * CANVAS_API_TOKEN wins when it is set. Otherwise the browser session saved by setup is used.
 */
export function resolveAuth(env: Env, fetchImpl?: typeof fetch): ResolvedAuth {
  const stored = readStoredConfig(env);
  const session = loadSession(env);
  const rawBase = env.CANVAS_BASE_URL || stored.baseUrl || session?.baseUrl;
  const token = env.CANVAS_API_TOKEN?.trim();

  if (!rawBase) {
    return {
      ok: false,
      message: `No Canvas school saved yet. Run "${SETUP_COMMAND}" to pick your school and sign in with your browser, or set CANVAS_BASE_URL.`,
    };
  }
  const baseUrl = normalizeBaseUrl(rawBase);

  if (token) {
    return { ok: true, mode: "token", baseUrl, client: createClient({ baseUrl, headers: { Authorization: `Bearer ${token}` }, fetchImpl }) };
  }

  if (session && sameSite(session.baseUrl, baseUrl) && session.cookies.length) {
    const csrf = csrfTokenFrom(session.cookies, baseUrl);
    const client = createClient({
      baseUrl,
      authMode: "session",
      fetchImpl,
      headersFor: (url) => {
        const cookie = cookieHeaderFor(session.cookies, url);
        if (!cookie) return {};
        const headers: Record<string, string> = { Cookie: cookie };
        // Only send the CSRF token back to the Canvas site itself.
        if (csrf && sameSite(new URL(url).origin, baseUrl)) headers["X-CSRF-Token"] = csrf;
        return headers;
      },
    });
    return { ok: true, mode: "session", baseUrl, client, session };
  }

  if (session && !sameSite(session.baseUrl, baseUrl)) {
    return {
      ok: false,
      baseUrl,
      message: `The saved browser sign-in is for ${session.baseUrl}, not ${baseUrl}. Run "${SETUP_COMMAND}" to sign in to ${baseUrl}.`,
    };
  }

  return {
    ok: false,
    baseUrl,
    message: `Not signed in to Canvas. Run "${SETUP_COMMAND}" to sign in with your browser (no access token needed), or set CANVAS_API_TOKEN.`,
  };
}
