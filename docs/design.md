# Workflow: design

Workflow is a desktop app (Electron, the user's stack: node-ts-stack + electron-app-stack) that shows a
project's pipeline live and lets you drive it: which items are at which step, what each step produced, what
failed and why, and buttons to run, retry or redo. It is general: a project describes its pipeline in a
`workflow.json` at its root. The example used throughout is a podcast's notes site, whose episodes go
find → fetch → prepare → extract → check, then build → deploy.

Decided with the user (29 Nov 2026):

- Its own project and folder, the user's Electron stack.
- Watch + control first: what changes often (model, reasoning effort, how many at once, publish or not) is
  settings shown on the boxes. The pipeline's shape lives in `workflow.json`, and since 1 Dec 2026 its
  blocks can also be built and changed in the window (Edit, below: blocks created in place, not a wizard).
- No n8n or other workflow engine: steps are the project's own commands, run on this computer.

## Words

- **Item**: one thing that goes through the pipeline (a podcast episode). Identified by an `id` that is safe
  in a file name (`[A-Za-z0-9_-]+`).
- **Step**: a command run once per item (`fetch`, `extract`…), in order.
- **Block**: a step, or a command run once per run, before or after the items. Each block runs either
  **for each item** (the steps, in the loop) or **once per run** (before the loop, or after it).
- **Before block**: a command run once per run, before the items (update a tool, pull). One that gives new
  items (`newItems`) is a **source**: it prints new item ids, how items enter the pipeline. Before 1 Dec 2026
  the only one was `find`.
- **After step**: a command run once per run, after the items (`build`, `deploy`), only if an item step
  succeeded in that run.
- **Run**: one execution: some items, from some step, then the after steps.

## `workflow.json`

```jsonc
{
  "name": "podcast-notes",
  "item": {
    "noun": ["episode", "episodes"],
    // optional: a title shown next to the id, read from a JSON file the steps write
    "title": { "file": "work/{id}/meta.json", "field": "title" }
  },
  // existing items: every id matching one of these paths ({id} = one path segment); optional: without it,
  // where the steps' done files are
  "items": ["data/episodes/{id}.json", "work/{id}/meta.json"],
  // run once per run, before the items, in order: Start runs them first. A source ("newItems") prints new
  // item ids, one per line (optionally "id<TAB>title"). The older spelling, "find": { "run": … }, is read as
  // the first of these with the id "find" (the first change to these blocks in the window rewrites it so)
  "before": [
    { "id": "tools", "label": "Update yt-dlp", "run": "uv tool upgrade yt-dlp" },
    { "id": "find", "label": "New episodes", "run": "node pipeline/find.ts --ids", "newItems": true }
  ],
  "steps": [
    {
      "id": "fetch", "label": "Fetch", "hint": "details + subtitles",
      "run": "node pipeline/fetch.ts {id}",
      "done": "work/{id}/meta.json",             // exists = this step is done for the item
      "outputs": [{ "label": "Details", "file": "work/{id}/meta.json" }],
      // optional: the file its box's script button opens; without it, found in "run" (below)
      "script": "pipeline/fetch.ts"
    }
    // …
  ],
  "after": [
    { "id": "build", "label": "Build", "run": "pnpm build" },
    { "id": "deploy", "label": "Publish", "run": "pnpm run deploy", "on": true }
  ],
  "settings": [
    {
      "id": "model", "label": "Model", "step": "extract",
      "choices": [
        { "label": "Claude", "env": { "EXTRACT_CMD": "claude -p", "MODEL_LABEL": "claude" } },
        { "label": "Codex Sol (high)", "env": { "EXTRACT_CMD": "scripts/codex-extract.sh", "CODEX_MODEL": "gpt-6.2-sol", "CODEX_EFFORT": "high" } }
      ]
    }
  ]
}
```

- Commands run with `sh -c` in the project folder (`cmd.exe` on Windows: Node's `shell: true`, stopped with
  `taskkill /T`); `{id}` is replaced by the item id (already validated, so
  no quoting issue). The environment is the app's, plus the chosen settings' `env`, plus Workflow's own
  (`WORKFLOW_ITEM`…, docs/protocol.md: the optional API a script can use to report progress, a note, a
  retry time, files).
- Each step may say `"atATime": 1` (how many items at that step at once; absent or null: no limit) and
  `"pauseBetween": 5` (seconds between two starts). The window shows the limit on the step's box and can
  change it. Items flow like an assembly line: one at Extract while the next is at Fetch.
- **Exit codes**: 0 = done; **75** (`EX_TEMPFAIL`) = waiting: not an error, try again later (the episode
  isn't out yet, or its subtitles aren't ready); anything else = failed. The last lines of the step's
  output become the error shown.
- `done` paths decide what is done, not the run log: work done outside the app (the evening timer, a
  terminal) shows up too.
- Every after step has an **Auto** switch in the window (`on` in workflow.json is its default; the setting
  `after.<id>`): on, it runs at the end of every run in which an item went through the last step; off, it
  waits for **Run** on its box (which runs it and the Auto ones after it), e.g. build and publish once, after
  a long batch.
  The end steps are a **chain**, like the steps above (the user, 29 Nov 2026): each runs if its Auto is on
  (or it was asked for by name) and the one before it ran. The first one switched off cuts the chain: the
  ones after it are skipped even with Auto on, and the window says so on their boxes (dimmed, "Won't run:
  Commit is off", a dashed arrow into them). One asked for by name (Run, or "Runs after this batch") starts
  the chain again from itself; a failure ends it whatever comes after. Those cues are for the end steps no
  run is going to do: while a run goes, the boxes show its own chain instead (the window, below).
- A step may say `"retryFrom": "<earlier step>"`: when it failed, a retry starts there (a check of a model's
  reply fails the same way until the reply is made again).
- A step's **script** (the find step's and end steps' too) is what the script button on its box opens, in the
  user's default app for that file: `"script"` when workflow.json gives one, otherwise the file its command
  runs, if it names one in the project: in each part of the command (split at `;`, `&&`, `||`, `|`), the
  command itself when it is a file (`scripts/extract.sh {id}`), or the first file given to a program that runs
  files (`node pipeline/fetch.ts {id}`, `uv run x.py`). Any other program ends the search: `touch built` or
  `git add data` name files that aren't scripts, `pnpm -s build` names none. Only regular files inside the
  project.
- Setting kinds: `choices` (each sets env vars), `number` (`{ "env": "X", "min", "max" }`), `toggle`,
  `text`. How many items at once is set per step (`atATime`, below).
- The blocks before run in order on Start (not on a run of failed or chosen items); a failure skips the ones
  after it (a pull that didn't come through), and the run goes on with the items it had. The ids of every
  source are the run's new items. With no step for each item, Start is the blocks before, then the ones at
  the end (unless one before failed). JSON with comments (`//`, `/* */`) and trailing commas, read with
  jsonc-parser.

## State, derived each time

For each item and step:

| status | when |
|---|---|
| `done` | the `done` file exists and is newer than any later failure in the run log |
| `stale` | done, but older than the previous step's `done` file (an earlier step was redone since) |
| `running` | the run log says started, not finished, and that run is still alive |
| `waiting` | the last attempt exited 75 |
| `failed` | the last attempt failed (after the `done` file's time, if any) |
| `todo` | none of the above |

An item is done when every step is done; otherwise its status is that of its first step that isn't (so an
item imported with only its last file, like old episodes added by hand, is still to do). Counts per step feed
the diagram.

An item can also be **set aside** (status `aside`): one not worth pursuing (a live that was deleted, a rerun
that isn't a new episode), by the user ("Set aside" in the window) or by its script (`gone()`,
docs/protocol.md). It stays in the list (filter "Set aside") with its reason, but leaves the counts (its red
leaves the boxes), the source's "N new", and every run that doesn't name it: Start, "failed", "unfinished".
A list of ids still runs it (it then shows as running, and set aside again after); "Bring back" ends it.

## Files the app writes in the project

All under `<project>/.workflow/` (the project's `.gitignore` gets a line):

- `settings.json`: the chosen settings. In the project, so a run from the timer or a terminal uses the same
  model as the window.
- `aside.json`: the items set aside, `{ "<id>": { "reason", "t", "by": "you" | "<step id>" } }`. In the
  project for the same reason: the evening timer leaves them alone too.
- `runs/<runId>.jsonl`: one line per event `{ t, item?, step, event: "start"|"done"|"waiting"|"failed"|"skipped", code?, ms?, error?, note?, outputs?, gone? }`, plus a first line describing the run (who started it, items, from-step, `afterFrom` for a run of the end steps alone, settings, and the end steps' Auto switches at its start, which it goes by to the end). The source's "done" event carries the ids it `found` (and its note); bookkeeping lines feed the run bar and the boxes: `_plan` (its items, and for Start `fresh`: those the source found that weren't items before, the summary's "new"), `_item` (an item left the run), `_also` (an end step asked for or taken back), `_chain` (it reached its end steps: where its chain starts, `from`), `_wait` (waiting for the end lock: "start", then "done" once it has it).
- `logs/<runId>/<item>.<step>.log` (after steps: `_.<step>.log`): the command's whole output.
- Two locks, `{ pid, runId, started, kind }`, whoever started the run (the window, a terminal, the timer): one
  run of each kind at a time per project (30 Nov 2026: episodes and a build can go at the same time, never
  two builds).
  - `run.lock`, the **items** lock: held by a run that takes items (Start, failed, unfinished, a list of ids,
    from/only) from its start. It keeps the old single lock's name, so a Workflow from before (a window not
    restarted yet) still sees such a run as busy; a `run.lock` without `kind` (written by that older
    version) holds both locks.
  - `end.lock`, the **end** lock: held by a run doing end steps. A run of the end steps alone (Run on an
    end box) takes only this one; an items run takes it when it reaches its end steps (and has one to do).
  - A lock whose pid is gone is stale: ignored, and replaced by the next run.

Kept: the last 50 runs and their logs (older ones deleted when a run starts).

## Runner (`src/runner.ts`)

- `run({ items: ids | "start" | "failed" | "unfinished", from?, only? })`, with the per-step limits and the
  after steps' switches from the settings.
  - `"start"` (the window's Start, the timer): run the source first, then its new items and every
    unfinished one, except those waiting with a retry time still ahead. Neither Start nor "failed" and
    "unfinished" take items set aside; a step that reported its item `gone` sets it aside once it ends
    (whatever its exit code), and the item goes no further.
  - Each item goes through the steps in order from `from` (default: its first step not `done`); `only`
    runs one step. An item stops at its first `waiting` or `failed`.
  - Every item sets off at once; each step's gate lets `atATime` through at a time, `pauseBetween` apart.
  - Then the after steps on Auto, in order, if at least one item went through the last step; a failed one
    skips the rest. Run on an end box runs only the after steps, from that one.
  - **Two runs at once** (the user, 30 Nov 2026): an items run and a run of the end steps alone can go
    together, never two of the same kind (the locks, above). So during a Build started with Run, Start
    begins its episodes at once. When an items run reaches its end steps and its chain does something, it
    takes the end lock; if the other run holds it, it **waits** (a `_wait` line; the run bar says "Waiting
    for Build to finish before its own end steps"), then runs its own chain: its episodes go in that next
    build, and two builds never overlap. Stopped while waiting, it skips its end steps. A second items run,
    or a second end run, is refused (busy), from the window as from the command line.
  - Run on an end box while this app's items run goes joins it instead: `RunHandle.alsoAfter` has
    that run also do the end step, and the Auto ones after it, once its items are through, even with its
    Auto off and even if no item finished (recorded as an `_also` line, event "done"; the box says "Runs
    after this batch"). Too late (the run is at that step or past it), or an items run from a terminal:
    busy (it does its own end steps). With no items run, during this app's run of the end steps alone, Run
    joins that one the same way, for a step it hasn't reached ("Next in this run").
  - **A run's chain** (`CurrentRun.chain`, src/state.ts): the end steps a run going does or will do, worked
    out from its run log by the runner's own rule (`chainOf`): where its chain starts (its `_chain` line once
    at its end steps; before that, predicted: from the first end step when an item may still go through the
    last step, else from the first one asked for), the steps asked for (`_also`, `afterFrom`), the switches
    it started with, and what it did already (a failure ends it). Chosen over having the runner write the
    whole plan: the steps asked for and taken back during the run change it, and the window shows it before
    the run gets there.
  - Cancel under "Runs after this batch" takes it back: `RunHandle.cancelAlso` (`POST /api/run/also/cancel
    {dir, step}`) removes it from the run's set, and an `_also` line with event "skipped" tells the window
    (the latest line for a step wins). Only before that end step has started: the runner reads the set as
    each end step comes up; after that, too late (409 `{tooLate}`). The step is then left to its Auto
    switch.
- Each command in its own process group (`detached`), so Stop kills it and whatever it started (codex,
  claude, yt-dlp). Stop right after a start still reaches it: a command not yet in its own group gets the
  signal by its pid, and one about to start when Stop came isn't started (or is ended at once).
- Used by the window (through the server) and by the command line (`node app/cli.ts run <folder>`: Start),
  which the project's schedule runs (below).

## Command line (`app/cli.ts`)

- `run <folder>` (Start), `--failed`, `--unfinished`, `--items a,b [--from s | --only s]`; `status <folder>`.
- `--notify`: at the end, a desktop notification (`notify-send --app-name=Workflow`) summing the run up in
  plain words (src/notify.ts, from the run log): the new items found, those done, each failure (item and
  step, the last line of its error), those waiting, and the end steps ("Then: Build and Publish done", or
  which failed). Urgency normal, critical when something failed. A run refused because another items run
  holds the lock (the window's Start was going) is not an error then: a "skipped: a run was already going"
  notification (low urgency) and exit 0. A workflow.json that doesn't load is a critical notification too.
- `--by timer`: started by the schedule. The run log says so (`by: "timer"`: the run bar says "from the
  evening timer", or "morning", by its start time; an item's attempts too), and it runs only if the project
  is trusted as it is now, in Workflow's data (`projects.json`): its commands run with nobody watching, so a
  workflow.json changed since it was trusted waits for the user to look (exit 4, a critical notification).
- The last line printed is the same summary (the timer's journal keeps it). Exit codes: 0 done (waiting
  items included), 1 something failed (an item, the source, an end step), 2 bad arguments or workflow.json,
  3 busy (without `--notify`), 4 not trusted (`--by timer`).

## Schedule (`src/schedule.ts`)

Start on its own at a time of day, on chosen days, with the window closed too (the user, 30 Nov 2026). It
replaces the timers projects installed for themselves (an install-timer script and a nightly
script): the same idea, in one place for every project.

- A **systemd user timer** per project, written by the server (never the page), in
  `~/.config/systemd/user/`:
  - `workflow-<slug>.service`: `Type=oneshot`, `WorkingDirectory=<project>`, `Environment=PATH=<the PATH
    Workflow runs with>` (so node, pnpm, claude, codex, yt-dlp are found as in the window's runs) and nothing
    else from the environment (but `WORKFLOW_DATA` when Workflow's data was moved: the trust check reads
    it), `ExecStart=<node> <checkout>/app/cli.ts run <project> --notify --by timer` (a package: `/bin/sh <data>/cli/run.sh run …`, src/cli-launcher.ts).
  - `workflow-<slug>.timer`: `OnCalendar=` from the days and time (`*-*-* 23:30:00` every day,
    `Mon,Wed,Fri *-*-* 07:05:00`), `Persistent=true` (the computer off at that time: it runs at the next
    start-up), `Unit=` the service, `WantedBy=timers.target`.
  - `<slug>`: the project's name in lower-case letters, digits and dashes (at most 40, "project" when
    nothing is left), then 8 hex digits of the folder's SHA-256: two projects with one name stay apart, and a
    renamed project's units are found by their hash (and replaced under the new name).
  - Both files open with comments saying Workflow made them, for which project, and to change the schedule
    in the window. Values are escaped for systemd (`%%`, `$$` on the command line, quotes); a line break in
    a name can't start a line of its own.
  - Turning it on: write both, `systemctl --user daemon-reload`, `enable --now` the timer, `restart` it (a
    changed time takes effect now). Off: `disable --now`, `clean --what=state` (the persistent timer's
    stamp in ~/.local/share/systemd/timers), delete both files, `daemon-reload`, `reset-failed`.
    A run going on is left to finish.
- **Which node, which CLI**: the first `node` on Workflow's PATH, as an absolute path, resolved when the
  schedule is saved (the same node the checkout runs with), and this checkout's `app/cli.ts`. A packaged app
  (not yet: below) will have to point the timer at its own CLI; until then, a build without `app/cli.ts`
  says scheduling isn't available.
- **Read back from the unit files**: on or off, days and time (its `OnCalendar`); nothing else is stored.
  The next run from `systemctl --user list-timers --output=json <timer>` (asked again every 30 s at most:
  the window's snapshot comes every second), else worked out from the days and time.
- **Trust first**: a project must be trusted before its schedule can be turned on (403 otherwise); turning
  it off always works. And each scheduled run checks again (Command line, above).
- Not Linux, or no answer from `systemctl --user`: scheduling isn't available, and the window says so.
- systemctl and the units' folder are passed in (`new Scheduler({ unitDir, systemctl, … })`): the tests
  use a temp folder and a fake systemctl; the routes without a scheduler (the other tests) say it isn't
  available, so no test reaches the user's systemd.

## Server and window

The electron-app-stack architecture: a guarded local HTTP server on 127.0.0.1 (in the main process: a small
app), the window talks to it over HTTP only, no preload. Electron-only actions (the folder picker) go
through the shell RPC channel.

API (all JSON, project = its folder path):

- `GET /api/layout`, `POST /api/layout {dock?, edit?, dir?, flowHeight?, sideWidth?}`: the window's layout
  (a size `null` forgets it; forgetting a project forgets its sizes).
- `GET /api/projects`: recent projects. `POST /api/projects/open {dir}`: reads its `workflow.json`.
- `GET /api/state?project=`: config, items with per-step status, counts, the runs going (`state.runs`: each
  with its `kind`, progress, chain, and what it waits for), which of them are this app's (`here`), and the
  schedule (`schedule`: available or why not, on, time, days, next, and the last scheduled run's summary).
- `GET /api/events?project=`: Server-Sent Events, `state` whenever something changed (the server checks the
  run log and the `done` files' times every second while a window listens).
- `GET /api/item?project=&id=`: the item's trail: each step's attempts (from the run logs), outputs (path,
  size, time).
- `GET /api/file?project=&id=&step=&output=`: an output's content (text, capped at 512 KB; JSON
  pretty-printed by the page). Only paths declared in `workflow.json`.
- `GET /api/log?project=&run=&id=&step=`: a step's log (`&from=<byte>`: only what came since).
- `POST /api/run {project, items, from?, only?}` (or `{afterFrom}`: the end steps from that one; during
  this app's items run, or with none its run of the end steps, it joins that run: `{added: true}`), `POST
  /api/run/also/cancel {dir, step}` (takes that back: `{cancelled: true}`, or 409 `{tooLate: true}`), and
  `POST /api/stop {dir, runId?}` (that run; without `runId`, every run going in the project).
- `POST /api/open {dir, step?}`: opens workflow.json (no step) or a step's script in the user's default app
  (src/shell.ts `openPath`, Electron's `shell.openPath`; outside Electron it answers `opened: false` and the
  window says so). Nothing else: an unknown step or one without a script is refused.
- `POST /api/aside {dir, ids, reason?}` and `POST /api/aside/undo {dir, ids}`: set aside, bring back.
- `GET/POST /api/settings?project=`.
- `POST /api/schedule {dir, on: true, time: "HH:MM", days: ["Mon", …]}` writes and enables the project's
  timer (a trusted project only: 403), `{dir, on: false}` removes it; `{schedule}` back, 409 `{why}` where
  scheduling isn't available.

**Trust**: `workflow.json` runs commands as the user, like an npm script. The first time a project is opened
(or when its `workflow.json` changed), the window lists its commands and asks before anything runs; the
hash of the trusted file is kept in the app's settings.

## The window

- Top bar: the window's own title bar (electron-app-stack), with only "Workflow" and the version. Nothing
  else of ours there (the user, 29 Nov 2026): it is for dragging the window and its buttons.
- **The diagram's heading**: the project's name, which opens the project menu (recent projects, Open
  folder…, New workflow in a folder…, Open workflow.json), Start beside it, and Edit / Locked at its right (the same for every workflow). Running a subset is in
  the items list: "Run these N" for a filter, "Run the N selected" for ticked ones.
- **The schedule** beside Start: a small button with a clock, "Off" or "Every day at 23:30 · next: today
  23:30" (accent colour when on, red when the last scheduled run failed; "Not here" and disabled where
  scheduling isn't available, its tooltip says why). It opens a popover (placed like the menus): the time
  (23:30 at first), the days (every day at first, a box per day), how the last scheduled run went (the
  words of its notification), and Turn on, or Save and Turn off. An untrusted project can't be turned on:
  it says to trust its workflow.json first.
- **Two panes** (the user, 1 Dec 2026, from docs/mockups/panes.html, after trying the flow as a column:
  "I could see everything with one glance" left to right, and the column scrolled away with the list):
  the **flow** on top, the whole width, scrolling on its own; under it (or beside it) the **lower pane**: the
  run bar and the items list, or what was clicked in the list's place, with "Back to the list". Between
  them a **divider** to drag (the flow's height, or the lower pane's width beside it; each kept per
  workflow, saved when the drag ends; a double-click: the flow at its own height, or the pane back to 40%).
  The first time a workflow opens, its flow takes its own height (at most two thirds).
- **Kept through a restart** (the user, 1 Dec 2026): the layout is in the app's data, `layout.json`
  (src/layout.ts), not the browser's storage, which follows the window's address and so its port, new at
  each launch. The dock and Edit/Locked are the window's; the two sizes are each workflow's.
- **Docking**: two small buttons at the top right of the lower pane put it beside the flow, on the right (the
  default), or below it (kept). Under 1100 px wide it stays below whatever was chosen.
- **The flow**: the blocks left to right on a dotted canvas, in the order a run takes them: Start (with the
  schedule's time when there is one; "Running" while a run goes), the blocks before the items, the **loop**
  (a teal dashed frame, "For each episode · N, one behind the other"), its steps numbered, the blocks
  after, "Run ends". Per-item blocks teal, once blocks purple (the tile in their heading: the step's
  number, or what a once block does). Between two blocks an arrow, the pile of items waiting their turn for
  the next step under it. Three groups wrap as wholes when they fit (the start and the blocks before, the
  loop, the blocks after), the loop's steps among themselves when it is wider than the pane; **where it
  wraps, the line turns down** from the block at the end of one line into the next line's first block
  (from or to the loop's frame between the loop and a block outside it; drawTurns, measured again
  whenever the flow's width changes). Settings with no block are in the heading, beside the schedule.
- **A box**: its name and kind, its ⓘ (the hint in full first, then the explanation), its script button
  ("Open the script", when the block runs a file of the project), its hint or else its command; a step's
  bar of where its items stand and its counts (a click filters the list), its settings right on it (the user
  preferred fields on the boxes to a summary behind a click, 29 Nov 2026).
- **Boxes show how they stand as colour**, not only a pill (CSS variables and color-mix, light and dark):
  - a step's box has a thin bar across its top, split in proportion by its counts (done green, out of date
    purple, running teal, waiting amber, failed red, to do grey); when every item is done there, the whole
    box is tinted green;
  - a box that runs once (the source, an end step) is tinted in the colour of its last result (done green,
    failed red, waiting amber); running keeps the teal glow; never run, or an end step with Auto off: plain.
    Its last error shows on one line ("failed: stopped", the whole text as a tooltip and on its page).
- **A source's box** shows its last result: its note (when its command reported one) and "N new", the ids
  the sources found then (minus those set aside), a link that filters the list to them (removable like the
  others).
- **The end steps** (commit, build, publish) are boxes like the others, after the loop. The only
  differences, one
  switch, one button and one status line, each with a fixed wording (the user, 29 Nov 2026: a label that
  flipped with the state, a button that changed name and a third "queued" wording were confusing):
  - **Auto**, a small toggle switch (its tooltip: on, it runs at the end of every run in which items went
    through the last step; off, only when you press Run);
  - **Run**: with no run going, runs it now (and the Auto ones after it); during this app's run, asks that
    run to do it after its items, and the box then says **"Runs after this batch"** with **Cancel**
    (Runner, above). A run from a terminal or the timer can't be asked: Run is disabled, its tooltip says
    why. During a run of the end steps alone, Start and the item buttons stay enabled (two runs at once,
    above).
- **The runs' chains on the end boxes** (the user, 30 Nov 2026): while a run does (or will do) end steps,
  the boxes in its chain (src/state.ts, above) are never dimmed nor "Won't run", the arrows into them are
  solid, and those still to come say **"Next in this run"** (a box running now for one run and still to
  come for the other: "Again after this, for the other run"); the ones it skips keep their normal look.
  The automatic-chain cues (dimmed, "Won't run: X is off", dashed ⇢) are only for end steps no run is
  going to do. **Its path** is drawn in the accent colour: the lines between two end steps one after the
  other in a run's chain, and the line into the first end box when an items run's chain starts there.
  Colour only, no animation (beyond the dots that already fly).
- **Items** list: id, title, a dot per step, the last error or note (cut short before the title is, and no
  "2 min ago" column on a narrow content: no row wider than the content); filters (all, unfinished, failed,
  waiting, running, out of date, set aside with its count, and a box's count or the source's "new"),
  multi-select for "Run the N selected" and "Set aside".
- **What was clicked** (an item's row, a box's Log, Live or a running chip in the run bar, a block)
  opens in the lower pane, in the list's place, from its top: the flow above never narrows (the user, 1 Dec
  2026: the panel on the right "squeezes the other menus"). "Back to the list" or Escape brings the list
  back. Its heading stays in sight as the pane scrolls; its fields at most 920 px wide.
  - Focus: it moves into what opened when it opens (not when it only changes what it shows, so Tab and
    Enter can go row to row), and back to what opened it when it closes (found again by a `data-key`: the
    list and the boxes are redrawn meanwhile). Rows are reachable with Tab and open with Enter or Space;
    the list keeps the focus on the same row across its live redraws.
  - Motion: the dots fly over the whole window from the boxes' measured places, along the arrow to the
    next box, or down the turning line to the next line. A dot flies only between boxes in sight (not
    scrolled away), and dots in flight go when the panes change size (their boxes moved).
- **An item, opened**: the trail, step by step: status, when, how long, its outputs shown
  inline (JSON pretty-printed, text as is), buttons Run from here / Only this step. Where the item stopped
  (failed or waiting), a "What now?" row: Run from here (or "Run again from <step>" when the step says
  `retryFrom`), Set aside (an optional reason, asked inline), and its log. A set-aside item shows its reason,
  who set it aside and when, and Bring back.
- **Logs open inline**, under their step in the item's trail (no drawer over the window, the user's choice): a
  scrollable block like a terminal (a carriage return rewrites the line, colour codes dropped, it stays at
  the bottom unless scrolled up), following a running step every 0.7 s and stopping when it ends, or the
  whole log of a finished attempt. A block run once (a source, an end step) has one page, always the same:
  its settings, Try, then **Last run** (how it went, when, its whole error, its log, moving to a new run of it
  and following it). Its box's Log and its chip in the run bar open that page at the log (before 1 Dec
  2026 a separate log view, which sometimes showed on the page and sometimes not: the user found it
  confusing). Every log has **Copy** (what it shows: its last 5000 lines when it is longer, and it says so).
- While a run goes: a bar with progress (items done / total), what is running now (Live opens that item and
  its running step's log in the lower pane), and Stop. With two runs, two parts, the items run first, each
  with its own Stop (that run only; quitting stops both). A run of the end steps alone says its chain and
  where it is ("Commit → Build → Publish · step 2 of 3", with the running step's own progress on its row);
  an items run at its end steps says the same after its items' progress, or "Waiting for Build to finish
  before its own end steps". While an end run builds and an items run's episodes go, the items run's part
  says "These episodes go in the next build".
- The diagram is drawn again only when something it shows changed: during a run the snapshot changes every
  second (each new output line), and a box redrawn under the pointer swallowed clicks.

## Editing in the window (`src/edit.ts`)

Agreed with the user on 30 Nov – 1 Dec 2026, after a wizard was turned down ("I just want the user to create
blocks"): blocks are created and changed in place, in the flow. docs/mockups/blocks-editor.html is the
mockup it came from.

- **Edit / Locked** at the right of the heading (kept for the next time, for the window): Locked only runs; Edit
  shows a ＋ on every line between two blocks, a handle and a pen and a bin on each box. Nothing can change
  while a run goes (it works from the workflow.json it started with): the flow says so. A block clicked in
  Locked, or during a run, opens its page read-only, saying why (the user, 1 Dec 2026).
- **＋ on a line** adds a block right there, typed in place: its name and its command (and, before the loop,
  "Its output lines are new items"); Enter adds it, Escape cancels. Where it is says what it is: in the loop
  a step for each item, outside it a block run once, before or after the items. It then opens in the
  lower pane for the rest.
- **A box clicked** (or its pen) opens in the lower pane (read-only in Locked or during a run; Try stays): its name; **Runs**: For each item / Once per run
  (switching moves it to the other side of the loop: the first step goes before it, any other after); a
  source's switch; its command; a step's done file and retry; under "Description, hint, pause" the rest;
  **Try**: a step on one item (only that step), a block before alone (a run of just it: what a source finds
  is recorded, not run), an end block with its Run; a step's try log follows right under it, a once block's run shows in its Last
  run. Each field is saved
  when left.
- **Dragged** by its box to another line: moved there; across the loop's edge it changes kind (its fields
  that don't apply there go: a step's done file in a block run once). A source stays before the loop.
- **The bin** deletes it, with **Undo** in the toast (it puts the block back as it was, every field).
- Every change is one request (`POST /api/edit`: add, set, move, remove), made to the version of workflow.json
  the window shows (a file changed meanwhile: refused, look again), applied to the file's text with
  jsonc-parser (its comments, order and spacing stay; the blocks next to a change may be reformatted), checked
  like any workflow.json (a change that would leave it broken is refused, with why), and written whole. What
  referred to a block that moved or went is dropped rather than refused: a retry from a step no longer
  before it, a setting shown on a block that is gone. A new block's id comes from its name ("Build site" →
  `build-site`) and stays when the name changes (the run log and settings refer to it).
- **Trust**: a change made in the window is the user's own: a trusted project stays trusted with its new
  commands. A project not trusted yet stays so.
- **A folder without workflow.json** (Open folder…, or New workflow in a folder…): "Create a workflow here"
  writes one with its name and no blocks, trusted (nothing in it runs), and opens it in Edit, on an empty
  loop with "Add the first step".

English strings, kept as keyed objects in one place (`app/ui/strings.ts`), ready for .po translations later
(node-ts-stack translations) if the app gets other users.

## Packages (2 Dec 2026)

Released on GitHub (sigmaSd/workflow) for Linux, Windows and macOS, with updates (docs/packaging.md). A
package's schedule can't run a checkout's `app/cli.ts` with the system's node: it runs its own command line
(`dist/app/cli.mjs`, unpacked from app.asar) with Electron as Node, through a launcher the app writes in its
data folder at each start (`src/cli-launcher.ts`: the AppImage moves at each launch and may be renamed by an
update). On Windows the steps run in `cmd.exe`; a workflow.json written with sh commands is for Linux and
macOS.

## Not done yet (on purpose)

- Editing settings, outputs, item titles and `items` in the window (they are edited in workflow.json).
- A schedule on other systems than Linux with systemd (Windows Task Scheduler, macOS launchd).
