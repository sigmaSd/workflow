// Where things live on disk: the app's own data (the system's usual place for it, or WORKFLOW_DATA), and the
// app's own files (the checkout, or the package). What Workflow writes inside a project is in that project's
// .workflow/ folder (src/runlog.ts), not here.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The system's usual place for an application's data. */
function defaultDataDir() {
  const home = homedir();
  if (process.platform === "win32")
    return join(process.env.APPDATA ?? join(home, "AppData", "Roaming"), "Workflow");
  if (process.platform === "darwin") return join(home, "Library", "Application Support", "Workflow");
  return join(process.env.XDG_DATA_HOME || join(home, ".local", "share"), "workflow");
}

/**
 * The app's own data (recent projects, trusted workflow.json files…). WORKFLOW_DATA moves it: tests
 * (tests/_env.ts) and trial runs never touch the real one. Electron's own files (window place, journal.log)
 * follow it too when it is set (shell/electron/main.ts).
 */
export const DATA_DIR = process.env.WORKFLOW_DATA || defaultDataDir();

/**
 * The application's own files (package.json, app/ui/dist…): the folder holding package.json, found from this
 * file up — src/ in the checkout, dist/app/ once bundled, the same inside the package's app.asar.
 */
export const APP_DIR = process.env.WORKFLOW_APP_DIR || findAppDir();

function findAppDir() {
  let dir = dirname(fileURLToPath(import.meta.url));
  while (!existsSync(join(dir, "package.json"))) {
    const up = dirname(dir);
    if (up === dir) throw new Error("Workflow's package.json not found");
    dir = up;
  }
  return dir;
}

/** The window's page, built by `vp build` (served by app/server.ts outside development). */
export const UI_DIR = join(APP_DIR, "app", "ui", "dist");
