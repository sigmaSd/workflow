// Where every item stands, worked out from scratch each time (docs/design.md, "State, derived each time"):
// the steps' `done` files say what is done — whoever did it, the window, a terminal or the evening timer —
// and the run log says what is running, waiting or failed since. Nothing here is stored, except which items
// were set aside (aside.ts), which the user decides. The runs going now (at most an items run and an end run,
// runner.ts) come from the locks, with the end steps each will do (its chain) worked out from its run log.

import { closeSync, fstatSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { type Config, fill, ID_RE, listIds } from "./config.ts";
import { type Aside, readAside } from "./aside.ts";
import { eventsFile, readReported } from "./events.ts";
import {
  ALSO_AFTER,
  CHAIN,
  ITEM_END,
  type Lock,
  logFile,
  PLAN,
  readLock,
  readLocks,
  readRuns,
  readSettings,
  type Run,
  type RunEvent,
  WAIT_END,
} from "./runlog.ts";
import { effective } from "./settings.ts";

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


/** An end step in a run's chain: still to come ("next"), running, or how it ended in this run. */
export type ChainStep = { step: string; status: "next" | "running" | "done" | "failed" | "waiting" };

export type CurrentRun = {
  runId: string;
  /** "end": a run of the end steps alone (Run on an end box); "items": any other (runner.ts, the locks). */
  kind: "items" | "end";
  by: string;
  started: number;
  /** Items this run will go through (known once Find is over). */
  total: number;
  finished: number;
  /** Step id → how many items of this run are waiting their turn for it (the queue in front of its box). */
  queued: Record<string, number>;
  /** End steps asked for during this run (Run) and not taken back: they run at its end, Auto or not. */
  alsoAfter: string[];
  /**
   * The end steps this run does or will do, in order (chainOf, with what it did already): from its
   * "_chain" line once it reached its end steps, predicted before (from the first end step when an item may
   * still go through the last step, else from the first one asked for), by the switches it started with.
   */
  chain: ChainStep[];
  /** It reached its end steps (its chain is decided, no longer predicted). */
  atEnd: boolean;
  /**
   * At its end steps and waiting for the end lock, held by that run (an end run: a Build started with Run),
   * which is at that end step now (null: between two).
   */
  waitingFor: { runId: string; step: string | null } | null;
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
  /** The blocks run once before the items: each one's last attempt. */
  before: Record<string, AfterState>;
  /**
   * The ids the sources (the blocks before that give new items) printed the last time each ran, minus those
   * set aside since: "N new" on their boxes, and the list's "new" filter.
   */
  found: string[];
  /** The runs going now: none, one, or an items run and an end run (in that order). */
  runs: CurrentRun[];
};

const emptyCounts = (): Counts => ({ done: 0, stale: 0, running: 0, waiting: 0, failed: 0, todo: 0 });
/** File times and event times come from different clocks (disk, Date.now): treat this close as "same time". */
const SLACK_MS = 1000;

export function computeState(config: Config): State {
  const { dir } = config;
  const runs = readRuns(dir);
  const locks = readLocks(dir);
  // the runs going now: an attempt of theirs that started and hasn't ended is running, not cut off
  const live = new Set(locks.map((l) => l.runId));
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
      const st = stepState(doneAt, attempt, live, prevDone, step.done !== null);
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
  for (const a of config.after) after[a.id] = attemptOnly(last.get(`\u0000${a.id}`), live);
  const before: State["before"] = {};
  for (const b of config.before) before[b.id] = attemptOnly(last.get(`\u0000${b.id}`), live);
  const sources = config.before.filter((b) => b.newItems).map((b) => b.id);
  return {
    items,
    counts,
    after,
    before,
    found: [...new Set(sources.flatMap((id) => lastFound(runs, id) ?? []))].filter((id) => !aside[id]),
    runs: currentRuns(config, new Map(items.map((i) => [i.id, i])), runs, locks),
  };
}

function stepState(
  doneAt: number | null,
  attempt: Attempt | undefined,
  live: Set<string>,
  prevDone: number | null,
  hasDoneFile: boolean,
): StepState {
  const base = { ms: null, error: null, runId: null, note: null, retryAfter: null };
  // a later attempt than the done file decides; otherwise the file does
  if (attempt && (doneAt === null || attempt.t > doneAt + SLACK_MS)) {
    const st = attemptOnly(attempt, live);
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

function attemptOnly(a: Attempt | undefined, live: Set<string>): AfterState {
  if (!a)
    return { status: "todo", at: null, ms: null, error: null, runId: null, note: null, retryAfter: null };
  if (a.event === "start") {
    // started and not finished: running if its run still is, else it was cut off (stopped, crashed)
    const running = a.runAlive && live.has(a.runId);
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

/** The ids a source printed the last time it finished (null: it never did). */
function lastFound(runs: Run[], step: string): string[] | null {
  for (const run of runs)
    for (const e of [...run.events].reverse())
      if (e.step === step && !e.item && e.found) return e.found.map((f) => f.id);
  return null;
}

function foundTitles(runs: Run[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const run of [...runs].reverse())
    for (const e of run.events) for (const f of e.found ?? []) if (f.title) map.set(f.id, f.title);
  return map;
}

/** The runs going now, from the locks (one entry per run), the items run first. */
function currentRuns(config: Config, byId: Map<string, ItemState>, runs: Run[], locks: Lock[]): CurrentRun[] {
  // the switches for a run from before they were recorded with it (RunInfo.after): the current ones
  const on = effective(config, readSettings(config.dir)).after;
  const going = locks
    .map((l) => runs.find((r) => r.info.runId === l.runId))
    .filter((r): r is Run => !!r)
    .map((r) => currentRun(config, byId, r, on))
    .sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "items" ? -1 : 1));
  // an items run waiting for the end lock: who holds it, and at which end step it is
  const holder = readLock(config.dir, "end");
  for (const r of going) {
    if (!r.waitingFor) continue;
    if (!holder || holder.runId === r.runId) {
      r.waitingFor = null; // the lock was just freed: it has it, or will within a moment
      continue;
    }
    const other = going.find((o) => o.runId === holder.runId);
    const step =
      other?.running.find((x) => !x.item && config.after.some((a) => a.id === x.step))?.step ?? null;
    r.waitingFor = { runId: holder.runId, step };
  }
  return going;
}

function currentRun(
  config: Config,
  byId: Map<string, ItemState>,
  run: Run,
  on: Record<string, boolean>,
): CurrentRun {
  const { dir } = config;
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
  const { info } = run;
  // a run of the end steps alone: recorded as such since 30 Nov 2026; before, the only run with no items
  const end =
    info.afterFrom === undefined ? Array.isArray(info.items) && !info.items.length : !!info.afterFrom;
  const waits = run.events.filter((e) => e.step === WAIT_END).at(-1);
  return {
    runId: info.runId,
    kind: end ? "end" : "items",
    by: info.by,
    started: info.started,
    total: plan?.length ?? 0,
    finished: run.events.filter((e) => e.step === ITEM_END).length,
    queued,
    alsoAfter: alsoAfter(run.events),
    chain: runChain(config, run, info.after ?? on, plan),
    atEnd: run.events.some((e) => e.step === CHAIN),
    // who it waits for is filled in by currentRuns, which knows the other run
    waitingFor: waits?.event === "start" ? { runId: "", step: null } : null,
    running: [...open.values()].map((o) => {
      const printed = outputNow(logFile(dir, info.runId, o.item ?? undefined, o.step));
      // what the command reported (exact) wins over a count guessed from its printed line
      const told = readReported(eventsFile(dir, info.runId, o.item ?? undefined, o.step), dir);
      return { ...o, ...printed, progress: told.progress ?? printed.progress, note: told.note };
    }),
  };
}

/**
 * The end steps a chain does, starting at index `from` (runner.ts runAfter's rule, before any failure): one
 * asked for by name (`also`) runs and starts the chain again from itself; otherwise each runs if its Auto is
 * on and the one before it ran; the first one off cuts the chain.
 */
export function chainOf(
  after: { id: string }[],
  from: number,
  on: Record<string, boolean>,
  also: Set<string>,
): string[] {
  const chain: string[] = [];
  let off = false;
  for (const [i, a] of after.entries()) {
    if (also.has(a.id)) off = false;
    else if (i >= from && !on[a.id]) off = true;
    if (i >= from && !off) chain.push(a.id);
  }
  return chain;
}

/**
 * A run's chain of end steps (CurrentRun.chain): what it did already in this run (started, done, failed:
 * a failure ends the chain), then what is still to come by chainOf, from where it starts.
 */
function runChain(
  config: Config,
  run: Run,
  on: Record<string, boolean>,
  plan: string[] | undefined,
): ChainStep[] {
  const { after, steps } = config;
  const { info, events } = run;
  const also = new Set(alsoAfter(events));
  if (info.afterFrom) also.add(info.afterFrom);
  const index = (id: string | null | undefined) => {
    const i = after.findIndex((a) => a.id === id);
    return i < 0 ? after.length : i;
  };
  const line = events.findLast((e) => e.step === CHAIN);
  let from: number;
  if (line) from = index(line.from);
  else if (info.afterFrom) from = index(info.afterFrom);
  else {
    // still at its items: from the first end step if an item may yet go through the last step (the items
    // aren't known while the source runs), else from the first one asked for
    const through = (plan === undefined || plan.length > 0) && (!info.only || info.only === steps.at(-1)?.id);
    const asked = after.findIndex((a) => also.has(a.id));
    from = through ? 0 : asked >= 0 ? asked : after.length;
  }
  const planned = new Set(chainOf(after, from, on, also));
  const latest = new Map<string, RunEvent>();
  for (const e of events) if (!e.item && after.some((a) => a.id === e.step)) latest.set(e.step, e);
  const chain: ChainStep[] = [];
  let ended = false;
  for (const a of after) {
    const e = latest.get(a.id);
    if (e && e.event !== "skipped") {
      const status = e.event === "start" ? "running" : e.event;
      chain.push({ step: a.id, status });
      if (status === "failed" || status === "waiting") ended = true; // the runner goes no further
    } else if (!e && !ended && planned.has(a.id)) chain.push({ step: a.id, status: "next" });
  }
  return chain;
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
