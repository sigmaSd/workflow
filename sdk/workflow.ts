// Workflow's optional API for a step's script (docs/protocol.md in the Workflow repository). Copy this one
// file into your project; it has no dependencies and needs Node 24 (type stripping) or any TypeScript setup.
//
//   import { gone, item, note, output, progress, waiting, WAIT } from "./workflow.ts";
//   progress(16, 1647, "embedding");
//   note("26 Q&As");
//   output("Saved notes", `data/episodes/${item}.json`);
//   waiting("YouTube is limiting requests", { retryAfterSeconds: 3 * 3600 }); process.exit(WAIT);
//   gone("the live was deleted"); process.exit(0);
//
// Under Workflow (WORKFLOW_EVENTS is set), each call appends one JSON line to that file, which the window
// reads: an exact progress bar, a short result next to the step, when to retry, files to show, an item to set
// aside. Anywhere else (a terminal, a timer, another tool), the same calls print a readable line on stderr
// instead, so the script behaves the same with or without Workflow.

import { appendFileSync } from "node:fs";

const events = process.env.WORKFLOW_EVENTS || "";

/** True when the script runs as a step of Workflow. */
export const inWorkflow = events !== "";
/** The item this step runs for ("" outside Workflow or for steps that run once per run). */
export const item = process.env.WORKFLOW_ITEM ?? "";
/** The step's id in workflow.json, and the run's id ("" outside Workflow). */
export const step = process.env.WORKFLOW_STEP ?? "";
export const run = process.env.WORKFLOW_RUN ?? "";
/** Exit code meaning "not ready yet, try again later": Workflow shows the item as waiting, not failed. */
export const WAIT = 75;

function emit(event: Record<string, unknown>, readable: string): void {
  if (!inWorkflow) {
    process.stderr.write(`${readable}\n`);
    return;
  }
  try {
    appendFileSync(events, `${JSON.stringify({ t: Date.now(), ...event })}\n`);
  } catch {
    process.stderr.write(`${readable}\n`); // the file went away: still say it
  }
}

let lastProgress = 0;

/** How far the work is: an exact progress bar in Workflow. Called often is fine (at most 4 a second are kept). */
export function progress(done: number, total: number, label = ""): void {
  const now = Date.now();
  if (done < total && now - lastProgress < 250) return;
  lastProgress = now;
  emit({ type: "progress", done, total, label }, `${label ? `${label}: ` : ""}${done}/${total}`);
}

/** A short result, shown next to the step and the item ("26 Q&As", "48 min, subtitles found"). */
export function note(text: string): void {
  emit({ type: "note", text }, text);
}

/**
 * Why the step can't go on yet. Then exit with WAIT (75): Workflow shows the item as waiting with this
 * reason, and when it is worth trying again if you say.
 */
export function waiting(reason: string, opts: { retryAfterSeconds?: number } = {}): void {
  const retryAfter = opts.retryAfterSeconds ? Date.now() + opts.retryAfterSeconds * 1000 : undefined;
  const when = retryAfter ? ` (try again after ${new Date(retryAfter).toLocaleTimeString()})` : "";
  emit({ type: "waiting", reason, retryAfter }, `waiting: ${reason}${when}`);
}

/** A file this step wrote that is worth looking at (a path inside the project), shown in the item's trail. */
export function output(label: string, file: string): void {
  emit({ type: "output", label, file }, `${label}: ${file}`);
}

/**
 * This item isn't worth pursuing (the video was deleted, it isn't an episode after all). Once the step ends,
 * whatever its exit code, Workflow sets the item aside with this reason: it stops counting as failed or to
 * do, and Start leaves it alone until the user brings it back.
 */
export function gone(reason: string): void {
  emit({ type: "gone", reason }, `gone: ${reason}`);
}
