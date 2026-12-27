import type { BrowserContext } from "playwright-core";
import { launchBrowser } from "./browser.js";
import { stripCanvasJsonPrefix } from "../core/http.js";
import { canvasCookies, saveSession, type BrowserSession, type StoredCookie, type StoredOrigin } from "./session-store.js";

export type LoginFailure = "cancelled" | "timeout" | "failed";

export class LoginError extends Error {
  constructor(
    readonly kind: LoginFailure,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "LoginError";
  }
}

export interface LoginOptions {
  baseUrl: string;
  timeoutMs?: number;
  onStatus?: (message: string) => void;
  env?: Record<string, string | undefined>;
  /** Test hook: supply a browser context instead of launching one. */
  launch?: () => Promise<BrowserContext>;
}

export interface LoginResult {
  displayName: string | null;
  session: BrowserSession;
}

const POLL_MS = 1000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Open the school's Canvas sign-in page in a real browser window, let the student sign in
 * however their school requires (Microsoft, Duo, Okta, Shibboleth, Google, ...), wait until
 * Canvas reports a signed-in user, then save the browser session locally.
 */
export async function loginWithBrowser(options: LoginOptions): Promise<LoginResult> {
  const origin = new URL(options.baseUrl).origin;
  const timeoutMs = options.timeoutMs ?? 10 * 60_000;
  const status = options.onStatus ?? (() => {});

  const context = options.launch ? await options.launch() : await launchBrowser(options.env);
  let closedByUser = false;
  context.on("close", () => {
    closedByUser = true;
  });

  try {
    const page = context.pages()[0] ?? (await context.newPage());
    await page.bringToFront().catch(() => {});
    status("A browser window opened. Sign in to Canvas there, the way you normally do.");
    await page.goto(origin + "/login", { waitUntil: "domcontentloaded", timeout: 60_000 }).catch(() => {
      // Single sign-on redirects can outlive the navigation timeout; keep watching.
    });

    const displayName = await waitForSignIn(context, origin, Date.now() + timeoutMs, () => closedByUser);
    status(displayName ? "Signed in as " + displayName + "." : "Signed in.");

    const state = await context.storageState();
    const session: BrowserSession = {
      version: 1,
      baseUrl: origin,
      savedAt: new Date().toISOString(),
      displayName,
      cookies: state.cookies as StoredCookie[],
      origins: (state.origins ?? []) as StoredOrigin[],
    };
    if (!canvasCookies(session.cookies, origin).length) {
      throw new LoginError("failed", "Signed in, but Canvas did not set a session cookie. Try signing in again.");
    }
    saveSession(session, options.env);
    return { displayName, session };
  } catch (error) {
    if (error instanceof LoginError) throw error;
    if (closedByUser) throw new LoginError("cancelled", "The sign-in window was closed before signing in finished.");
    throw new LoginError("failed", "Sign-in failed: " + (error instanceof Error ? error.message : String(error)), { cause: error });
  } finally {
    if (!closedByUser) await context.close().catch(() => {});
  }
}

async function waitForSignIn(
  context: BrowserContext,
  origin: string,
  deadline: number,
  isClosed: () => boolean,
): Promise<string | null> {
  while (Date.now() < deadline) {
    if (isClosed() || context.pages().every((p) => p.isClosed())) {
      throw new LoginError("cancelled", "The sign-in window was closed before signing in finished.");
    }
    // Only ask Canvas who we are once at least one open tab is back on the Canvas site,
    // so a half-finished SSO page is never mistaken for a finished sign-in, while a lingering
    // SSO popup tab does not block detection.
    const onCanvas = context.pages().some((p) => {
      if (p.isClosed()) return false;
      const url = p.url();
      return url.startsWith(origin + "/") || url === origin;
    });
    if (onCanvas) {
      const user = await whoami(context, origin);
      if (user) return user.name;
    }
    await sleep(POLL_MS);
  }
  throw new LoginError("timeout", "Sign-in was not completed in time. Run setup again when you are ready.");
}

async function whoami(context: BrowserContext, origin: string): Promise<{ name: string | null } | null> {
  try {
    const response = await context.request.get(origin + "/api/v1/users/self", {
      timeout: 10_000,
      failOnStatusCode: false,
      headers: { Accept: "application/json" },
    });
    if (!response.ok()) return null;
    if (!(response.headers()["content-type"] ?? "").includes("json")) return null;
    const rawText = typeof response.text === "function" ? await response.text() : JSON.stringify(await response.json());
    const body = JSON.parse(stripCanvasJsonPrefix(rawText)) as { id?: unknown; name?: unknown };
    if (body?.id === undefined || body?.id === null) return null;
    return { name: typeof body.name === "string" && body.name.trim() ? body.name.trim() : null };
  } catch {
    return null;
  }
}
