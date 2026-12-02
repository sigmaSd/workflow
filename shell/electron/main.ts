// Workflow in Electron: the shell around the server. The server runs here, in the main process (a small app:
// app/server.ts on 127.0.0.1, a free port), and only Workflow's window may talk to it: the cookie of
// src/guard.ts is set here, in the window's session. The page is the server's, as in a browser; no preload.
// What only Electron can do (the folder dialog, opening a file in its app) and what only it knows (the
// version) are handed to the server as src/shell.ts's Shell. All the Electron code is in this folder; the rest
// of the app doesn't know it's there.
//
//   --dev        print a link that opens the page in a normal browser (this launch's key, for testing)
//   --no-window  start without opening the window (testing; stop it with Ctrl+C)
// WORKFLOW_DATA moves the app's data (src/paths.ts) and, with it, Electron's own files (userData/electron:
// window place, journal.log, Chromium's caches); WORKFLOW_USERDATA moves only the latter. Trial runs: never the
// real ones.
// Development is `vp run dev` (build, pack, start with --dev): a change needs a new one — the server is
// bundled into this main process, so it can't restart on its own. Live edits to the page: `vp dev`.

import { app, type BrowserWindow, dialog, Menu, session, shell } from "electron";
import { createWriteStream, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { entryAddress, start } from "../../app/server.ts";
import { launcherDir, writeLauncher, type Launcher } from "../../src/cli-launcher.ts";
import { cookieName } from "../../src/guard.ts";
import { APP_DIR, DATA_DIR } from "../../src/paths.ts";
import { activeRunDirs, stopAll } from "../../src/runner.ts";
import { type Update, useShell } from "../../src/shell.ts";
import { appMenu } from "./menu.ts";
import { DOWNLOADS, installNow, watchUpdates } from "./updates.ts";
import { focusWindow, openWindow } from "./windows.ts";

const DEV = process.argv.includes("--dev");
const NO_WINDOW = process.argv.includes("--no-window");
const ICON = join(APP_DIR, "app", "icon.png");

const userData =
  process.env.WORKFLOW_USERDATA || (process.env.WORKFLOW_DATA && join(process.env.WORKFLOW_DATA, "electron"));
if (userData) app.setPath("userData", userData);
// Chromium's own log lines: only fatal ones in the package (on GNOME's Wayland it writes one every few frames,
// "buggy presentation feedback", harmless). All of them from the checkout.
if (app.isPackaged) app.commandLine.appendSwitch("log-level", "3");

let mainWindow: BrowserWindow | null = null;
let quitting = false;

/**
 * The main process's output, kept for when something goes wrong (userData/journal.log, restarted past 5 MB):
 * a desktop app's stderr goes nowhere anyone looks. Still printed too, from a terminal.
 */
function journal() {
  const path = join(app.getPath("userData"), "journal.log");
  let big = false;
  try {
    big = statSync(path).size > 5_000_000;
  } catch {
    /* none yet */
  }
  mkdirSync(app.getPath("userData"), { recursive: true });
  const out = createWriteStream(path, { flags: big ? "w" : "a" });
  out.write(`\n--- ${new Date().toISOString()} Workflow ${app.getVersion()}\n`);
  for (const level of ["log", "warn", "error"] as const) {
    const print = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      out.write(`${args.map((a) => (a instanceof Error ? (a.stack ?? a.message) : String(a))).join(" ")}\n`);
      print(...args);
    };
  }
}

/**
 * Closing the window while a run goes would leave its commands (a model, a download) running unseen: ask
 * first, and stop them cleanly when the answer is yes. The next Start picks up where they stopped.
 */
function askBeforeClosing(win: BrowserWindow, e: Electron.Event): void {
  const dirs = activeRunDirs();
  if (quitting || !dirs.length) return;
  e.preventDefault();
  const choice = dialog.showMessageBoxSync(win, {
    type: "question",
    buttons: ["Stop the run and quit", "Keep Workflow open"],
    defaultId: 1,
    cancelId: 1,
    message: "A run is going",
    detail: `In ${dirs.map((d) => d.split("/").pop()).join(", ")}. Quitting stops it; Start picks up where it stopped.`,
  });
  if (choice === 0) app.quit(); // before-quit stops the runs
}

/**
 * A package on Linux: the launcher a project's schedule runs the command line with (src/cli-launcher.ts),
 * written again at each start (the AppImage moves). From the checkout, or elsewhere (no schedules): none.
 */
function cliLauncher(): Launcher | undefined {
  if (!app.isPackaged || process.platform !== "linux") return undefined;
  const appImage = process.env.APPIMAGE;
  try {
    return writeLauncher(launcherDir(DATA_DIR), appImage || process.execPath, ICON, !!appImage);
  } catch (e) {
    console.error(`The schedule's launcher couldn't be written: ${(e as Error).message}`);
    return undefined;
  }
}

function createWindow(origin: string) {
  const win = openWindow(origin, ICON); // windows.ts: our own title bar, locked down, remembered place
  win.on("close", (e) => askBeforeClosing(win, e));
  win.on("closed", () => {
    mainWindow = null;
    if (!quitting) app.quit(); // closing the window ends the app
  });
  return win;
}

async function main() {
  journal();
  Menu.setApplicationMenu(appMenu());
  const ses = session.defaultSession;
  ses.setSpellCheckerLanguages(["en-US"]); // the app's language
  const allowed = new Set(["notifications", "clipboard-sanitized-write"]);
  ses.setPermissionRequestHandler((_wc, permission, done) => done(allowed.has(permission)));
  ses.setPermissionCheckHandler((_wc, permission) => allowed.has(permission));

  const update: Update = { downloads: DOWNLOADS };
  useShell({
    version: app.getVersion(),
    update: () => update,
    installUpdate: installNow,
    cli: cliLauncher(),
    async pickFolder() {
      const options: Electron.OpenDialogOptions = {
        title: "Open a project folder",
        properties: ["openDirectory"],
      };
      const r = mainWindow
        ? await dialog.showOpenDialog(mainWindow, options)
        : await dialog.showOpenDialog(options);
      return r.canceled ? null : (r.filePaths[0] ?? null);
    },
    // a step's script or workflow.json, in the user's default app for it (their editor); "" means it opened
    async openPath(file) {
      return (await shell.openPath(file)) === "";
    },
  });

  const served = await start();
  await ses.cookies.set({
    url: served.origin,
    name: cookieName(served.port),
    value: served.secret,
    httpOnly: true,
    sameSite: "strict",
  });

  // however the app ends (the window, the menu, the session logging out): the runs' commands end with it
  let runsStopped = false;
  app.on("before-quit", (e) => {
    quitting = true;
    if (!runsStopped && activeRunDirs().length) {
      e.preventDefault();
      runsStopped = true;
      void stopAll().finally(() => app.quit());
      return;
    }
    void served.close();
  });
  for (const sig of ["SIGTERM", "SIGINT"] as const)
    process.on(sig, () => void stopAll().finally(() => app.exit(0)));
  app.on("second-instance", () => {
    if (!mainWindow) mainWindow = createWindow(served.origin);
    focusWindow(mainWindow);
  });
  if (DEV) console.log(`Workflow: ${entryAddress()}`);
  if (!NO_WINDOW) mainWindow = createWindow(served.origin);
  watchUpdates(
    (version) => (update.ready = version), // offered in the window: "Restart to update"
    (version) => (update.out = version), // a .rpm or .deb: "Workflow 0.2.0 is out", with a link to download it
  );
}

// one Workflow: a second launch brings the first forward
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("window-all-closed", () => {
    if (!NO_WINDOW) app.quit();
  });
  app
    .whenReady()
    .then(main)
    .catch((e: Error) => {
      console.error(e);
      dialog.showErrorBox("Workflow", `Workflow could not start: ${e.message}`);
      app.quit();
    });
}
