import { describe, expect, it, vi } from "vitest";
import { createClient, stripCanvasJsonPrefix } from "../src/core/http.js";
import { loginWithBrowser } from "../src/auth/login.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

describe("Canvas browser-SSO & cross-origin security regressions", () => {
  it("strips Canvas while(1); anti-CSRF prefix from JSON API responses", async () => {
    expect(stripCanvasJsonPrefix('while(1);{"id":42,"name":"Alex"}')).toBe('{"id":42,"name":"Alex"}');
    const fetchImpl = vi.fn(async () =>
      new Response('while(1);[{"id":1,"name":"CS101"}]', {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    ) as unknown as typeof fetch;

    const api = createClient({ baseUrl: "https://school.instructure.com", authMode: "session", fetchImpl });
    const courses = await api.get<{ id: number; name: string }[]>("/api/v1/courses");
    expect(courses).toEqual([{ id: 1, name: "CS101" }]);
  });

  it("does not leak Authorization header to cross-origin file download URLs (e.g. S3)", async () => {
    const seenHeaders: Record<string, string>[] = [];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      seenHeaders.push((init?.headers as Record<string, string>) ?? {});
      return new Response("hello world", { status: 200 });
    }) as unknown as typeof fetch;

    const api = createClient({
      baseUrl: "https://school.instructure.com",
      headers: { Authorization: "Bearer secret-canvas-token" },
      fetchImpl,
    });

    await api.getBytes("https://instructure-uploads.s3.amazonaws.com/account/file.txt?signature=abc", 1024);
    expect(seenHeaders).toHaveLength(1);
    expect(seenHeaders[0].Authorization).toBeUndefined();
    expect(seenHeaders[0].authorization).toBeUndefined();

    // Same-origin requests still carry Authorization.
    await api.getBytes("https://school.instructure.com/files/99/download", 1024);
    expect(seenHeaders[1].Authorization).toBe("Bearer secret-canvas-token");
  });

  it("completes browser SSO login when whoami returns while(1); prefix and an SSO popup tab stays open", async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-sso-test-"));
    const mainPage = {
      isClosed: () => false,
      url: () => "https://school.instructure.com/dashboard",
      bringToFront: async () => {},
      goto: async () => {},
    };
    const popupPage = {
      isClosed: () => false,
      url: () => "https://login.microsoftonline.com/common/oauth2",
    };
    const fakeContext = {
      on: () => {},
      pages: () => [mainPage, popupPage],
      newPage: async () => mainPage,
      close: async () => {},
      request: {
        get: async () => ({
          ok: () => true,
          headers: () => ({ "content-type": "application/json; charset=utf-8" }),
          text: async () => 'while(1);{"id":7,"name":"Jordan Student"}',
          json: async () => { throw new Error("should not call json() on while(1);"); },
        }),
      },
      storageState: async () => ({
        cookies: [
          {
            name: "_legacy_normandy_session",
            value: "abc123",
            domain: "school.instructure.com",
            path: "/",
            expires: -1,
            httpOnly: true,
            secure: true,
            sameSite: "Lax",
          },
        ],
        origins: [],
      }),
    };

    try {
      const result = await loginWithBrowser({
        baseUrl: "https://school.instructure.com",
        env: { CANVAS_MCP_HOME: tmpHome },
        launch: async () => fakeContext as never,
      });
      expect(result.displayName).toBe("Jordan Student");
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});
