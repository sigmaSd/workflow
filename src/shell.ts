// What the server asks of the program around it: Electron (shell/electron/main.ts), or nothing (a browser tab:
// `vp dev`, `node dist/app/server.mjs`, the tests). The server runs in Electron's main process, so this is a
// plain object the shell puts in place at start (useShell), not messages; the server's code just imports the
// functions below and never imports Electron.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { APP_DIR } from "./paths.ts";

export interface Shell {
  /** The app's version, shown next to its name in the top bar (Electron: app.getVersion()). */
  version: string;
  /** A folder picked by the user (null: cancelled, or no dialog here: the page asks for a path instead). */
  pickFolder(): Promise<string | null>;
  /** Opens a file in the user's default app for it (a script in their editor); false when it can't. */
  openPath(file: string): Promise<boolean>;
}

/** package.json's version: what the app is, when no Electron says so. */
function packageVersion(): string {
  try {
    return String(
      (JSON.parse(readFileSync(join(APP_DIR, "package.json"), "utf8")) as { version?: string }).version,
    );
  } catch {
    return "?"; // not worth failing for
  }
}

/** No Electron around (a browser tab): no dialogs. */
export const noShell: Shell = {
  version: packageVersion(),
  pickFolder: () => Promise.resolve(null),
  openPath: () => Promise.resolve(false), // a browser tab can't open files on this computer: the page says so
};

let current: Shell = noShell;

/** Called once by the shell at start, before the server listens. */
export function useShell(shell: Shell) {
  current = shell;
}

/** The app's version. */
export const appVersion = () => current.version;

/** Ask the user for a folder (Electron's dialog); null when cancelled, or outside Electron. */
export const pickFolder = () => current.pickFolder();

/** Open a file in its default app (Electron); false outside Electron or when it failed. */
export const openPath = (file: string) => current.openPath(file);
