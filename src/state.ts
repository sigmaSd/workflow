// Where every item stands, worked out from scratch each time (docs/design.md, "State, derived each time"):
// the steps' `done` files say what is done — whoever did it, the window, a terminal or the evening timer —
// and the run log says what is running, waiting or failed since. Nothing here is stored, except which items
// were set aside (aside.ts), which the user decides.

import { closeSync, fstatSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { type Config, fill, ID_RE, listIds } from "./config.ts";
import { type Aside, readAside } from "./aside.ts";
import { eventsFile, readReported } from "./events.ts";
import {
  ALSO_AFTER,
  ITEM_END,
  type Lock,
  logFile,
  PLAN,
  readLock,
  readRuns,
  type Run,
  type RunEvent,
} from "./runlog.ts";

/** Where an item stands at one step. */
export type StepStatus = "done" | "stale" | "running" | "waiting" | "failed" | "todo";
/** Where an item stands as a whole: a step's status, or "aside" when it was set aside (aside.ts). */
export type Status = StepStatus | "aside";

export type StepState = {
  status: StepStatus;
  /** When it got this status (the done file's time, or the run event's). */
  at: number | null;
  ms: number | null;
  error: string | null;
  /** The run the status comes from, for its log. */
  runId: string | null;
  /** What the command reported as its result ("26 Q&As"), and when to retry if it is waiting (events.ts). */
  note: string | null;
  retryAfter: number | null;
};

export type ItemState = {
  id: string;
  title: string;
  /**
   * The item as a whole: "done" once every step is done, else the status of its first step that isn't;
   * "aside" when it was set aside (unless it is running now: a run that named it).
   */
  status: Status;
  /** Why and when it was set aside, and by whom ("you", or a step whose command reported it gone). */
  aside: Aside | null;
  /** The step that status comes from (null when done). */
  at: string | null;
  steps: Record<string, StepState>;
  /** The latest step's note, if any ("26 Q&As"): what the list shows next to the item. */
  note: string | null;
  /** Latest activity, for sorting newest first. */
  touched: number;
};

/** How many items stand where at a step. Set-aside items aren't counted: they left the pipeline. */
export type Counts = Record<StepStatus, number>;

export type AfterState = StepState;

/** The source's last run, and the ids it found then (minus those set aside since): "N new" on its box. */
export type FindState = StepState & { found: string[] };

export type CurrentRun = {
  runId: string;
  by: string;
  started: number;
  /** Items this run will go through (known once Find is over). */
  total: number;
  finished: number;
  /** Step id → how many items of this run are waiting their turn for it (the queue in front of its box). */
  queued: Record<string, number>;
  /** End steps asked for during this run (Run) and not taken back: they run at its end, Auto or not. */
  alsoAfter: string[];
  /** What is running now, with the latest line of its output and, when that line counts ("944/1647"), how far. */
  running: {
    item: string | null;
    step: string;
    line: string;
    progress: { done: number; total: number; label?: string } | null;
    /** Its latest note, if it reports through the optional API. */
    note: string | null;
  }[];
};

export type State = {
  items: ItemState[];
  counts: Record<string, Counts>;
  after: Record<string, AfterState>;
  find: FindState;
  run: CurrentRun | null;
};

const emptyCounts = (): Counts => ({ done: 0, stale: 0, running: 0, waiting: 0, failed: 0, todo: 0 });
/** File times and event times come from different clocks (disk, Date.now): treat this close as "same time". */
const SLACK_MS = 1000;

export function computeState(config: Config): State {
  const { dir } = config;
  const runs = readRuns(dir);
  const lock = readLock(dir);
  const last = lastAttempts(runs);
  const titles = foundTitles(runs);
  const aside = readAside(dir);

  const ids = new Set<string>();
  for (const t of config.items) for (const id of listIds(dir, t)) ids.add(id);
  for (const key of last.keys()) {
    const id = key.split("\u0000")[0];
    if (id && ID_RE.test(id)) ids.add(id); // tried but left no file yet (e.g. failed at the first step)
  }

  const counts: State["counts"] = Object.fromEntries(config.steps.map((s) => [s.id, emptyCounts()]));
  const items: ItemState[] = [];
  for (const id of ids) {
    const steps: Record<string, StepState> = {};
    let prevDone: number | null = null;
    let touched = 0;
    for (const step of config.steps) {
      const doneAt = step.done ? mtime(join(dir, fill(step.done, id))) : null;
      const attempt = last.get(`${id}\u0000${step.id}`);
      const st = stepState(doneAt, attempt, lock, prevDone, step.done !== null);
      steps[step.id] = st;
      if (doneAt !== null) prevDone = doneAt;
      touched = Math.max(touched, st.at ?? 0);
    }
    // set aside: out of the counts (its red leaves the boxes), unless a run that named it is at it now
    const running = Object.values(steps).some((st) => st.status === "running");
    const setAside = running ? null : (aside[id] ?? null);
    if (!setAside) for (const step of config.steps) counts[step.id][steps[step.id].status]++;
    // done only when every step is: an item imported with just its last file (old episodes) is still to do
    const first = config.steps.find((s) => steps[s.id].status !== "done") ?? null;
    items.push({
      id,
      title: readTitle(config, id) ?? titles.get(id) ?? "",
      aside: aside[id] ?? null,
      note:
        [...config.steps]
          .reverse()
          .map((s) => steps[s.id].note)
          .find((n) => n) ?? null,
      status: setAside ? "aside" : first ? steps[first.id].status : "done",
      at: first?.id ?? null,
      steps,
      touched,
    });
  }
  items.sort((a, b) => b.touched - a.touched || a.id.localeCompare(b.id));

  const after: State["after"] = {};
  for (const a of config.after) after[a.id] = attemptOnly(last.get(`\u0000${a.id}`), lock);
  return {
    items,
    counts,
    after,
    find: {
      ...attemptOnly(last.get("\u0000find"), lock),
      found: (lastFound(runs) ?? []).filter((id) => !aside[id]),
    },
    run: currentRun(config, new Map(items.map((i) => [i.id, i])), runs, lock),
  };
}

function stepState(
  doneAt: number | null,
  attempt: Attempt | undefined,
  lock: Lock | null,
  prevDone: number | null,
  hasDoneFile: boolean,
): StepState {
  const base = { ms: null, error: null, runId: null, note: null, retryAfter: null };
  // a later attempt than the done file decides; otherwise the file does
  if (attempt && (doneAt === null || attempt.t > doneAt + SLACK_MS)) {
    const st = attemptOnly(attempt, lock);
    // "done" in the log counts only for a step without a done file: with one, the file is the truth (if it
    // was deleted since, the work is gone and the step is to do again)
    if (st.status === "done" && doneAt === null && !hasDoneFile) return st;
    if (st.status !== "done") return st;
  }
  if (doneAt !== null) {
    const stale = prevDone !== null && prevDone > doneAt + SLACK_MS;
    // the note of the attempt that did it (its "done" event), if that is the latest
    const note = attempt?.event === "done" ? (attempt.note ?? null) : null;
    return { ...base, status: stale ? "stale" : "done", at: doneAt, runId: attempt?.runId ?? null, note };
  }
  return { ...base, status: "todo", at: null };
}

type Attempt = RunEvent & { runId: string; runAlive: boolean };

function attemptOnly(a: Attempt | undefined, lock: Lock | null): AfterState {
  if (!a)
    return { status: "todo", at: null, ms: null, error: null, runId: null, note: null, retryAfter: null };
  if (a.event === "start") {
    // started and not finished: running if its run still is, else it was cut off (stopped, crashed)
    const running = a.runAlive && lock?.runId === a.runId;
    return {
      status: running ? "running" : "failed",
      at: a.t,
      ms: null,
      error: running ? null : "stopped before it finished",
      runId: a.runId,
      note: null,
      retryAfter: null,
    };
  }
  const status: StepStatus = a.event === "skipped" ? "todo" : a.event;
  return {
    status,
    at: a.t,
    ms: a.ms ?? null,
    error: a.error ?? null,
    runId: a.runId,
    note: a.note ?? null,
    retryAfter: a.retryAfter ?? null,
  };
}

/** The latest event per item+step across all kept runs ("" item for find and after steps). */
function lastAttempts(runs: Run[]): Map<string, Attempt> {
  const map = new Map<string, Attempt>();
  // runs come newest first; walk oldest first so later events win
  for (const run of [...runs].reverse()) {
    const runAlive = run.ended === null;
    for (const e of run.events) {
      if (e.event === "skipped" || e.step.startsWith("_")) continue; // not an attempt at a step
      map.set(`${e.item ?? ""}\u0000${e.step}`, { ...e, runId: run.info.runId, runAlive });
    }
  }
  return map;
}

/** The ids the source printed the last time it finished (null: it never did). */
function lastFound(runs: Run[]): string[] | null {
  for (const run of runs)
    for (const e of [...run.events].reverse())
      if (e.step === "find" && e.found) return e.found.map((f) => f.id);
  return null;
}

function foundTitles(runs: Run[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const run of [...runs].reverse())
    for (const e of run.events) for (const f of e.found ?? []) if (f.title) map.set(f.id, f.title);
  return map;
}

function currentRun(
  config: Config,
  byId: Map<string, ItemState>,
  runs: Run[],
  lock: Lock | null,
): CurrentRun | null {
  const { dir } = config;
  if (!lock) return null;
  const run = runs.find((r) => r.info.runId === lock.runId);
  if (!run) return null;
  const open = new Map<string, { item: string | null; step: string }>();
  for (const e of run.events) {
    if (e.step.startsWith("_")) continue;
    const key = `${e.item ?? ""}\u0000${e.step}`;
    if (e.event === "start") open.set(key, { item: e.item ?? null, step: e.step });
    else open.delete(key);
  }
  const plan = run.events.find((e) => e.step === PLAN)?.plan;
  // waiting for a step: in this run, not finished with it, not running, and that step is next for it
  const ended = new Set(run.events.filter((e) => e.step === ITEM_END).map((e) => e.item));
  const busy = new Set([...open.values()].map((o) => o.item));
  const queued: Record<string, number> = {};
  for (const id of plan ?? []) {
    if (ended.has(id) || busy.has(id)) continue;
    const next = config.steps[nextStepIndex(byId.get(id), config)];
    if (next) queued[next.id] = (queued[next.id] ?? 0) + 1;
  }
  return {
    runId: run.info.runId,
    by: run.info.by,
    started: run.info.started,
    total: plan?.length ?? 0,
    finished: run.events.filter((e) => e.step === ITEM_END).length,
    queued,
    alsoAfter: alsoAfter(run.events),
    running: [...open.values()].map((o) => {
      const printed = outputNow(logFile(dir, run.info.runId, o.item ?? undefined, o.step));
      // what the command reported (exact) wins over a count guessed from its printed line
      const told = readReported(eventsFile(dir, run.info.runId, o.item ?? undefined, o.step), dir);
      return { ...o, ...printed, progress: told.progress ?? printed.progress, note: told.note };
    }),
  };
}

/** The end steps asked for during a run and not taken back since, in the order asked ("_also" lines). */
function alsoAfter(events: RunEvent[]): string[] {
  const asked = new Set<string>();
  for (const e of events)
    if (e.step === ALSO_AFTER && e.after) {
      if (e.event === "skipped") asked.delete(e.after);
      else asked.add(e.after);
    }
  return [...asked];
}

/** How much of a log's end is read for its latest line: enough, without reading a big log each second. */
const TAIL_BYTES = 4096;

/** The latest line a running command printed, and the last "done/total" count in it. */
export function outputNow(file: string): { line: string; progress: { done: number; total: number } | null } {
  let text = "";
  try {
    const fd = openSync(file, "r");
    try {
      const size = fstatSync(fd).size;
      const buf = Buffer.alloc(Math.min(TAIL_BYTES, size));
      readSync(fd, buf, 0, buf.length, size - buf.length);
      text = buf.toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return { line: "", progress: null }; // no output yet
  }
  // eslint-disable-next-line no-control-regex -- colour codes some tools print
  text = text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
  const lines = text
    .split(/[\r\n]+/)
    .map((l) => l.trim())
    .filter(Boolean);
  let line = lines.at(-1) ?? "";
  let progress: { done: number; total: number } | null = null;
  for (const m of line.matchAll(/(\d+)\s*\/\s*(\d+)/g)) {
    const done = Number(m[1]);
    const total = Number(m[2]);
    if (total > 0 && done <= total) progress = { done, total };
  }
  // a tool that rewrites one line without breaks (progress counters) leaves a long line: keep its end
  if (line.length > 160) line = `…${line.slice(-160).trimStart()}`;
  return { line, progress };
}

const titleCache = new Map<string, { m: number; title: string | null }>();

function readTitle(config: Config, id: string): string | null {
  for (const t of config.item.title) {
    const title = readField(join(config.dir, fill(t.file, id)), t.field);
    if (title) return title;
  }
  return null;
}

function readField(file: string, field: string): string | null {
  const m = mtime(file);
  if (m === null) return null;
  const key = `${file}\u0000${field}`;
  const cached = titleCache.get(key);
  if (cached?.m === m) return cached.title;
  let title: string | null = null;
  try {
    // one JSON object, or (a tool that appends) several lines of them: then the last one
    const text = readFileSync(file, "utf8").trim();
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(text) as Record<string, unknown>;
    } catch {
      o = JSON.parse(text.slice(text.lastIndexOf("\n") + 1)) as Record<string, unknown>;
    }
    const v = o[field];
    title = typeof v === "string" ? v.trim().replace(/\s+/g, " ") : null;
  } catch {
    /* not JSON (yet): no title rather than no item */
  }
  titleCache.set(key, { m, title });
  return title;
}

function mtime(file: string): number | null {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * Where an item goes next: its first step not done (past the end when all are), or, when that step failed
 * and says retryFrom, that earlier step. The runner starts items there; the window shows the queues with it.
 */
export function nextStepIndex(item: ItemState | undefined, config: Config): number {
  if (!item) return 0;
  if (item.status === "done") return config.steps.length;
  const i = config.steps.findIndex((s) => item.steps[s.id]?.status !== "done");
  if (i < 0) return config.steps.length;
  const step = config.steps[i];
  if (item.steps[step.id]?.status === "failed" && step.retryFrom)
    return config.steps.findIndex((s) => s.id === step.retryFrom);
  return i;
}
