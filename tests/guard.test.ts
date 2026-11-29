import "./_env.ts";
import { expect, test } from "vite-plus/test";
import { cookieName, entryUrl, guard } from "../src/guard.ts";

const PORT = 41234;
const SECRET = "s3cret";
const opts = { secret: SECRET, port: () => PORT };
const origin = `http://127.0.0.1:${PORT}`;

const req = (path: string, init: RequestInit & { headers?: Record<string, string> } = {}) =>
  new Request(`${origin}${path}`, { ...init, headers: { host: `127.0.0.1:${PORT}`, ...init.headers } });
const withCookie = (value = SECRET) => ({ cookie: `${cookieName(PORT)}=${value}` });

test("guard: a request without the key is refused", () => {
  expect(guard(req("/api/hello"), opts)?.status).toBe(403);
});

test("guard: the window's cookie lets a request through", () => {
  expect(guard(req("/api/hello", { headers: withCookie() }), opts)).toBeNull();
  expect(guard(req("/api/hello", { headers: withCookie("wrong") }), opts)?.status).toBe(403);
});

test("guard: the key in the link is exchanged for the cookie, and dropped from the address", () => {
  const res = guard(
    new Request(entryUrl(PORT, SECRET, "/?tab=items"), { headers: { host: `127.0.0.1:${PORT}` } }),
    opts,
  );
  expect(res?.status).toBe(303);
  expect(res?.headers.get("location")).toBe("/?tab=items");
  expect(res?.headers.get("set-cookie")).toContain(
    `${cookieName(PORT)}=${SECRET}; Path=/; HttpOnly; SameSite=Strict`,
  );
  expect(guard(req(`/?k=wrong`), opts)?.status).toBe(403);
});

test("guard: another host name pointed at this machine is refused (DNS rebinding)", () => {
  const res = guard(req("/api/hello", { headers: { ...withCookie(), host: `evil.example:${PORT}` } }), opts);
  expect(res?.status).toBe(403);
});

test("guard: a request from another origin is refused, even with the cookie", () => {
  const headers = { ...withCookie(), origin: "https://evil.example" };
  expect(guard(req("/api/hello", { headers }), opts)?.status).toBe(403);
  const write = { ...withCookie(), "sec-fetch-site": "cross-site" };
  expect(guard(req("/api/run", { method: "POST", headers: write, body: "{}" }), opts)?.status).toBe(403);
  expect(
    guard(req("/api/run", { method: "POST", headers: { ...withCookie(), origin }, body: "{}" }), opts),
  ).toBeNull();
});

test("guard: a refused page gets a page saying to start the app, the API a JSON error", async () => {
  const page = guard(req("/", { headers: { accept: "text/html" } }), opts)!;
  expect(page.headers.get("content-type")).toContain("text/html");
  expect(await page.text()).toContain("Workflow opens only in its own window");
  const api = guard(req("/api/hello"), opts)!;
  expect(await api.json()).toEqual({ error: "Access refused (key)" });
});
