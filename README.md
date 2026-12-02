# Workflow

A desktop app that shows a project's pipeline live and lets you drive it: where every item stands, what each
step produced, what failed and why, and buttons to start it, retry, redo from any step, or stop.

The pipeline is your project's own commands, run on your computer: no server, no workflow engine, nothing to
rewrite. A `workflow.json` at the project's root says what they are: the blocks run once before the items
(looking for new ones, updating a tool), the steps each item goes through (each a command, with the file it
leaves behind when done), the blocks run once afterwards (build, publish), and the settings shown on the boxes
(which model, how many at once…).

![Workflow during a run, on a podcast's notes site: the diagram on the left (New episodes, then Fetch, Transcribe, Summarize and Check for each episode, then Build and Publish), each box with its counts; on the right the run's progress, the episode being transcribed with its live output, and every episode with its state: done, running, waiting at Fetch, failed at Summarize](docs/releases/images/0.1.0-running-light.webp)

*A run on a podcast's notes site (sample data).*

## Download

Workflow is a desktop app for Linux, Windows and macOS: get it from the
[releases](https://github.com/sigmaSd/workflow/releases/latest).

- **Linux**: the `.AppImage` (it updates itself), or the `.deb` / `.rpm`. The `.deb` and `.rpm` say when a
  new version is out, and you download it.
- **Windows**: `Workflow-<version>-setup.exe`. It isn't signed: when Windows warns, choose *More info → Run
  anyway*.
- **macOS**: the `.dmg`. It isn't signed either: the first time, right-click the app and choose *Open*.

Workflow's own files (recent projects, which workflow.json files you trusted, the window's layout) are in its
data folder: `~/.local/share/workflow` on Linux, `%APPDATA%\Workflow` on Windows,
`~/Library/Application Support/Workflow` on macOS. What it writes inside a project (the run log, each step's
output) is in that project's `.workflow/` folder.

## A first workflow

Open a folder (**Open folder…**). Without a `workflow.json`, **Create a workflow here** makes one, and you add
the blocks in the window. Or write it yourself:

```jsonc
{
  "name": "podcast-notes",
  "item": { "noun": ["episode", "episodes"] },
  // run once per run, before the items: this one prints the ids of new items, one per line
  "before": [{ "id": "find", "label": "New episodes", "run": "node scripts/find.ts", "newItems": true }],
  // each item goes through these; {id} is the item; "done" is the file that says the step is done
  "steps": [
    { "id": "fetch", "label": "Fetch", "run": "node scripts/fetch.ts {id}", "done": "audio/{id}.mp3", "atATime": 2 },
    { "id": "transcribe", "label": "Transcribe", "run": "whisper audio/{id}.mp3 -o text/", "done": "text/{id}.txt" }
  ],
  // run once afterwards, when an item step did something
  "after": [{ "id": "build", "label": "Build", "run": "npm run build" }]
}
```

- A step's exit code says how it went: `0` done, `75` waiting (not ready yet: tried again next time, not an
  error), anything else failed. The last lines it printed become the error you see.
- Everything a command prints goes to its log, followed live in the window. A line with a count (`37/100`)
  becomes a progress bar.
- Commands run in the project folder, with `sh` on Linux and macOS and `cmd.exe` on Windows.
- The first time a project is opened, Workflow lists its commands and asks before running any of them (and
  again whenever `workflow.json` changes).

Everything else (titles, outputs, settings, retries, the optional API a script can use to report a note or a
retry time) is in [docs/design.md](docs/design.md) and [docs/protocol.md](docs/protocol.md).

![The same project at rest, in dark mode: 12 episodes, one waiting at Fetch and one failed at Summarize, the Model setting on the Summarize box](docs/releases/images/0.1.0-workflow-dark.webp)

*The project at rest, in dark mode (sample data).*

## Building a workflow in the window

The window has two panes: the flow, left to right, and the list beside it on the right (or below it: the two
small buttons at the list's top right; drag the bar between them to share the room). What you click opens in
the list's place, with "Back to the list".

Switch to **Edit** (top right, beside Locked). A **＋** on the arrow between two blocks adds one there: type
its name and command, Enter. Inside the "For each item" loop it is a step for each item; outside it, a block
run once, before or after the items. Click a block to change the rest (its done file, retry, whether it runs
for each item or once, Try it on one item); drag it to another line to move it; its bin deletes it, with
Undo. Each change is saved to `workflow.json` at once, its comments kept.

## On a schedule (Linux)

The clock button next to Start runs Start on its own at a time you choose (23:30 every day at first, or on
some days), with the window closed too, and at the next start-up if the computer was off then. A notification
says how it went: new items, what failed and where, what is waiting, and whether it built and published. A
project must be trusted first, since its commands then run with nobody watching.

It is a systemd user timer: Workflow writes `~/.config/systemd/user/workflow-<name>.service` and `.timer`, and
removes them when you turn it off. Its journal: `journalctl --user -u workflow-<name>`;
`systemctl --user list-timers` shows when it runs next. Scheduling is Linux-only for now: on Windows and macOS
the clock button says so.

## From a terminal

The same runs and the same log, visible in the window (from the source code):

```sh
node app/cli.ts status ~/my-project
node app/cli.ts run ~/my-project                # start: new and unfinished items, then the end steps
node app/cli.ts run ~/my-project --failed       # retry what failed or waited
node app/cli.ts run ~/my-project --notify       # and a desktop notification at the end (what the timer runs)
```

Exit codes: 0 done, 1 something failed, 2 bad arguments or workflow.json, 3 a run was already going
(with `--notify`: a "skipped" notification and 0).

## Run it from the source

Node 24 and [pnpm](https://pnpm.io); the toolchain is [Vite+](https://viteplus.dev) (`vp`).

```sh
vp install
vp run dev                      # build, then the app (your real data)
```

Trying things without touching your data: `WORKFLOW_DATA=~/tmp/workflow-scratch` before the command. Live
page edits in a browser tab: `vp dev`, then open the address it prints. On Linux, `vp run install-dev` puts
the checkout in the desktop menu (each launch rebuilds it), and `vp run install-app` builds the AppImage and
installs that instead.

`vp lint`, `vp test`. Packaging and releases: [docs/packaging.md](docs/packaging.md).

## License

GPL-3.0-or-later.
