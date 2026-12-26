import * as os from "node:os";
import * as path from "node:path";

export const PACKAGE_NAME = "canvas-lms-student-mcp";
/** Name used for this server inside AI app config files. */
export const SERVER_NAME = "canvas";
export const SETUP_COMMAND = "npx canvas-lms-student-mcp setup";

/** Local folder for the saved school, browser session and sign-in browser profile. */
export function dataDir(env: Record<string, string | undefined> = process.env): string {
  return env.CANVAS_MCP_HOME || path.join(os.homedir(), ".canvas-lms-student-mcp");
}

export const configPath = (env?: Record<string, string | undefined>): string => path.join(dataDir(env), "config.json");
export const sessionPath = (env?: Record<string, string | undefined>): string => path.join(dataDir(env), "session.json");
export const browserProfileDir = (env?: Record<string, string | undefined>): string => path.join(dataDir(env), "browser-profile");
