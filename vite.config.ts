// The whole toolchain, through Vite+ (`vp`):
//   vp build   the window's page (app/ui/index.html and its scripts) → app/ui/dist/
//   vp pack    the server and Electron's main process, each one file → dist/app/ (what `electron .` runs)
//   vp check   format (Oxfmt), lint (Oxlint) and type-check (TypeScript 7) — at commit (.vite-hooks/pre-commit)
//   vp lint    lint and type-check, no formatting: while editing
//   vp test    the tests (Vitest), tests/*.test.ts
//   vp dev     the app in a browser tab: the app's own server inside Vite's, the page from its sources
//              (app/dev.ts), so an edit to the page shows at once; open the address it prints

import { fileURLToPath } from "node:url";
import { defineConfig } from "vite-plus";
import { appServer } from "./app/dev.ts";

const pages = ["index"]; // one per app/ui/<page>.html
const ui = fileURLToPath(new URL("./app/ui/", import.meta.url)); // a path on Windows too (not /D:/…)

export default defineConfig({
  root: ui,
  base: "/",
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "chrome140", // Electron's Chromium, and any recent browser
    rollupOptions: { input: Object.fromEntries(pages.map((p) => [p, `${ui}${p}.html`])) },
  },
  plugins: [appServer()], // first: its guard before anything is served

  fmt: {
    printWidth: 110,
    ignorePatterns: ["app/ui/dist/**", "dist/**", "pnpm-lock.yaml", "*.md"],
  },
  lint: {
    ignorePatterns: ["app/ui/dist/**", "dist/**"],
    options: { typeAware: true, typeCheck: true },
    rules: {
      // deliberate here: the window starts work it doesn't wait for (each catches and shows its own errors)
      "typescript/no-floating-promises": "off",
      // deliberate here: untyped input (JSON, forms) is cleaned with String(x ?? "")
      "typescript/no-base-to-string": "off",
      "typescript/restrict-template-expressions": "off",
      // deliberate here: [...text] walks code points; [...list] copies a list changed while walked
      "typescript/no-misused-spread": "off",
      "unicorn/no-useless-spread": "off",
    },
    overrides: [{ files: ["tests/**"], rules: { "typescript/require-array-sort-compare": "off" } }],
  },
  // formatted, linted and type-checked when committed (.vite-hooks/pre-commit), not while editing
  staged: { "*": "vp check --fix" },
  test: {
    root: fileURLToPath(new URL(".", import.meta.url)),
    include: ["tests/*.test.ts"],
  },
  pack: {
    // the server on its own (a browser tab: `node dist/app/server.mjs`), Electron's main process, which runs
    // the same server inside it (shell/electron/main.ts), and the command line, which a package's schedule
    // runs with Electron as Node (src/cli-launcher.ts)
    entry: { server: "app/main.ts", electron: "shell/electron/main.ts", cli: "app/cli.ts" },
    outDir: "dist/app",
    format: "esm",
    platform: "node",
    target: "node24",
    clean: true,
    dts: false,
    // dependencies bundled in: a package will need no node_modules (Electron itself is the runtime)
    deps: { alwaysBundle: [/.*/], neverBundle: ["electron"], onlyBundle: false },
    // a package's ES module build ("module") before its CommonJS one: jsonc-parser's CommonJS build loads its
    // parts at run time (require("./impl/format")), which a bundle doesn't have, and Electron failed to start
    inputOptions: { resolve: { mainFields: ["module", "main"] } },
  },
});
