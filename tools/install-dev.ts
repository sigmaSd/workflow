// Puts Workflow in the desktop menu, running this checkout (`vp run install-dev`): every launch rebuilds the
// page and the Electron entry (a second or two) and starts Electron on the source, so what opens is always
// the code as it is now. A build that fails (code mid-edit) keeps the last good one; the log says why.
//   ~/.local/bin/workflow                                  the launcher (a shell script)
//   ~/.local/share/applications/workflow.desktop           the menu entry, pointing at it
//   ~/.local/share/icons/hicolor/scalable/apps/workflow.svg  its icon
// The app's own files (~/.config/Workflow, ~/.local/share/workflow) are not touched. Run it again after
// moving the checkout; remove those three files to uninstall.

import { execFile } from "node:child_process";
import { chmod, copyFile, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const home = process.env.HOME!;
const root = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
const bin = `${home}/.local/bin/workflow`;
const desktop = `${home}/.local/share/applications/workflow.desktop`;
const hicolor = `${home}/.local/share/icons/hicolor`;
const iconDir = `${hicolor}/scalable/apps`;

const run = (cmd: string, args: string[]) =>
  new Promise<boolean>((resolve) => execFile(cmd, args, (err) => resolve(!err)));

await mkdir(`${home}/.local/bin`, { recursive: true });
await rm(bin).catch(() => {}); // an earlier launcher
await writeFile(
  bin,
  `#!/bin/sh
# Workflow from the checkout at ${root} (written by its tools/install-dev.ts)
cd "${root}" || exit 1
log="\${XDG_STATE_HOME:-$HOME/.local/state}/workflow-dev-build.log"
mkdir -p "$(dirname "$log")"
# the page and the Electron entry as the source is now; on failure the last build stays (see the log)
{ echo "--- $(date -Is)"; node_modules/.bin/vp build && node_modules/.bin/vp pack; } > "$log" 2>&1 ||
  echo "build failed: starting the last build" >> "$log"
exec node_modules/.bin/electron . "$@"
`,
);
await chmod(bin, 0o755);

await mkdir(iconDir, { recursive: true });
await copyFile(`${root}/app/icon.svg`, `${iconDir}/workflow.svg`);
// only refresh an existing cache: creating one could hide icons other apps install later
if (
  await stat(`${hicolor}/icon-theme.cache`).then(
    () => true,
    () => false,
  )
)
  await run("gtk-update-icon-cache", ["-f", "-t", hicolor]);

await mkdir(`${home}/.local/share/applications`, { recursive: true });
await writeFile(
  desktop,
  `[Desktop Entry]
Type=Application
Name=Workflow
Comment=Watch and drive a project's pipeline
Exec=${bin} %U
Icon=workflow
Terminal=false
StartupWMClass=workflow
Categories=Development;
`,
);
await run("update-desktop-database", [`${home}/.local/share/applications`]);
console.log(`Workflow in the menu now runs ${root}:\n  ${bin}\n  ${desktop}\n  ${iconDir}/workflow.svg`);
