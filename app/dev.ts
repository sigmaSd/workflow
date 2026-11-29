// `vp dev`: the app in a browser tab, in development — Vite's server runs the app's (app/server.ts: its API,
// behind its guard) and serves the window's page from its sources: an edit to the page shows at once. On
// 127.0.0.1:8787 (WORKFLOW_PORT); the address Vite prints carries this launch's key. No Electron around, so
// pickFolder() answers null. The desktop app serves the built page instead (shell/electron/main.ts).

import type { Plugin } from "vite-plus";
import { CSP } from "../src/guard.ts";
import { nodeHandler } from "../src/http.ts";

export function appServer(): Plugin {
  let server: typeof import("./server.ts");
  return {
    name: "workflow",
    apply: (_config, env) => env.command === "serve" && !process.env.VITEST, // vp dev, not the tests' server
    config: () => ({
      appType: "mpa",
      server: { host: "127.0.0.1", port: Number(process.env.WORKFLOW_PORT ?? 8787), strictPort: true },
    }),
    async configureServer(vite) {
      process.env.WORKFLOW_DEV = "1"; // the server leaves the page to Vite
      // loaded by Node itself, not bundled with this config: the server finds its files from where it is
      server = (await import(new URL("./server.ts", import.meta.url).href)) as typeof import("./server.ts");

      vite.httpServer?.once("listening", () => {
        const address = vite.httpServer!.address();
        server.listening(typeof address === "object" && address ? address.port : 8787);
      });
      const printUrls = vite.printUrls.bind(vite); // Vite's address, with the key that lets the tab in
      vite.printUrls = () => {
        if (vite.resolvedUrls) vite.resolvedUrls.local = [server.entryAddress()];
        printUrls();
      };

      vite.middlewares.use(nodeHandler(server.answer)); // the API; what it leaves (the page…) goes on to Vite
      vite.middlewares.use((req, res, next) => {
        const url = new URL(req.url ?? "/", "http://x");
        const page = server.PAGES[url.pathname]; // { "/": "index" }
        if (page) {
          req.url = `/${page}.html${url.search}`;
          res.setHeader("content-security-policy", CSP);
        }
        next();
      });
    },
  };
}
