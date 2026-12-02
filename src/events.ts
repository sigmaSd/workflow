// The optional API between a step's command and Workflow (docs/protocol.md). Workflow tells the command
// where it is through environment variables (WORKFLOW_ITEM, WORKFLOW_STEP…) and gives it a file to report to
// (WORKFLOW_EVENTS): one JSON object per line, written by the helper in sdk/workflow.ts or by hand.
//   {"type":"progress","done":944,"total":1647,"label":"embedding"}
//   {"type":"note","text":"26 Q&As"}
//   {"type":"waiting","reason":"YouTube is limiting requests","retryAfter":1795950000000}
//   {"type":"output","label":"Saved notes","file":"data/episodes/abc.json"}
//   {"type":"gone","reason":"the live was deleted"}
// A command that writes nothing there still works: exit codes, printed lines and declared outputs cover it.

import { readFileSync } from "node:fs";
import { isAbsolute, normalize, relative, resolve, sep } from "node:path";
import { logFile } from "./runlog.ts";

export type Reported = {
  progress: { done: number; total: number; label: string } | null;
  /** The latest short result ("26 Q&As"), shown next to the step. */
  note: string | null;
  /** Why it is waiting, and when it is worth trying again (ms since 1970), if the command said. */
  waiting: { reason: string; retryAfter: number | null } | null;
  /** Files the command pointed at, relative to the project (only ones inside it). */
  outputs: { label: string; file: string }[];
  /**
   * The item isn't worth pursuing (the video was deleted, it isn't an episode after all): once the step ends,
   * whatever its exit code, the runner sets the item aside with this reason (aside.ts).
   */
  gone: { reason: string } | null;
};

export function eventsFile(dir: string, runId: string, item: string | undefined, step: string): string {
  return logFile(dir, runId, item, step).replace(/\.log$/, ".events.jsonl");
}

/** The environment a command gets from Workflow (on top of the app's and the settings'). */
export function workflowEnv(
  dir: string,
  runId: string,
  item: string | undefined,
  step: string,
): Record<string, string> {
  return {
    WORKFLOW: "1",
    WORKFLOW_PROJECT: dir,
    WORKFLOW_RUN: runId,
    WORKFLOW_STEP: step,
    WORKFLOW_ITEM: item ?? "",
    WORKFLOW_EVENTS: eventsFile(dir, runId, item, step),
  };
}

const NOTE_MAX = 200;
const REASON_MAX = 500;

/** What a command reported so far (each kind: the latest one wins; outputs: the latest per label). */
export function readReported(file: string, projectDir: string): Reported {
  const out: Reported = { progress: null, note: null, waiting: null, outputs: [], gone: null };
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return out; // nothing reported (most commands): fine
  }
  const outputs = new Map<string, string>();
  for (const line of text.split("\n")) {
    let e: Record<string, unknown>;
    try {
      e = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue; // empty or half-written line
    }
    if (e.type === "progress" && isCount(e.done) && isCount(e.total) && e.total > 0 && e.done <= e.total)
      out.progress = {
        done: e.done,
        total: e.total,
        label: typeof e.label === "string" ? e.label.slice(0, 80) : "",
      };
    else if (e.type === "note" && typeof e.text === "string") out.note = e.text.slice(0, NOTE_MAX);
    else if (e.type === "waiting" && typeof e.reason === "string")
      out.waiting = {
        reason: e.reason.slice(0, REASON_MAX),
        retryAfter: typeof e.retryAfter === "number" && Number.isFinite(e.retryAfter) ? e.retryAfter : null,
      };
    else if (e.type === "gone" && typeof e.reason === "string")
      out.gone = { reason: e.reason.slice(0, REASON_MAX) };
    else if (e.type === "output" && typeof e.label === "string" && typeof e.file === "string") {
      const file = insideProject(projectDir, e.file);
      if (file) outputs.set(e.label.slice(0, 80), file);
    }
  }
  out.outputs = [...outputs].map(([label, file]) => ({ label, file }));
  return out;
}

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;

/** A path the command reported, relative to the project, or null when it points outside it. */
export function insideProject(projectDir: string, path: string): string | null {
  const abs = isAbsolute(path) ? normalize(path) : resolve(projectDir, path);
  const rel = relative(projectDir, abs);
  if (!rel || rel.startsWith("..") || isAbsolute(rel) || rel.split(sep).includes("..")) return null;
  return rel.split(sep).join("/"); // as workflow.json writes paths, on Windows too
}
