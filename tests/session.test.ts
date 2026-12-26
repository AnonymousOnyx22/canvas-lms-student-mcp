import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import http from "node:http";
import { mkdtempSync, statSync, readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { runCli } from "../src/cli.js";
import { resolveAuth } from "../src/auth/resolve.js";
import { saveSession, loadSession, cookieHeaderFor, csrfTokenFrom, type StoredCookie } from "../src/auth/session-store.js";
import { sessionPath } from "../src/auth/paths.js";
import { runSetup } from "../src/cli/setup.js";
import { loginWithBrowser } from "../src/auth/login.js";

let srv: http.Server;
let base = "";
const seen: { method: string; cookie: string; csrf: string; auth: string; path: string }[] = [];

const cookie = (name: string, value: string, domain: string, extra: Partial<StoredCookie> = {}): StoredCookie => ({
  name,
  value,
  domain,
  path: "/",
  expires: -1,
  httpOnly: true,
  secure: false,
  sameSite: "Lax",
  ...extra,
});

beforeAll(async () => {
  srv = http.createServer((req, res) => {
    const c = String(req.headers.cookie ?? "");
    seen.push({
      method: req.method ?? "",
      cookie: c,
      csrf: String(req.headers["x-csrf-token"] ?? ""),
      auth: String(req.headers.authorization ?? ""),
      path: req.url ?? "",
    });
    if (req.headers.authorization === "Bearer good-token" || c.includes("_canvas_session=live")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ id: 7, name: "Session Student" }));
    }
    if (c.includes("_canvas_session=loginpage")) {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end("<html><body>Please log in to Canvas</body></html>");
    }
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ errors: [{ message: "user authorization required" }] }));
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  base = "http://127.0.0.1:" + (srv.address() as AddressInfo).port;
});

afterAll(() => new Promise<void>((r) => srv.close(() => r())));

let home = "";
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "canvas-session-"));
  seen.length = 0;
});

function save(sessionCookie: string) {
  const host = new URL(base).hostname;
  saveSession(
    {
      version: 1,
      baseUrl: base,
      savedAt: new Date().toISOString(),
      displayName: "Session Student",
      cookies: [cookie("_canvas_session", sessionCookie, host), cookie("_csrf_token", "abc%2Fdef%3D", host)],
      origins: [],
    },
    { CANVAS_MCP_HOME: home },
  );
}

async function doctor(env: Record<string, string | undefined>) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(["doctor"], {
    env: { CANVAS_MCP_HOME: home, ...env },
    io: { out: (l) => out.push(l), err: (l) => err.push(l) },
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("browser session auth", () => {
  it("saves the session file so only the owner can read it", () => {
    save("live");
    const mode = statSync(sessionPath({ CANVAS_MCP_HOME: home })).mode & 0o777;
    if (process.platform !== "win32") expect(mode).toBe(0o600);
    const stored = JSON.parse(readFileSync(sessionPath({ CANVAS_MCP_HOME: home }), "utf8"));
    expect(JSON.stringify(stored)).not.toMatch(/password/i);
    expect(loadSession({ CANVAS_MCP_HOME: home })?.cookies.length).toBe(2);
  });

  it("connects with the saved browser session cookies and the CSRF token", async () => {
    save("live");
    const { code, out } = await doctor({});
    expect(code).toBe(0);
    expect(out).toContain("using the browser session saved by setup");
    expect(out).toContain("Connected to " + base + " as Session Student.");
    const call = seen.find((s) => s.path.startsWith("/api/v1/users/self"));
    expect(call?.cookie).toContain("_canvas_session=live");
    expect(call?.csrf).toBe("abc/def=");
    expect(call?.auth).toBe("");
    expect(call?.method).toBe("GET");
  });

  it("prefers CANVAS_API_TOKEN when it is set", async () => {
    save("live");
    const { code, out } = await doctor({ CANVAS_API_TOKEN: "good-token", CANVAS_BASE_URL: base });
    expect(code).toBe(0);
    expect(out).toContain("using the access token in CANVAS_API_TOKEN");
    const call = seen.find((s) => s.path.startsWith("/api/v1/users/self"));
    expect(call?.auth).toBe("Bearer good-token");
    expect(call?.cookie).toBe("");
  });

  it("tells the student to run setup when the saved session is rejected", async () => {
    save("expired");
    const { code, err } = await doctor({});
    expect(code).toBe(1);
    expect(err).toContain("npx canvas-lms-student-mcp setup");
    expect(err).toContain("expired");
  });

  it("tells the student to run setup when Canvas answers with its login page", async () => {
    save("loginpage");
    const { code, err } = await doctor({});
    expect(code).toBe(1);
    expect(err).toContain("npx canvas-lms-student-mcp setup");
  });

  it("does not send Canvas cookies to another host, and skips expired cookies", () => {
    const cookies = [
      cookie("_canvas_session", "live", "school.instructure.com"),
      cookie("old", "x", "school.instructure.com", { expires: 1 }),
    ];
    expect(cookieHeaderFor(cookies, "https://school.instructure.com/api/v1/courses")).toBe("_canvas_session=live");
    expect(cookieHeaderFor(cookies, "https://files.example.com/download")).toBe("");
    expect(csrfTokenFrom([cookie("_csrf_token", "a%2Bb", "school.instructure.com")], "https://school.instructure.com")).toBe("a+b");
  });

  it("refuses to start the server without a token or a saved session", async () => {
    const err: string[] = [];
    const code = await runCli([], { env: { CANVAS_MCP_HOME: home, CANVAS_BASE_URL: base }, io: { out: () => {}, err: (l) => err.push(l) } });
    expect(code).toBe(1);
    expect(err.join("\n")).toContain("npx canvas-lms-student-mcp setup");
  });

  it("resolves session mode for API calls", () => {
    save("live");
    const auth = resolveAuth({ CANVAS_MCP_HOME: home });
    expect(auth.ok && auth.mode).toBe("session");
  });
});

describe("setup", () => {
  it("saves the school, signs in through the browser login, and connects detected AI apps", async () => {
    const fakeUserHome = mkdtempSync(join(tmpdir(), "canvas-user-"));
    const oldHome = process.env.HOME;
    process.env.HOME = fakeUserHome;
    mkdirSync(join(fakeUserHome, ".cursor"), { recursive: true });
    const out: string[] = [];
    try {
      const code = await runSetup(
        { school: "school.instructure.com/courses/12", yes: true },
        { CANVAS_MCP_HOME: home },
        { out: (l) => out.push(l), err: (l) => out.push(l) },
        {
          login: async (opts) => {
            saveSession(
              {
                version: 1,
                baseUrl: opts.baseUrl,
                savedAt: new Date().toISOString(),
                displayName: "Session Student",
                cookies: [cookie("_canvas_session", "live", "school.instructure.com")],
                origins: [],
              },
              { CANVAS_MCP_HOME: home },
            );
            return { displayName: "Session Student", session: loadSession({ CANVAS_MCP_HOME: home })! };
          },
        },
      );
      expect(code).toBe(0);
    } finally {
      process.env.HOME = oldHome;
    }
    const config = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
    expect(config.baseUrl).toBe("https://school.instructure.com");
    expect(out.join("\n")).toContain("Signed in as Session Student");
    expect(out.join("\n")).toContain("https://brightspacemcp.com");
    const cursor = JSON.parse(readFileSync(join(fakeUserHome, ".cursor", "mcp.json"), "utf8"));
    expect(cursor.mcpServers.canvas).toBeTruthy();
    expect(JSON.stringify(cursor)).not.toContain("CANVAS_API_TOKEN");
    if (process.platform !== "win32") expect(statSync(join(home, "config.json")).mode & 0o777).toBe(0o600);
  });

  it("asks for a school when none is given and there is no terminal", async () => {
    const err: string[] = [];
    const code = await runSetup({ yes: true, skipLogin: true }, { CANVAS_MCP_HOME: home }, { out: () => {}, err: (l) => err.push(l) });
    expect(code).toBe(1);
    expect(err.join("\n")).toContain("--school");
  });
});

describe("browser login detection", () => {
  it("waits until Canvas reports a signed-in user, then stores cookies and storage only", async () => {
    let polls = 0;
    let closed = false;
    const page = {
      url: () => base + "/",
      isClosed: () => false,
      bringToFront: async () => {},
      goto: async () => {},
    };
    const context = {
      on: () => {},
      pages: () => [page],
      newPage: async () => page,
      close: async () => {
        closed = true;
      },
      request: {
        get: async () => {
          polls++;
          const signedIn = polls >= 2;
          return {
            ok: () => signedIn,
            headers: () => ({ "content-type": "application/json" }),
            json: async () => ({ id: 7, name: "Session Student" }),
          };
        },
      },
      storageState: async () => ({
        cookies: [cookie("_canvas_session", "live", new URL(base).hostname)],
        origins: [{ origin: base, localStorage: [{ name: "k", value: "v" }] }],
      }),
    };
    const result = await loginWithBrowser({
      baseUrl: base,
      env: { CANVAS_MCP_HOME: home },
      timeoutMs: 15_000,
      launch: async () => context as never,
    });
    expect(result.displayName).toBe("Session Student");
    expect(closed).toBe(true);
    const saved = loadSession({ CANVAS_MCP_HOME: home });
    expect(saved?.cookies[0]?.name).toBe("_canvas_session");
    expect(saved?.origins[0]?.localStorage[0]?.value).toBe("v");
    expect(existsSync(sessionPath({ CANVAS_MCP_HOME: home }))).toBe(true);
  }, 20_000);
});

describe("read-only Canvas access", () => {
  it("only ever sends GET requests to Canvas, in token mode and in session mode", async () => {
    save("live");
    for (const env of [{ CANVAS_MCP_HOME: home, CANVAS_BASE_URL: base, CANVAS_API_TOKEN: "good-token" }, { CANVAS_MCP_HOME: home }]) {
      const auth = resolveAuth(env);
      expect(auth.ok).toBe(true);
      if (!auth.ok) continue;
      await auth.client.get("/api/v1/users/self");
      await auth.client.getAll("/api/v1/users/self");
    }
    expect(seen.length).toBeGreaterThan(0);
    for (const s of seen) expect(s.method).toBe("GET");
  });

  it("exposes no write method on the HTTP client", () => {
    save("live");
    const auth = resolveAuth({ CANVAS_MCP_HOME: home });
    expect(auth.ok).toBe(true);
    if (!auth.ok) return;
    const keys = Object.keys(auth.client).sort();
    expect(keys).toEqual(["baseUrl", "get", "getAll", "getBytes"]);
  });
});
