// Items set aside: ones the user (or a step's script, through `gone()` in sdk/workflow.ts) decided not to
// pursue, kept in <project>/.workflow/aside.json as { "<id>": { reason, t, by } }. A set-aside item stays in
// the list (filter "Set aside") but no longer counts on the boxes and isn't taken by Start or by "failed" and
// "unfinished" runs, so a lost cause stops showing red forever; naming it explicitly still runs it, and
// "Bring back" removes its entry. In the project like settings.json, so the evening timer skips it too.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ID_RE } from "./config.ts";
import { workDir } from "./runlog.ts";

export type Aside = {
  reason: string;
  /** When it was set aside (ms since 1970). */
  t: number;
  /** "you" (the window), or the id of the step whose command reported it gone. */
  by: string;
};

/** Long enough for a sentence or two; the list shows it next to the item. */
export const ASIDE_REASON_MAX = 500;

const asideFile = (dir: string) => join(workDir(dir), "aside.json");

export function readAside(dir: string): Record<string, Aside> {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(asideFile(dir), "utf8"));
  } catch {
    return {}; // none set aside yet, or an unreadable file: then nothing is (rather than refuse to show)
  }
  const out: Record<string, Aside> = {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return out;
  for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!ID_RE.test(id) || typeof v !== "object" || v === null) continue;
    const a = v as Record<string, unknown>;
    out[id] = {
      reason: typeof a.reason === "string" ? a.reason.slice(0, ASIDE_REASON_MAX) : "",
      t: typeof a.t === "number" ? a.t : 0,
      by: typeof a.by === "string" ? a.by : "you",
    };
  }
  return out;
}

/** Sets these items aside (again: a new reason replaces the old one). */
export function setAside(dir: string, ids: string[], reason: string, by: string): void {
  const all = readAside(dir);
  const t = Date.now();
  for (const id of ids)
    if (ID_RE.test(id)) all[id] = { reason: reason.trim().slice(0, ASIDE_REASON_MAX), t, by };
  write(dir, all);
}

/** Brings these items back into the pipeline. */
export function bringBack(dir: string, ids: string[]): void {
  const all = readAside(dir);
  for (const id of ids) delete all[id];
  write(dir, all);
}

// written whole and renamed into place: the window and a run (another process, the timer) may both write it,
// and a reader never sees half a file
function write(dir: string, all: Record<string, Aside>): void {
  mkdirSync(workDir(dir), { recursive: true });
  const tmp = `${asideFile(dir)}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(all, null, 2)}\n`);
  renameSync(tmp, asideFile(dir));
}
