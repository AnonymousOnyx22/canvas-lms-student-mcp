import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { resolveAuth } from "./auth/resolve.js";
import { clearSession } from "./auth/session-store.js";
import { createServer, VERSION } from "./server.js";
import { parseSetupFlags, runSetup } from "./cli/setup.js";
import { runDoctor } from "./cli/doctor.js";

export interface CliIo {
  /** Normal output, such as the doctor result and the help text. */
  out: (line: string) => void;
  /** Error output, such as what went wrong and the startup banner. */
  err: (line: string) => void;
}

export interface CliOptions {
  /** Environment variables the command reads. Defaults to process.env. */
  env?: Record<string, string | undefined>;
  /** Where the command writes. Defaults to the console. */
  io?: Partial<CliIo>;
}

function usage(): string {
  return `canvas-lms-student-mcp ${VERSION}

Canvas LMS MCP server for students. Read only access to Canvas courses, grades, due dates and announcements, plus an .ics calendar export.

Setup (no access token needed)
  npx canvas-lms-student-mcp setup      Pick your school, sign in with your browser, and connect your AI apps
    --school <address>                 Your Canvas address, for example school.instructure.com
    --yes                              Accept defaults and connect every AI app found
    --skip-login                       Save the school and connect apps, but sign in later
    --apps <ids>                       Only connect these apps, for example claude-desktop,cursor

Environment (optional fallback)
  CANVAS_BASE_URL    Your school's Canvas address, for example https://myschool.instructure.com
  CANVAS_API_TOKEN   A token from Canvas, Account > Settings > New Access Token. Used instead of the browser session when set.

Commands
  (no command)       Start the MCP server over stdio
  setup              Sign in with your browser and connect your AI apps
  doctor             Check sign-in, the Canvas connection and AI app config
  logout             Delete the saved browser session
  --help, --version`;
}

/**
 * Run the command line tool.
 * Returns the exit code so tests can check it without ending the test run.
 */
export async function runCli(argv: string[], opts: CliOptions = {}): Promise<number> {
  const out = opts.io?.out ?? ((line: string) => console.log(line));
  const err = opts.io?.err ?? ((line: string) => console.error(line));
  const env = opts.env ?? process.env;
  // Sign-in comes from env.CANVAS_API_TOKEN when set, otherwise from the browser session saved by setup.
  // The school comes from env.CANVAS_BASE_URL or from that saved setup.

  const cmd = argv[0];
  if (cmd === "--help" || cmd === "-h") {
    out(usage());
    return 0;
  }
  if (cmd === "--version" || cmd === "-v") {
    out(VERSION);
    return 0;
  }

  if (cmd === "setup") {
    return runSetup(parseSetupFlags(argv.slice(1)), env, { out, err });
  }

  if (cmd === "logout") {
    clearSession(env);
    out("Deleted the saved Canvas browser session.");
    return 0;
  }

  if (cmd === "doctor") {
    return runDoctor(env, { out, err });
  }

  const auth = resolveAuth(env);
  if (!auth.ok) {
    err(auth.message);
    return 1;
  }

  const server = createServer(auth.client);
  await server.connect(new StdioServerTransport());
  err(`canvas-lms-student-mcp ${VERSION} running for ${auth.baseUrl} (${auth.mode === "token" ? "access token" : "browser session"})`);
  return 0;
}
