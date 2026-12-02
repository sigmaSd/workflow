# Workflow and a step's script

A step in `workflow.json` is any command. It works with Workflow without knowing about it, through plain
conventions. A script that wants to say more can use an optional API; it then still runs the same way
anywhere else (a terminal, a timer, another tool).

## What every command already gets (no changes needed)

| | |
|---|---|
| **Input** | `{id}` in the command is replaced by the item's id; the settings chosen in the window arrive as environment variables (`workflow.json` → `settings`) |
| **Where** | it runs with `sh -c` in the project folder, in its own process group (Stop ends it and whatever it started); on Windows with `cmd.exe`, its whole process tree ended by Stop |
| **Progress** | everything it prints goes to its log, followed live in the window; its latest line shows in the run bar, and when that line holds a count (`944/1647`), a progress bar |
| **Result** | the exit code: `0` done, `75` waiting (not ready yet: tried again later, not an error), anything else failed; the last lines it printed become the error shown |
| **Files** | the step's `done` file says it is done (whoever ran it); its declared `outputs` are shown in the item's trail |

**Write the `done` file last** (or write it under another name and rename it at the end). Workflow trusts it:
if the step is interrupted after writing it, the step looks done although its work isn't. If the file is
deleted later, the step is to do again.

`PYTHONUNBUFFERED=1` is set, so Python tools print each line as it comes rather than at the end.

## The optional API

### Input: environment variables

| Variable | Value |
|---|---|
| `WORKFLOW` | `1` when run by Workflow |
| `WORKFLOW_PROJECT` | the project folder |
| `WORKFLOW_ITEM` | the item's id (empty for steps run once per run) |
| `WORKFLOW_STEP` | the step's id |
| `WORKFLOW_RUN` | the run's id |
| `WORKFLOW_EVENTS` | a file to report to (below) |

With these, a command doesn't even need `{id}`: `"run": "node pipeline/fetch.ts"` can read `WORKFLOW_ITEM`.

### Output: one JSON object per line in `$WORKFLOW_EVENTS`

```jsonl
{"type":"progress","done":944,"total":1647,"label":"embedding"}
{"type":"note","text":"26 Q&As"}
{"type":"waiting","reason":"YouTube is limiting requests","retryAfter":1795950000000}
{"type":"output","label":"Saved notes","file":"data/episodes/abc.json"}
{"type":"gone","reason":"the live was deleted"}
```

| Type | Fields | In the window |
|---|---|---|
| `progress` | `done`, `total` (whole numbers), `label` | an exact progress bar in the run bar (instead of one guessed from the printed line) |
| `note` | `text` (up to 200 characters) | next to the step in the item's trail, and next to the item in the list (its latest step's note); the source's (find) and the end steps' on their box |
| `waiting` | `reason`, `retryAfter` (ms since 1970, optional) | then exit 75: the item shows as waiting with this reason instead of the log's last lines, and when to try again |
| `output` | `label`, `file` (inside the project) | the file in the item's trail, under the declared outputs; a path outside the project is ignored |
| `gone` | `reason` | the item isn't worth pursuing (deleted at the source, not what it seemed): once the step ends, whatever its exit code, Workflow sets it aside with this reason and it goes no further. It stops counting on the boxes and Start leaves it alone, until the user brings it back |

For each type the latest line wins (outputs: the latest per label). Lines that aren't JSON are skipped, so a
half-written line never breaks anything. Writing nothing is fine.

### The helper: `sdk/workflow.ts`

Copy it into your project (one file, no dependencies, Node 24):

```ts
import { gone, item, note, output, progress, waiting, WAIT } from "./workflow.ts";

progress(16, 1647, "embedding");                  // as often as you like: at most 4 a second are written
note("26 Q&As");
output("Saved notes", `data/episodes/${item}.json`);
waiting("YouTube is limiting requests", { retryAfterSeconds: 3 * 3600 });
process.exit(WAIT);
// or: this one isn't worth pursuing (the exit code doesn't matter then)
gone("the live was deleted");
```

Outside Workflow (no `WORKFLOW_EVENTS`), the same calls print a readable line on stderr instead (`embedding:
16/1647`, `waiting: …`, `gone: …`), and stdout stays the script's own. Any language can do the same: append a JSON line
to the file named in `WORKFLOW_EVENTS` when it is set.
