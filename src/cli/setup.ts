import * as readline from "node:readline/promises";
import { normalizeBaseUrl } from "../config.js";
import { loginWithBrowser, LoginError } from "../auth/login.js";
import { NoBrowserError, ProfileInUseError } from "../auth/browser.js";
import { readStoredConfig, writeStoredConfig } from "../auth/session-store.js";
import { SETUP_COMMAND } from "../auth/paths.js";
import { addToClient, detectClients, serverEntry, type ClientTarget } from "./clients.js";

export interface SetupFlags {
  school?: string;
  yes?: boolean;
  skipLogin?: boolean;
  apps?: string[];
}

export interface SetupIo {
  out: (line: string) => void;
  err: (line: string) => void;
  /** Ask a question. Missing when there is no terminal to ask in. */
  ask?: (question: string) => Promise<string>;
}

type Env = Record<string, string | undefined>;

export function parseSetupFlags(argv: string[]): SetupFlags {
  const flags: SetupFlags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--yes" || arg === "-y") flags.yes = true;
    else if (arg === "--skip-login") flags.skipLogin = true;
    else if (arg === "--school" || arg === "--url") flags.school = argv[++i];
    else if (arg.startsWith("--school=")) flags.school = arg.slice("--school=".length);
    else if (arg === "--apps") flags.apps = (argv[++i] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    else if (arg.startsWith("--apps=")) flags.apps = arg.slice("--apps=".length).split(",").map((s) => s.trim()).filter(Boolean);
  }
  return flags;
}

/** Turn what a student typed (a host, or any Canvas link) into the Canvas site origin. */
export function normalizeSchool(input: string): string | null {
  const trimmed = input.trim().replace(/^["']|["']$/g, "");
  if (!trimmed) return null;
  try {
    const url = new URL(normalizeBaseUrl(trimmed));
    if (url.username || url.password || !url.hostname.includes(".")) return null;
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return url.origin;
  } catch {
    return null;
  }
}

function defaultAsk(): ((q: string) => Promise<string>) | undefined {
  if (!process.stdin.isTTY) return undefined;
  return async (q: string) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      return await rl.question(q + " ");
    } finally {
      rl.close();
    }
  };
}

async function confirm(io: SetupIo, question: string, yes: boolean): Promise<boolean> {
  if (yes || !io.ask) return true;
  const answer = (await io.ask(question + " [Y/n]")).trim().toLowerCase();
  return answer === "" || answer === "y" || answer === "yes";
}

export function manualConfigText(): string {
  return JSON.stringify({ mcpServers: { canvas: serverEntry() } }, null, 2);
}

export interface SetupDeps {
  login?: typeof loginWithBrowser;
}

export async function runSetup(flags: SetupFlags, env: Env, io: SetupIo, deps: SetupDeps = {}): Promise<number> {
  const ask = io.ask ?? defaultAsk();
  const ui: SetupIo = { ...io, ask: flags.yes ? undefined : ask };
  const login = deps.login ?? loginWithBrowser;
  const out = ui.out;

  out("");
  out("Canvas for your AI apps - setup takes about a minute");

  // 1. School
  out("");
  out("Step 1 of 3: Your school");
  const saved = readStoredConfig(env).baseUrl;
  let baseUrl: string | null = null;
  let input = flags.school ?? "";
  if (!input && saved && (await confirm(ui, "Use " + saved + "?", Boolean(flags.yes)))) input = saved;
  while (!baseUrl) {
    if (!input) {
      if (!ui.ask) {
        ui.err("No Canvas address given. Run again with --school <your Canvas address>, for example --school school.instructure.com");
        return 1;
      }
      out("Open Canvas in your browser and copy the address from the address bar.");
      out("Examples: school.instructure.com, canvas.yourschool.edu, or any link to a course page.");
      input = await ui.ask("Canvas address:");
    }
    baseUrl = normalizeSchool(input);
    if (!baseUrl) {
      ui.err('"' + input + '" does not look like a Canvas address. Try something like school.instructure.com.');
      if (!ui.ask) return 1;
      input = "";
    }
  }
  writeStoredConfig({ baseUrl }, env);
  out("Canvas found at " + baseUrl);

  // 2. Sign in
  out("");
  out("Step 2 of 3: Sign in");
  if (flags.skipLogin) {
    out("Skipped sign-in. Run " + SETUP_COMMAND + " again later to sign in with your browser.");
  } else if (env.CANVAS_API_TOKEN) {
    out("CANVAS_API_TOKEN is set, so the server will use that token. Sign in with the browser only if you want to drop the token.");
  } else {
    out("A browser window will open on your school's Canvas sign-in page.");
    out("Sign in the way you normally do (school account, Microsoft, Duo, Okta, text code...).");
    out("The window closes by itself once you're in. Your password is never seen or saved by this tool.");
    if (ui.ask) await ui.ask("Press Enter to open the browser...");
    for (;;) {
      try {
        const { displayName } = await login({ baseUrl, env, onStatus: (m) => out(m) });
        out(displayName ? "Signed in as " + displayName : "Signed in");
        break;
      } catch (error) {
        if (error instanceof NoBrowserError) {
          ui.err(error.message);
          ui.err("Or set CANVAS_API_TOKEN if your school lets students create access tokens.");
          return 1;
        }
        const message =
          error instanceof LoginError || error instanceof ProfileInUseError
            ? error.message
            : "Sign-in failed: " + (error instanceof Error ? error.message : String(error));
        ui.err(message);
        if (!ui.ask || !(await confirm(ui, "Try signing in again?", false))) {
          ui.err("You can finish later with: " + SETUP_COMMAND);
          return 1;
        }
      }
    }
  }

  // 3. AI apps
  out("");
  out("Step 3 of 3: Connect your AI apps");
  const found = detectClients().filter((c) => !flags.apps || flags.apps.includes(c.id));
  if (!found.length) {
    out("No supported AI apps found (Claude Desktop, Claude Code, Cursor, Windsurf, VS Code).");
    out("Add this to any MCP app's settings:");
    out(manualConfigText());
    return 0;
  }
  out("Found: " + found.map((c) => c.name).join(", "));
  const chosen: ClientTarget[] = [];
  const all = found.length > 1 ? await confirm(ui, "Connect all of them?", Boolean(flags.yes)) : true;
  for (const client of found) {
    if (all || (await confirm(ui, "Connect " + client.name + "?", Boolean(flags.yes)))) chosen.push(client);
  }
  const connected: string[] = [];
  for (const client of chosen) {
    try {
      addToClient(client);
      connected.push(client.name);
      out(client.name + " connected");
    } catch (error) {
      ui.err(client.name + ": " + (error instanceof Error ? error.message : String(error)));
    }
  }

  out("");
  out("All set!");
  if (connected.length) {
    out("Connected: " + connected.join(", ") + ". Restart them (or reload the window) to load Canvas.");
  }
  out('Try asking: "What is due this week?"');
  out("Check everything any time with: npx canvas-lms-student-mcp doctor");
  out("Full student suite and optional Pro alerts: https://brightspacemcp.com");
  out("");
  return 0;
}
