# Packaging and releasing Workflow

The desktop app is Electron around Workflow's own server (`shell/electron/`): the main process runs the
server (`app/server.ts`) on 127.0.0.1 and a random port, and the window shows its page. Only that window gets
in (the guard's cookie, set in its session).

## What a package holds

Electron, the bundled main process, server and command line (`dist/app/`, everything bundled: no
node_modules), the built page and the icon. `dist/app/` is unpacked from app.asar (`asarUnpack`): a project's
schedule runs the command line in it with Electron as Node.

**The schedule from a package** (Linux): the systemd unit can't name the package's files, since an AppImage is
mounted somewhere new at each launch and an update may rename it. At each start the app writes a launcher in
its data folder (`~/.local/share/workflow/cli/`, `src/cli-launcher.ts`): `run.sh` starts the AppImage (or
`/opt/Workflow/workflow`) with `ELECTRON_RUN_AS_NODE=1` on `load.mjs`, which imports
`resources/app.asar.unpacked/dist/app/cli.mjs` from beside the program it runs in; an AppImage gone since
(updated under a new name) is replaced by the newest `Workflow-*.AppImage` in the same folder. The units run
`/bin/sh …/cli/run.sh run <project> --notify --by timer`.

## Building

```bash
vp build && vp pack
npx electron-builder --config shell/electron/builder.yml --linux AppImage rpm deb --x64 --publish never
```

Everything lands in `dist/packages/`: the AppImage, .rpm, .deb, and `latest-linux.yml` (what installed apps
read to find a new version: the files' names, sizes and sha512).

- `vp run appimage` builds the AppImage alone; `vp run install-app` also installs it for the current user
  (in place of the checkout's menu entry, `vp run install-dev`).
- `vp run dist` checks first that the .rpm can be built here: it needs `rpm-build` and `libxcrypt-compat`
  (`tools/dist-check.ts` gives the `dnf` line).
- Build the AppImage before the rpm/deb when run separately: only the rpm/deb carry `resources/package-type`,
  which tells electron-updater not to update itself.
- Check a built .rpm has no `/usr/lib/.build-id` links (two Electron apps installed with dnf would conflict):
  `rpm -qlp dist/packages/workflow-*.rpm | grep -c build-id` must say 0.

From the checkout, `vp run dev` builds and starts the app (`--dev` prints a link that opens its page in a
browser). It uses the real data folder unless `WORKFLOW_DATA` names another. `--no-window` starts it without a
window (screenshots).

## Screenshots

From the real app on a sample project (a podcast's notes site whose steps pretend), never on real data:

```bash
S=~/dev/tmp/workflow-shots
node tools/sample-project.ts $S
vp build && vp pack
WORKFLOW_DATA=$S/data SAMPLE_PAUSE=3 SAMPLE_STEPS=8 NOTES_MODEL=claude electron . --dev --no-window
electron tools/screenshots.ts '<the link it printed>' $S/podcast-notes $S/shots
```

Then convert the ones used (`magick x.png -quality 85 docs/releases/images/<version>-x.webp`), look at each,
and caption them "(sample data)".

## Releasing

1. Raise `version` in `package.json`, and write `docs/releases/v<version>.md` with its screenshots
   (`docs/releases/images/`). These are hand-written notes for the people who use Workflow: what changed for them,
   not commit messages. `vp test` fails while the notes are missing. Check that `vp outdated` and
   `vp pm audit` are clean. Commit, push, and wait for Check to pass on Linux, Windows and macOS.
2. Tag `v<version>` and push the tag (or `gh release create v<version>`, which makes the tag). The release
   workflow then:
   - checks that the tag matches the version;
   - creates a draft with the notes;
   - builds every system;
   - uploads the packages **with the update files** (`latest-linux.yml`, `latest.yml`, `latest-mac.yml`,
     `*.blockmap`);
   - publishes the release once every build passed.
3. A flaky job: `gh run rerun <id> --failed`; the publish job then runs.

Always upload a `latest*.yml` together with the packages it describes: it carries their sizes and hashes, and
an update whose hash doesn't match is refused. A tag push rebuilds and `--clobber`s anything uploaded by hand.

## Updates, as the user sees them

- **AppImage, Windows, macOS**: the app downloads a new version and checks its hash. The window then says
  "Workflow x.y.z is ready" with *Restart to update*; otherwise it installs when Workflow is closed.
- **.rpm and .deb**: the window says "Workflow x.y.z is out" with *Download*, which opens the releases page.
  Installing needs root, so that's the package manager's job.
- **A copy started from the checkout** never asks.

## What has been tried

As of 0.1.0 (December 2026), on Fedora 45, only the Linux AppImage has been started: the window on sample
data, and its command line through the schedule's launcher (`run.sh status`, `run`, and `--by timer`
refusing an untrusted project). The .deb and .rpm, and the Windows and macOS packages, are built by CI and
haven't been started by anyone yet. None is signed. On Windows, steps run in `cmd.exe`: a workflow.json
written with sh commands needs Windows commands there.
