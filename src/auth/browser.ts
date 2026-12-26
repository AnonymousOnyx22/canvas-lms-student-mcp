import * as fs from "node:fs";
import type { BrowserContext } from "playwright-core";
import { browserProfileDir } from "./paths.js";

export class NoBrowserError extends Error {
  constructor(detail: string) {
    super(
      "No supported browser was found. Install Google Chrome or Microsoft Edge, " +
        "or run `npx playwright install chromium`, then run setup again." +
        (detail ? ` (${detail})` : ""),
    );
    this.name = "NoBrowserError";
  }
}

export class ProfileInUseError extends Error {
  constructor() {
    super("The sign-in browser is already open. Finish signing in there, or close it and try again.");
    this.name = "ProfileInUseError";
  }
}

interface Candidate {
  label: string;
  channel?: string;
  executablePath?: string;
}

function candidates(env: Record<string, string | undefined>): Candidate[] {
  const custom = env.CANVAS_BROWSER_PATH;
  if (custom) return [{ label: custom, executablePath: custom }];
  return [
    { label: "Google Chrome", channel: "chrome" },
    { label: "Microsoft Edge", channel: "msedge" },
    { label: "Chromium (Playwright)" },
  ];
}

function isProfileInUse(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /ProcessSingleton|profile (?:appears to be )?in use|user data directory is already in use|SingletonLock/i.test(message);
}

function isMissingExecutable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    /Executable doesn't exist|is not found at|not installed|Chromium distribution .* is not found|Failed to launch|no display|Missing X server|cannot open display/i.test(
      message,
    ) && !isProfileInUse(error)
  );
}

/**
 * Open a real, visible browser window with its own profile kept in the data folder,
 * so the student's normal browser and its saved passwords are never touched.
 */
export async function launchBrowser(env: Record<string, string | undefined> = process.env): Promise<BrowserContext> {
  const { chromium } = await import("playwright-core");
  const profile = browserProfileDir(env);
  fs.mkdirSync(profile, { recursive: true, mode: 0o700 });

  const failures: string[] = [];
  for (const candidate of candidates(env)) {
    try {
      return await chromium.launchPersistentContext(profile, {
        headless: false,
        channel: candidate.channel,
        executablePath: candidate.executablePath,
        viewport: null,
        ignoreDefaultArgs: ["--enable-automation"],
        args: ["--disable-blink-features=AutomationControlled", "--no-first-run", "--no-default-browser-check"],
        timeout: 60_000,
      });
    } catch (error) {
      if (isProfileInUse(error)) throw new ProfileInUseError();
      if (!isMissingExecutable(error)) throw error;
      failures.push(candidate.label);
    }
  }
  throw new NoBrowserError(`tried ${failures.join(", ")}`);
}
