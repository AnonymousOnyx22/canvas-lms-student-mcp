import { resolveAuth } from "../auth/resolve.js";
import { dataDir, sessionPath, SETUP_COMMAND } from "../auth/paths.js";
import { hasLiveCanvasSession } from "../auth/session-store.js";
import { detectClients, isConfiguredIn } from "./clients.js";
import * as fs from "node:fs";

type Env = Record<string, string | undefined>;

export interface DoctorIo {
  out: (line: string) => void;
  err: (line: string) => void;
}

function modeOf(file: string): string | null {
  try {
    return (fs.statSync(file).mode & 0o777).toString(8);
  } catch {
    return null;
  }
}

/** Check Node, the saved school, sign-in, Canvas connectivity and AI app config. */
export async function runDoctor(env: Env, io: DoctorIo, fetchImpl?: typeof fetch): Promise<number> {
  let problems = 0;
  let warnings = 0;
  const ok = (m: string) => io.out("OK    " + m);
  const warn = (m: string, fix?: string) => {
    warnings++;
    io.out("WARN  " + m);
    if (fix) io.out("      " + fix);
  };
  const fail = (m: string, fix?: string) => {
    problems++;
    io.err("FAIL  " + m);
    if (fix) io.err("      " + fix);
  };

  io.out("canvas-lms-student-mcp doctor");
  const major = parseInt(process.versions.node.split(".")[0] ?? "0", 10);
  if (major >= 20) ok("Node.js " + process.versions.node);
  else fail("Node.js " + process.versions.node + " is too old (need 20 or newer)", "Install the current LTS from https://nodejs.org.");

  const auth = resolveAuth(env, fetchImpl);
  if (!auth.ok) {
    fail(auth.message, 'Run "' + SETUP_COMMAND + '".');
  } else {
    ok("School: " + auth.baseUrl);
    if (auth.mode === "token") {
      ok("Sign-in: using the access token in CANVAS_API_TOKEN");
    } else {
      ok("Sign-in: using the browser session saved by setup" + (auth.session?.displayName ? " (" + auth.session.displayName + ")" : ""));
      if (auth.session && !hasLiveCanvasSession(auth.session)) {
        warn("The saved browser session has no live Canvas session cookie", 'Run "' + SETUP_COMMAND + '" to sign in again.');
      }
      const mode = modeOf(sessionPath(env));
      if (mode && mode !== "600" && process.platform !== "win32") {
        warn("The saved session file is readable by other users (mode " + mode + ")", "Run: chmod 600 " + sessionPath(env));
      } else if (mode) {
        ok("Saved session file is private to your user");
      }
    }

    try {
      const me = await auth.client.get<{ name?: string }>("/api/v1/users/self");
      io.out("Connected to " + auth.baseUrl + " as " + (me.name ?? "your account") + ".");
    } catch (e) {
      fail("Could not connect. " + (e as Error).message);
    }
  }

  const clients = detectClients();
  if (!clients.length) {
    warn("No supported AI apps found on this computer", 'Run "' + SETUP_COMMAND + '" again once one is installed.');
  } else {
    for (const client of clients) {
      if (isConfiguredIn(client)) ok(client.name + " is connected");
      else warn(client.name + " isn't connected", 'Run "' + SETUP_COMMAND + '".');
    }
  }

  io.out("");
  if (problems) io.err(problems + " problem" + (problems === 1 ? "" : "s") + " found. Fix the first one above and run doctor again.");
  else if (warnings) io.out("No blocking problems, " + warnings + " thing" + (warnings === 1 ? "" : "s") + " worth a look.");
  else io.out("Everything looks good.");
  io.out("Data: " + dataDir(env));
  return problems ? 1 : 0;
}
