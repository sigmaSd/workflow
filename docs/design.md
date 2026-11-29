# Workflow: design

Workflow is a desktop app (Electron, the user's stack: node-ts-stack + electron-app-stack) that shows a
project's pipeline live and lets you drive it: which items are at which step, what each step produced, what
failed and why, and buttons to run, retry or redo. It is general: a project describes its pipeline in a
`workflow.json` at its root. The first project is islamqa (`~/dev/islamqa`), whose episodes go
find → fetch → prepare → extract → check, then build → deploy.

Decided with the user (29 Nov 2026):

- Its own project and folder, the user's Electron stack.
- Watch + control, not a drag-and-drop editor: the pipeline's shape lives in `workflow.json` (rarely
  changes); what does change (model, reasoning effort, how many at once, publish or not) is settings shown
  on the diagram's boxes.
- No n8n or other workflow engine: steps are the project's own commands, run on this computer.

## Words

- **Item**: one thing that goes through the pipeline (an islamqa episode). Identified by an `id` that is safe
  in a file name (`[A-Za-z0-9_-]+`).
- **Step**: a command run once per item (`fetch`, `extract`…), in order.
- **After step**: a command run once per run, after the items (`build`, `deploy`), only if an item step
  succeeded in that run.
- **Find**: a command that prints new item ids; how items enter the pipeline.
- **Run**: one execution: some items, from some step, then the after steps.

## `workflow.json`

```jsonc
{
  "name": "islamqa",
  "item": {
    "noun": ["episode", "episodes"],
    // optional: a title shown next to the id, read from a JSON file the steps write
    "title": { "file": "work/{id}/meta.json", "field": "title" }
  },
  // existing items: every id matching one of these paths ({id} = one path segment)
  "items": ["data/episodes/{id}.json", "work/{id}/meta.json"],
  // the source: prints new item ids, one per line (optionally "id<TAB>title"); the first box, named by its
  // "label" (and "hint", "about"); Start runs it first
  "find": { "run": "node pipeline/find.ts --ids" },
  "steps": [
    {
      "id": "fetch", "label": "Fetch", "hint": "Arabic subtitles",
      "run": "node pipeline/fetch.ts {id}",
      "done": "work/{id}/meta.json",             // exists = this step is done for the item
      "outputs": [{ "label": "Details", "file": "work/{id}/meta.json" }]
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

- Commands run with `sh -c` in the project folder; `{id}` is replaced by the item id (already validated, so
  no quoting issue). The environment is the app's, plus the chosen settings' `env`, plus Workflow's own
  (`WORKFLOW_ITEM`…, docs/protocol.md: the optional API a script can use to report progress, a note, a
  retry time, files).
- Each step may say `"atATime": 1` (how many items at that step at once; absent or null: no limit) and
  `"pauseBetween": 5` (seconds between two starts). The window shows the limit on the step's box and can
  change it. Items flow like an assembly line: one at Extract while the next is at Fetch.
- **Exit codes**: 0 = done; **75** (`EX_TEMPFAIL`) = waiting: not an error, try again later (islamqa: the live
  isn't finished, or YouTube has no subtitles yet); anything else = failed. The last lines of the step's
  output become the error shown.
- `done` paths decide what is done, not the run log: work done outside the app (the evening timer, a
  terminal) shows up too.
- Every after step has an on/off switch in the window (`on` in workflow.json is its default): on, it follows
  a run in which an item went through the last step; off, it waits for "Run now" on its box (which runs it
  and the ticked ones after it), e.g. build and publish once, after a long batch.
- A step may say `"retryFrom": "<earlier step>"`: when it failed, a retry starts there (a check of a model's
  reply fails the same way until the reply is made again).
- Setting kinds: `choices` (each sets env vars), `number` (`{ "env": "X", "min", "max" }`), `toggle`,
  `text`. How many items at once is set per step (`atATime`, below).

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
item imported with only its last file, like islamqa's old episodes, is still to do). Counts per step feed
the diagram.

## Files the app writes in the project

All under `<project>/.workflow/` (the project's `.gitignore` gets a line):

- `settings.json`: the chosen settings. In the project, so a run from the timer or a terminal uses the same
  model as the window.
- `runs/<runId>.jsonl`: one line per event `{ t, item?, step, event: "start"|"done"|"waiting"|"failed"|"skipped", code?, ms?, error? }`, plus a first line describing the run (who started it, items, from-step, settings).
- `logs/<runId>/<item>.<step>.log` (after steps: `_.<step>.log`): the command's whole output.
- `run.lock`: `{ pid, runId, started }` while a run is going: one run at a time per project, whoever
  started it; a lock whose pid is gone is stale and removed.

Kept: the last 50 runs and their logs (older ones deleted when a run starts).

## Runner (`src/runner.ts`)

- `run({ items: ids | "start" | "failed" | "unfinished", from?, only? })`, with the per-step limits and the
  after steps' switches from the settings.
  - `"start"` (the window's Start, the timer): run the source first, then its new items and every
    unfinished one, except those waiting with a retry time still ahead.
  - Each item goes through the steps in order from `from` (default: its first step not `done`); `only`
    runs one step. An item stops at its first `waiting` or `failed`.
  - Every item sets off at once; each step's gate lets `atATime` through at a time, `pauseBetween` apart.
  - Then the after steps that are switched on, in order, if at least one item went through the last step;
    a failed one skips the rest. "Run now" on an end box runs only the after steps, from that one.
- Each command in its own process group (`detached`), so Stop kills it and whatever it started (codex,
  claude, yt-dlp).
- Used by the window (through the server) and by the command line (`workflow run <folder>`: Start), which
  the evening timer can call instead of a shell script.

## Server and window

The electron-app-stack architecture: a guarded local HTTP server on 127.0.0.1 (in the main process: a small
app), the window talks to it over HTTP only, no preload. Electron-only actions (the folder picker) go
through the shell RPC channel.

API (all JSON, project = its folder path):

- `GET /api/projects`: recent projects. `POST /api/projects/open {dir}`: reads its `workflow.json`.
- `GET /api/state?project=`: config, items with per-step status, counts, the current run.
- `GET /api/events?project=`: Server-Sent Events, `state` whenever something changed (the server checks the
  run log and the `done` files' times every second while a window listens).
- `GET /api/item?project=&id=`: the item's trail: each step's attempts (from the run logs), outputs (path,
  size, time).
- `GET /api/file?project=&id=&step=&output=`: an output's content (text, capped at 512 KB; JSON
  pretty-printed by the page). Only paths declared in `workflow.json`.
- `GET /api/log?project=&run=&id=&step=`: a step's log.
- `POST /api/run {project, items, from?, only?}` and `POST /api/stop {project}`.
- `GET/POST /api/settings?project=`.

**Trust**: `workflow.json` runs commands as the user, like an npm script. The first time a project is opened
(or when its `workflow.json` changed), the window lists its commands and asks before anything runs; the
hash of the trusted file is kept in the app's settings.

## The window

- Top bar (our own title bar): "Workflow" + version, the project (menu: recent, Open folder…), ▶ Start (the same for every workflow),
  Stop. Running a subset is in the items list: "Run these N" for a filter, "Run the N selected" for ticked ones.
- **The diagram**: one box per step with its counts (done, running, waiting, failed, to do), arrows between;
  the after steps past a divider, Publish with its switch. Clicking a count filters the list; a box's gear
  opens the settings for that step.
- **Items** list: id, title, a dot per step, the last error; filter (all, failed, waiting, running,
  unfinished), multi-select for Run selected / Redo from step….
- **Item panel**: the trail, step by step: status, when, how long, the command's log, its outputs shown
  inline (JSON pretty-printed, text as is), buttons Run from here / Run only this.
- While a run goes: a bar with progress (items done / total), what is running now, Stop.

English strings, kept as keyed objects in one place (`app/ui/strings.ts`), ready for .po translations later
(node-ts-stack translations) if the app gets other users.

## Not done yet (on purpose)

- Packaging/updates/release (builder.yml, release workflow): when the user wants to install it, not for a
  first version run from the checkout.
- Drag-and-drop editing of the pipeline.
- Scheduling inside the app: the systemd timer stays the scheduler and can call `workflow run`.
