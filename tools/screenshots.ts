// Screenshots of Workflow's window, for the README, the release notes and the blog: Electron offscreen (no
// window shown), light and dark, at 2× for sharp text. Workflow runs on a sample project in scratch folders
// (tools/sample-project.ts), never on the user's data:
//   S=~/dev/tmp/workflow-shots
//   node tools/sample-project.ts $S
//   vp build && vp pack
//   WORKFLOW_DATA=$S/data SAMPLE_PAUSE=3 SAMPLE_STEPS=8 NOTES_MODEL=claude electron . --dev --no-window
//   electron tools/screenshots.ts '<the link it printed>' $S/podcast-notes docs/releases/images
// It opens the project, trusts it, takes the shots at rest, then presses Start (the slow sample steps:
// SAMPLE_PAUSE) and takes the shots of the run. Only the page is captured, not the window's buttons around it;
// the scratch folder's path is shown as /home/alex. Edit SHOTS for the release at hand.
// No top-level await before app is ready: Electron's ESM entry would hang (app.whenReady().then(main)).

import { app, BrowserWindow, nativeTheme } from "electron";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

interface Shot {
  name: string; // file name, without extension
  theme: "light" | "dark";
  running?: boolean; // taken once Start is pressed
  before?: string; // a script run in the page first (open a panel…)
  width?: number;
  height?: number;
}
// The blog's 880×550 card: running-dark scaled down (the window's own proportions; a narrower page stacks the
// diagram and reads less well).
const SHOTS: Shot[] = [
  { name: "workflow-light", theme: "light" },
  { name: "workflow-dark", theme: "dark" },
  { name: "running-light", theme: "light", running: true },
  { name: "running-dark", theme: "dark", running: true },
];
const WIDTH = 1320,
  HEIGHT = 820,
  ZOOM = 2; // the page laid out at WIDTH×HEIGHT CSS px, captured at ZOOM×
const SAMPLE_HOME = "/home/alex/podcast-notes"; // what readers see instead of the scratch folder

const [link, project, out = "docs/releases/images"] = process.argv.slice(2);
if (!link?.includes("?k=") || !project) {
  console.error("usage: electron tools/screenshots.ts '<link printed by --dev>' <project folder> [out-dir]");
  process.exit(2);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A POST to the app's API from the page (its cookie, its origin). */
const post = (path: string, body: unknown) =>
  `fetch(${JSON.stringify(path)}, { method: "POST", headers: { "content-type": "application/json" }, body: ${JSON.stringify(JSON.stringify(body))} }).then((r) => r.json())`;

/** Every text in the page with the scratch folder's path replaced. */
const hidePaths = `(() => {
  const from = ${JSON.stringify(project)}, to = ${JSON.stringify(SAMPLE_HOME)};
  const fromParent = ${JSON.stringify(dirname(project))}, toParent = ${JSON.stringify(dirname(SAMPLE_HOME))};
  const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n; (n = w.nextNode()); ) n.nodeValue = n.nodeValue.replaceAll(from, to).replaceAll(fromParent, toParent);
  for (const e of document.querySelectorAll("[title]")) e.title = e.title.replaceAll(from, to);
})()`;

async function main() {
  mkdirSync(out, { recursive: true });
  const origin = new URL(link).origin;
  const win = new BrowserWindow({
    show: false,
    width: WIDTH * ZOOM,
    height: HEIGHT * ZOOM,
    webPreferences: { offscreen: true, zoomFactor: ZOOM, sandbox: true, contextIsolation: true },
  });
  await win.loadURL(link); // the ?k= key becomes the guard's cookie in this session
  const js = <T>(code: string) => win.webContents.executeJavaScript(code) as Promise<T>;

  // the sample project, opened and trusted as the user would after reading its commands
  const opened = await js<{ hash: string }>(post("/api/projects/open", { dir: project }));
  await js(post("/api/projects/trust", { dir: project, hash: opened.hash }));

  let started = false;
  for (const shot of SHOTS) {
    if (shot.running && !started) {
      await js(post("/api/run", { dir: project, items: "start" }));
      started = true;
      await sleep(9000); // the new episodes found, the first ones through Fetch, one transcribing
    }
    // the constructor clamps the size to the screen's: set again, per shot
    win.setContentSize((shot.width ?? WIDTH) * ZOOM, (shot.height ?? HEIGHT) * ZOOM);
    nativeTheme.themeSource = shot.theme; // the page's prefers-color-scheme
    await win.loadURL(`${origin}/`);
    await sleep(2000); // the project loaded, fonts settled
    if (shot.before) {
      await js(shot.before);
      await sleep(800);
    }
    await js(hidePaths);
    const image = await win.webContents.capturePage();
    const file = join(out, `${shot.name}.png`);
    writeFileSync(file, image.toPNG());
    console.log(file);
  }
  app.quit();
}

app
  .whenReady()
  .then(main)
  .catch((e: Error) => {
    console.error(e);
    app.exit(1);
  });
