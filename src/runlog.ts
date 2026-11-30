// What the app keeps in a project's .workflow/ folder (docs/design.md, "Files the app writes"):
//   runs/<runId>.jsonl          one line per event; the first line describes the run
//   logs/<runId>/<item>.<step>.log   a command's whole output ("_" for find and after steps)
//   run.lock, end.lock          who is running now: one run taking items and one doing the end steps at a time
//                               per project, window or terminal (takeLock)
//   settings.json               the chosen settings, so the evening timer uses the window's choices
// state.ts reads these; runner.ts writes them.

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

export type RunInfo = {
  type: "run";
  runId: string;
  started: number;
  /** "window", "terminal" (the command line) or "timer" (the schedule's runs, `--by timer`; "terminal" before 30 Nov 2026). */
  by: string;
  items: string[] | "start" | "failed" | "unfinished";
  from: string | null;
  only: string | null;
  /** The settings' environment variables used for this run. */
  env: Record<string, string>;
  /** A run of the end steps alone (Run on an end box): the one it starts from. Absent before 30 Nov 2026. */
  afterFrom?: string | null;
  /**
   * The end steps' Auto switches when it started: the run goes by these to the end (state.ts shows its chain
   * from them). Absent before 30 Nov 2026: the current settings stand in.
   */
  after?: Record<string, boolean>;
};

export type Outcome = "done" | "waiting" | "failed" | "skipped";

export type RunEvent = {
  t: number;
  /** Absent for find and after steps. */
  item?: string;
  step: string;
  event: "start" | Outcome;
  code?: number;
  ms?: number;
  error?: string;
  /** Find's result: the ids (and titles) it printed. */
  found?: { id: string; title: string }[];
  /** On the "_plan" event: the items this run goes through, once known. */
  plan?: string[];
  /** On the "_plan" event of a Start: the ids the source found that weren't items before (the summary's "new"). */
  fresh?: string[];
  /** What the command reported through the optional API (events.ts): its short result, when to retry, files. */
  note?: string;
  retryAfter?: number;
  outputs?: { label: string; file: string }[];
  /** The command reported the item gone (and it was set aside): why. */
  gone?: string;
  /** On an "_also" event: the end step asked for (or taken back). */
  after?: string;
  /** On a "_chain" event: the end step its chain starts from (absent: it does none). */
  from?: string;
};

/**
 * Bookkeeping steps, not real ones: "_plan" (the run's items, once known), "_item" (an item left the
 * run: its outcome is the event) and "_also" (below). They give the window its progress bar.
 */
export const PLAN = "_plan";
export const ITEM_END = "_item";
/**
 * An end step asked for during the run (Run, RunHandle.alsoAfter): which, in `after`. Its event is "done" when
 * asked for, "skipped" when taken back (Cancel, RunHandle.cancelAlso); the latest line for a step wins.
 */
export const ALSO_AFTER = "_also";
/**
 * The run has reached its end steps and knows where its chain starts ("from"; absent: it does none). Before
 * this line, state.ts predicts it.
 */
export const CHAIN = "_chain";
/**
 * An items run at its end steps while another run holds the end lock: "start" when it begins waiting, "done"
 * when it has the lock, "skipped" when it was stopped meanwhile.
 */
export const WAIT_END = "_wait";

export type Run = { info: RunInfo; events: RunEvent[]; ended: number | null };

/**
 * Two locks per project (docs/design.md, "Files the app writes"): "items" for a run that takes items (Start,
 * failed, a list of ids), "end" for a run doing the end steps. A run of end steps alone takes only the end
 * lock, so episodes can go while a build runs; an items run takes the end lock too once it reaches its end
 * steps, waiting for it if needed: two builds never overlap.
 */
export type LockKind = "items" | "end";

/** `kind` is absent in a run.lock written before 30 Nov 2026: one lock for the whole run (it holds both). */
export type Lock = { pid: number; runId: string; started: number; kind?: LockKind };

/** How many runs (and their logs) are kept: older ones go when a new run starts. */
export const KEEP_RUNS = 50;

export const workDir = (dir: string) => join(dir, ".workflow");
const runsDir = (dir: string) => join(workDir(dir), "runs");
// the items lock keeps the old lock's name: a Workflow from before the two locks (a window not restarted yet)
// still sees an items run as busy, as before
const lockFile = (dir: string, kind: LockKind) =>
  join(workDir(dir), kind === "items" ? "run.lock" : "end.lock");

export function logFile(dir: string, runId: string, item: string | undefined, step: string): string {
  return join(workDir(dir), "logs", runId, `${item ?? "_"}.${step}.log`);
}

/** Sortable and readable: 20261129-093015-482k3f (milliseconds before the random part, so two runs started
 * in the same second still sort in order). */
export function newRunId(now = new Date()): string {
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  return `${stamp}-${p(now.getMilliseconds(), 3)}${Math.random().toString(36).slice(2, 5)}`;
}

export function startRunLog(dir: string, info: RunInfo): void {
  mkdirSync(runsDir(dir), { recursive: true });
  mkdirSync(join(workDir(dir), "logs", info.runId), { recursive: true });
  writeFileSync(join(runsDir(dir), `${info.runId}.jsonl`), `${JSON.stringify(info)}\n`);
  pruneRuns(dir);
}

export function appendEvent(dir: string, runId: string, event: RunEvent): void {
  appendFileSync(join(runsDir(dir), `${runId}.jsonl`), `${JSON.stringify(event)}\n`);
}

/** Marks the run as finished (its last line), so a reader knows it didn't just die. */
export function endRunLog(dir: string, runId: string): void {
  appendFileSync(join(runsDir(dir), `${runId}.jsonl`), `${JSON.stringify({ type: "end", t: Date.now() })}\n`);
}

/** The most recent runs, newest first. */
export function readRuns(dir: string, limit = KEEP_RUNS): Run[] {
  let files: string[];
  try {
    files = readdirSync(runsDir(dir)).filter((f) => f.endsWith(".jsonl"));
  } catch {
    return []; // nothing has run in this project yet
  }
  files.sort().reverse();
  const runs: Run[] = [];
  for (const f of files.slice(0, limit)) {
    const lines = readFileSync(join(runsDir(dir), f), "utf8")
      .split("\n")
      .filter(Boolean);
    let info: RunInfo | null = null;
    const events: RunEvent[] = [];
    let ended: number | null = null;
    for (const line of lines) {
      try {
        const o = JSON.parse(line) as RunInfo | RunEvent | { type: "end"; t: number };
        if ("type" in o && o.type === "run") info = o;
        else if ("type" in o && o.type === "end") ended = o.t;
        else events.push(o as RunEvent);
      } catch {
        /* a line cut short by a crash: the rest of the run is still worth reading */
      }
    }
    if (info) runs.push({ info, events, ended });
  }
  return runs;
}

function pruneRuns(dir: string): void {
  let files: string[];
  try {
    files = readdirSync(runsDir(dir))
      .filter((f) => f.endsWith(".jsonl"))
      .sort();
  } catch {
    return;
  }
  for (const f of files.slice(0, Math.max(0, files.length - KEEP_RUNS))) {
    const runId = f.slice(0, -".jsonl".length);
    rmSync(join(runsDir(dir), f), { force: true });
    rmSync(join(workDir(dir), "logs", runId), { recursive: true, force: true });
  }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"; // exists, owned by someone else
  }
};

function readLockFile(dir: string, kind: LockKind): Lock | null {
  try {
    const lock = JSON.parse(readFileSync(lockFile(dir, kind), "utf8")) as Lock;
    return alive(lock.pid) ? lock : null;
  } catch {
    return null; // no lock, or a half-written one: nobody holds it
  }
}

/**
 * Who holds this lock now in this project, if anyone (a lock left by a process that died doesn't count). A
 * run.lock from before the two locks (no `kind`) holds the end lock too: that run does its end steps itself.
 */
export function readLock(dir: string, kind: LockKind): Lock | null {
  const own = readLockFile(dir, kind);
  if (own || kind === "items") return own;
  const old = readLockFile(dir, "items");
  return old && !old.kind ? old : null;
}

/** Both locks' holders, one entry per run (an items run at its end steps holds both). */
export function readLocks(dir: string): Lock[] {
  const locks = [readLock(dir, "items"), readLock(dir, "end")].filter((l): l is Lock => l !== null);
  return locks.filter((l, i) => locks.findIndex((o) => o.runId === l.runId) === i);
}

/** Takes one of the project's locks, or returns the lock that is in the way. */
export function takeLock(dir: string, kind: LockKind, runId: string): Lock | null {
  mkdirSync(workDir(dir), { recursive: true });
  const held = readLock(dir, kind);
  if (held) return held;
  rmSync(lockFile(dir, kind), { force: true }); // a dead process's lock
  try {
    writeFileSync(
      lockFile(dir, kind),
      JSON.stringify({ pid: process.pid, runId, started: Date.now(), kind }),
      {
        flag: "wx",
      },
    );
    return null;
  } catch {
    return readLock(dir, kind) ?? { pid: -1, runId: "?", started: Date.now() }; // someone took it in between
  }
}

export function releaseLock(dir: string, kind: LockKind, runId: string): void {
  try {
    const lock = JSON.parse(readFileSync(lockFile(dir, kind), "utf8")) as Lock;
    if (lock.runId === runId) rmSync(lockFile(dir, kind), { force: true });
  } catch {
    /* already gone */
  }
}

/** The values chosen in the window: setting id → value; "atATime.<step>" (0: no limit); "after.<id>" for after steps. */
export type SavedSettings = Record<string, string | number | boolean>;

export function readSettings(dir: string): SavedSettings {
  const file = join(workDir(dir), "settings.json");
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, "utf8")) as SavedSettings;
  } catch {
    return {}; // unreadable: fall back to the defaults rather than refuse to run
  }
}

export function writeSettings(dir: string, values: SavedSettings): void {
  mkdirSync(workDir(dir), { recursive: true });
  writeFileSync(join(workDir(dir), "settings.json"), `${JSON.stringify(values, null, 2)}\n`);
}
