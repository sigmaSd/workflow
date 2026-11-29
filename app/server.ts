// Workflow's server: what the window talks to, over HTTP only (no preload). Every request passes the guard
// first (src/guard.ts: only Workflow's own window, or a tab opened with this launch's key); then /api/* goes to
// src/api.ts, and the rest is the built page (app/ui/dist), or, in development (`vp dev`, WORKFLOW_DEV), left
// to Vite, which serves the page from its sources (app/dev.ts).
//
// Runs in Electron's main process (shell/electron/main.ts calls start()), on its own (app/main.ts), or inside
// Vite's dev server (app/dev.ts: answer, listening, entryAddress, PAGES). One per process: the secret and the
// port are this module's.

import { createReadStream, statSync } from "node:fs";
import { extname, join, normalize, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { handle } from "../src/api.ts";
import { CSP, entryUrl, guard, newSecret } from "../src/guard.ts";
import { serve } from "../src/http.ts";
import { UI_DIR } from "../src/paths.ts";

/** The pages, by address (the rest of the built files are under /assets/). */
export const PAGES: Record<string, string> = { "/": "index" };

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".woff2": "font/woff2",
};

/** This launch's secret: from the shell when it sets one (WORKFLOW_SECRET), else a new one. */
const secret = process.env.WORKFLOW_SECRET || newSecret();
let port = 0;

/** The server listens on `p` (the guard only lets in requests addressed to it). */
export function listening(p: number) {
  port = p;
}

/** The link that lets a browser tab in (this launch's key, exchanged for the cookie). */
export const entryAddress = (path = "/") => entryUrl(port, secret, path);

const notFound = () => Response.json({ error: "not found" }, { status: 404 });

/** A built file from app/ui/dist; null when there is none. */
function builtFile(pathname: string, method: string): Response | null {
  const root = resolve(UI_DIR);
  const page = PAGES[pathname];
  const file = normalize(join(root, page ? `${page}.html` : decodeURIComponent(pathname)));
  if (!file.startsWith(root + sep)) return null; // ../ out of the folder
  try {
    if (!statSync(file).isFile()) return null;
  } catch {
    return null;
  }
  const html = extname(file) === ".html";
  const headers: Record<string, string> = {
    "content-type": TYPES[extname(file)] ?? "application/octet-stream",
    "x-content-type-options": "nosniff",
    // the scripts and styles have their content in their name: kept; the page itself is always read again
    "cache-control": pathname.startsWith("/assets/") ? "max-age=31536000, immutable" : "no-store",
  };
  if (html) headers["content-security-policy"] = CSP;
  const body =
    method === "HEAD" ? null : (Readable.toWeb(createReadStream(file)) as ReadableStream<Uint8Array>);
  return new Response(body, { headers });
}

/** The answer to any request: the guard's, the API's, a built file; null: Vite's (development). */
export async function answer(req: Request): Promise<Response | null> {
  const refused = guard(req, { secret, port: () => port });
  if (refused) return refused;
  const { pathname } = new URL(req.url);
  if (pathname.startsWith("/api/")) return (await handle(req)) ?? notFound();
  if (process.env.WORKFLOW_DEV) return null; // Vite serves the page from its sources
  if (req.method !== "GET" && req.method !== "HEAD")
    return Response.json({ error: "not allowed" }, { status: 405 });
  return builtFile(pathname, req.method) ?? notFound();
}

export interface Served {
  /** http://127.0.0.1:<port> */
  origin: string;
  port: number;
  /** The guard's secret: the shell sets it as the window's cookie. */
  secret: string;
  close(): Promise<void>;
}

/** Listen on 127.0.0.1:`wantPort` (0: any free port) and serve. */
export async function start(wantPort = 0): Promise<Served> {
  const served = await serve(answer, { hostname: "127.0.0.1", port: wantPort });
  listening(served.port);
  console.log(`Server listening on 127.0.0.1:${served.port}`);
  return {
    origin: `http://127.0.0.1:${served.port}`,
    port: served.port,
    secret,
    close: () => served.close(),
  };
}
