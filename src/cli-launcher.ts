// How a project's schedule (src/schedule.ts) runs Workflow's command line from a package, where there is no
// checkout and maybe no Node: with Electron itself as Node (ELECTRON_RUN_AS_NODE), on the command line the
// package carries (dist/app/cli.mjs, unpacked from app.asar with the rest of dist/app/: shell/electron/builder.yml).
//
// A unit file can't name the package's files directly: an AppImage is mounted somewhere new at each launch, and
// an update can rename it (Workflow-0.1.0-x86_64.AppImage → Workflow-0.2.0-…). So the app writes, at each start,
// a small launcher in its data folder (DATA_DIR/cli/), which the units run with /bin/sh:
//   run.sh     the program (the AppImage, or the installed binary) with ELECTRON_RUN_AS_NODE, on load.mjs;
//              an AppImage gone since (updated under a new name): the newest Workflow-*.AppImage beside it
//   load.mjs   finds the package's files from the program it runs in (resources/ beside it), and starts cli.mjs
//   icon.png   the notification's icon (notify-send can't read inside app.asar)
// From a checkout none of this is written: the units run app/cli.ts with the system's node.

import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type Launcher = { program: string; script: string };

/** A value in single quotes for sh: a quote inside ends it, adds an escaped one, and starts again. */
const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * Writes the launcher (run.sh, load.mjs, icon.png) under `dir` for the program `exe` (an AppImage: its file),
 * and returns how a unit runs it: `program script run <folder> …`.
 */
export function writeLauncher(dir: string, exe: string, icon: string, appImage: boolean): Launcher {
  mkdirSync(dir, { recursive: true });
  const load = join(dir, "load.mjs");
  const run = join(dir, "run.sh");
  const iconCopy = join(dir, "icon.png");
  try {
    copyFileSync(icon, iconCopy);
  } catch {
    /* no icon: the notification shows without one */
  }
  writeFileSync(
    load,
    `// Written by Workflow at each start (src/cli-launcher.ts): its command line, from the package it runs in.
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const resources = join(dirname(process.execPath), "resources");
process.env.WORKFLOW_APP_DIR ??= join(resources, "app.asar");
await import(pathToFileURL(join(resources, "app.asar.unpacked", "dist", "app", "cli.mjs")).href);
`,
  );
  const newest = appImage
    ? [
        "# updated under a new name since: the newest Workflow AppImage in the same folder",
        `[ -x "$exe" ] || exe=$(ls -t ${sh(dirname(exe))}/Workflow-*.AppImage 2>/dev/null | head -n 1)`,
      ]
    : [];
  writeFileSync(
    run,
    [
      "#!/bin/sh",
      `# Written by Workflow at each start (src/cli-launcher.ts): its command line, run by a project's schedule`,
      `# (~/.config/systemd/user/workflow-*.service). Changes made here are lost.`,
      `exe=${sh(exe)}`,
      ...newest,
      `export ELECTRON_RUN_AS_NODE=1 WORKFLOW_ICON=${sh(iconCopy)}`,
      `exec "$exe" ${sh(load)} "$@"`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  return { program: "/bin/sh", script: run };
}

/** The launcher's folder in the app's data folder. */
export const launcherDir = (dataDir: string) => join(dataDir, "cli");
