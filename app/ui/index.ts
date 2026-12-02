// The window's page: the version in the top bar (the window's title bar: only the app's name and version, and
// a newer version when there is one), then the pipeline view (workflow.ts) fills the main area.

import "./desktop.ts";
import { S } from "./strings.ts";
import { startWorkflow } from "./workflow.ts";

const version = document.querySelector<HTMLElement>("#version")!;
const update = document.querySelector<HTMLElement>("#update")!;
/** How often the page asks again whether a newer version came (the app itself looks once a day). */
const UPDATE_EVERY_MS = 10 * 60 * 1000;

type Update = { ready?: string; out?: string; downloads?: string };

async function hello() {
  try {
    const res = await fetch("/api/hello");
    const body = (await res.json()) as { ok?: boolean; version?: string; update?: Update; error?: string };
    if (!res.ok) throw new Error(body.error ?? res.statusText);
    version.textContent = body.version ?? "";
    showUpdate(body.update ?? {});
  } catch (e) {
    version.textContent = "";
    console.error(`Workflow's server didn't answer: ${(e as Error).message}`);
  }
}

/**
 * A newer version: downloaded (AppImage, Windows, macOS), "Restart to update", else it installs when Workflow
 * closes; or published (a .deb or .rpm, which the package manager installs), a link to download it.
 */
function showUpdate(u: Update) {
  update.replaceChildren();
  update.hidden = !u.ready && !u.out;
  if (u.ready) {
    const restart = document.createElement("button");
    restart.className = "small primary";
    restart.textContent = S.restartToUpdate;
    restart.title = S.restartHelp;
    restart.onclick = () => {
      restart.disabled = true;
      fetch("/api/update/install", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }).catch(() => (restart.disabled = false));
    };
    update.append(S.updateReady(u.ready), restart);
  } else if (u.out) {
    const link = document.createElement("a");
    link.href = u.downloads ?? "";
    link.textContent = S.download;
    update.append(S.updateOut(u.out), link);
  }
}

hello();
setInterval(() => void hello(), UPDATE_EVERY_MS);
startWorkflow().catch((e: unknown) => console.error(e));
