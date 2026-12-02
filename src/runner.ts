// Runs a project's pipeline (docs/design.md, "Runner"): its own commands, in its folder, a few items at a time,
// then the after steps; every start and outcome goes to the run log (runlog.ts), every command's output to its
// log file. Used by the window (through api.ts) and by the command line (app/cli.ts, the evening timer).
//
// Two runs may go at once in a project, never two of the same kind (runlog.ts, the locks): one taking items
// and one doing the end steps alone (Run on an end box). An items run that reaches its end steps while the
// other holds the end lock waits for it, so a build never overlaps another.

import { type ChildProcess, spawn } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import { type BeforeStep, type Config, fill, ID_RE } from "./config.ts";
import {
  appendEvent,
  endRunLog,
  ALSO_AFTER,
  CHAIN,
  ITEM_END,
  type Lock,
  type LockKind,
  logFile,
  newRunId,
  type Outcome,
  PLAN,
  readSettings,
  releaseLock,
  type RunEvent,
  type RunInfo,
  startRunLog,
  takeLock,
  WAIT_END,
} from "./runlog.ts";
import { setAside } from "./aside.ts";
import { eventsFile, readReported, workflowEnv } from "./events.ts";
import { effective, settingsEnv } from "./settings.ts";
import { chainOf, computeState, nextStepIndex } from "./state.ts";

export type RunRequest = {
  /**
   * "start": the workflow from the beginning, as the evening timer runs it: the blocks before the items in
   * order (the sources among them find new items), then those and every unfinished one (except those waiting with a retry time still ahead). Neither
   * "start", "failed" nor "unfinished" takes items set aside (aside.ts); a list of ids runs them anyway.
   */
  items: string[] | "start" | "failed" | "unfinished";
  /** Start every item at this step (default: its first step not done). */
  from?: string | null;
  /** Run only this step. */
  only?: string | null;
  /**
   * Only the steps at the end, from this one: it runs whatever its switch says (the user asked for it), the
   * ones after it if their Auto is on (Run on an end box). `items` is then ignored.
   */
  afterFrom?: string | null;
  /**
   * Only this block before the items (Run on its box, or trying it while editing): what a source finds is
   * recorded (its "N new"), not run. `items` is then ignored.
   */
  onlyBefore?: string | null;
  /** Who started it: the window, a terminal, or the project's schedule (src/schedule.ts: `--by timer`). */
  by: "window" | "terminal" | "timer";
};

export type RunHandle = {
  runId: string;
  dir: string;
  /** "end" for a run of the end steps alone (afterFrom), "items" for any other: the lock it holds. */
  kind: LockKind;
  finished: Promise<void>;
  stop(): void;
  /**
   * Run on an end box while this run goes (one of each kind per project): this run also does that end step, and the
   * Auto ones after it, once its items are through, even if its own Auto is off and no item finished.
   * False when it is too late (the run is at that step or past it).
   */
  alsoAfter(step: string): boolean;
  /**
   * Takes back an end step asked for with alsoAfter (Cancel under "Runs after this batch"): the run leaves it
   * to its Auto switch again. False when it wasn't asked for, or it is too late (the run is at it or past it).
   */
  cancelAlso(step: string): boolean;
};

/** Exit code meaning "not ready, try again later" (sysexits' EX_TEMPFAIL): waiting, not failed. */
export const WAIT_CODE = 75;
/** How much of a failed command's output becomes the error shown in the window. */
const ERROR_LINES = 12;
const ERROR_CHARS = 1500;

/** Runs going on in this process, by run id: the window's Stop reaches them here. */
const active = new Map<string, RunHandle>();

/** This process's run of that kind going in a project, if any (at most one of each kind). */
export function activeRun(dir: string, kind: LockKind): RunHandle | undefined {
  return [...active.values()].find((r) => r.dir === dir && r.kind === kind);
}

/** This process's runs going in a project: none, one, or an items run and an end run. */
export function activeRuns(dir: string): RunHandle[] {
  return [...active.values()].filter((r) => r.dir === dir);
}

/** The project folders with a run going in this process (the window asks before quitting over them). */
export function activeRunDirs(): string[] {
  return [...new Set([...active.values()].map((r) => r.dir))];
}

/**
 * Stops every run of this process and waits until their commands are gone (at most `timeoutMs`: a command
 * that ignores TERM is killed 5 s after it anyway). For quitting: the next Start picks up where they stopped.
 */
export async function stopAll(timeoutMs = 8000): Promise<void> {
  const runs = [...active.values()];
  for (const r of runs) r.stop();
  await Promise.race([
    Promise.all(runs.map((r) => r.finished)),
    new Promise((resolve) => setTimeout(resolve, timeoutMs).unref()),
  ]);
}

/**
 * Starts a run, or returns the lock of the run of the same kind already going in this project: a run of the
 * end steps alone takes the end lock only, any other the items lock (and the end lock at its end steps).
 */
export function startRun(config: Config, req: RunRequest): RunHandle | { busy: Lock } {
  const { dir } = config;
  const runId = newRunId();
  const kind: LockKind = req.afterFrom ? "end" : "items";
  const busy = takeLock(dir, kind, runId);
  if (busy) return { busy };

  const eff = effective(config, readSettings(dir));
  const env = settingsEnv(config, eff);
  const info: RunInfo = {
    type: "run",
    runId,
    started: Date.now(),
    by: req.by,
    items: req.items,
    from: req.from ?? null,
    only: req.only ?? null,
    env,
    afterFrom: req.afterFrom ?? null,
    after: eff.after,
  };
  startRunLog(dir, info);

  const children = new Set<ChildProcess>();
  let stopping = false;
  const ctx: Ctx = {
    config,
    runId,
    // PYTHONUNBUFFERED: Python tools (yt-dlp…) print each line at once instead of holding it back when
    // their output is a file, so a live view of the log shows them working
    env: { ...process.env, PYTHONUNBUFFERED: "1", ...env } as NodeJS.ProcessEnv,
    children,
    stopped: () => stopping,
    also: new Set(req.afterFrom ? [req.afterFrom] : []),
    endAt: -1,
  };

  const finished = (async () => {
    try {
      await go(ctx, req, eff.atATime, eff.after);
    } catch (err) {
      appendEvent(dir, runId, { t: Date.now(), step: PLAN, event: "failed", error: (err as Error).message });
    } finally {
      endRunLog(dir, runId);
      // an items run holds the end lock too once at its end steps; releasing a lock checks whose it is
      releaseLock(dir, kind, runId);
      releaseLock(dir, "end", runId);
      active.delete(runId);
    }
  })();

  const handle: RunHandle = {
    runId,
    dir,
    kind,
    finished,
    stop() {
      if (stopping) return;
      stopping = true;
      for (const child of children) kill(child);
    },
    alsoAfter(step) {
      const at = config.after.findIndex((a) => a.id === step);
      if (at < 0 || stopping || ctx.endAt >= at) return false;
      if (!ctx.also.has(step)) {
        ctx.also.add(step);
        // in the run log, so the window shows it on the box ("Runs after this batch")
        appendEvent(dir, runId, { t: Date.now(), step: ALSO_AFTER, event: "done", after: step });
      }
      return true;
    },
    cancelAlso(step) {
      const at = config.after.findIndex((a) => a.id === step);
      // runAfter reads ctx.also as each end step comes up: one not reached yet can still be taken out
      if (at < 0 || ctx.endAt >= at || !ctx.also.delete(step)) return false;
      // in the run log too, so the window stops showing "Runs after this batch" (state.ts replays these)
      appendEvent(dir, runId, { t: Date.now(), step: ALSO_AFTER, event: "skipped", after: step });
      return true;
    },
  };
  active.set(runId, handle);
  return handle;
}

type Ctx = {
  config: Config;
  runId: string;
  env: NodeJS.ProcessEnv;
  children: Set<ChildProcess>;
  stopped: () => boolean;
  /** End steps asked for by name (Run): they run even with Auto off (RunHandle.alsoAfter, cancelAlso). */
  also: Set<string>;
  /** Where the end steps are: -1 before them, then the index of the one being decided or run. */
  endAt: number;
};

async function go(
  ctx: Ctx,
  req: RunRequest,
  atATime: Record<string, number | null>,
  afterOn: Record<string, boolean>,
): Promise<void> {
  const { config, runId } = ctx;
  const { dir, steps } = config;
  const before = computeState(config);
  const byId = new Map(before.items.map((i) => [i.id, i]));

  let ids: string[];
  let fresh: string[] | undefined; // Start: what the source found that wasn't an item before
  if (req.afterFrom) {
    // it holds the end lock already (startRun)
    const at = Math.max(
      0,
      config.after.findIndex((a) => a.id === req.afterFrom),
    );
    appendEvent(dir, runId, { t: Date.now(), step: PLAN, event: "done", plan: [] });
    appendEvent(dir, runId, { t: Date.now(), step: CHAIN, event: "done", from: config.after[at]?.id });
    ctx.endAt = at - 1; // the ones before it aren't part of this run: too late to ask for them
    await runAfter(ctx, at, afterOn);
    return;
  }

  if (req.onlyBefore) {
    const block = config.before.find((b) => b.id === req.onlyBefore);
    appendEvent(dir, runId, { t: Date.now(), step: PLAN, event: "done", plan: [] });
    if (block) await runBefore(ctx, block);
    return;
  }

  // set aside: left out of every run that doesn't name them (the sources may well keep finding them)
  const pursued = (id: string) => byId.get(id)?.status !== "aside";
  // the blocks before the items, in order, for Start: a failure skips the ones after it (a tool that didn't
  // update, a pull that didn't come through), and the run goes on with the items it has
  let beforeFailed = false;
  if (req.items === "start") {
    const all: string[] = [];
    for (const b of config.before) {
      if (beforeFailed || ctx.stopped()) {
        appendEvent(dir, runId, { t: Date.now(), step: b.id, event: "skipped" });
        continue;
      }
      const r = await runBefore(ctx, b);
      if (r.outcome === "done") all.push(...r.found);
      else beforeFailed = true;
    }
    const found = [...new Set(all)].filter((id) => pursued(id) && byId.get(id)?.status !== "done");
    fresh = found.filter((id) => !byId.has(id));
    const now = Date.now();
    const unfinished = [...byId.values()]
      .filter((i) => i.status !== "done" && i.status !== "aside")
      // a step that said when to try again isn't tried before then
      .filter((i) => !(i.status === "waiting" && i.at && (i.steps[i.at].retryAfter ?? 0) > now))
      .map((i) => i.id);
    ids = [...new Set([...found, ...unfinished])];
  } else if (req.items === "failed") {
    ids = [...byId.values()].filter((i) => i.status === "failed" || i.status === "waiting").map((i) => i.id);
  } else if (req.items === "unfinished") {
    ids = [...byId.values()].filter((i) => i.status !== "done" && i.status !== "aside").map((i) => i.id);
  } else {
    ids = [...new Set(req.items)].filter((id) => ID_RE.test(id));
  }
  appendEvent(dir, runId, { t: Date.now(), step: PLAN, event: "done", plan: ids, fresh });

  const fromIndex = req.from ? steps.findIndex((s) => s.id === req.from) : -1;
  const onlyIndex = req.only ? steps.findIndex((s) => s.id === req.only) : -1;
  // the after steps (commit, build, publish) are for finished items: only when one went through the last step
  let anyFinished = false;

  // each step lets items through at its own pace: its limit at once, its pause between starts
  const gates = new Map(steps.map((s) => [s.id, new Gate(atATime[s.id] ?? null, s.pauseBetween * 1000)]));

  const runItem = async (id: string) => {
    const end = (event: Outcome) =>
      appendEvent(dir, runId, { t: Date.now(), item: id, step: ITEM_END, event });
    if (ctx.stopped()) return end("skipped");
    let todo: typeof steps;
    if (onlyIndex >= 0) todo = [steps[onlyIndex]];
    else if (fromIndex >= 0) todo = steps.slice(fromIndex);
    else todo = steps.slice(nextStepIndex(byId.get(id), config));
    if (!todo.length) return end("skipped");
    for (const step of todo) {
      if (ctx.stopped()) return end("skipped");
      const gate = gates.get(step.id)!;
      if (!(await gate.enter(ctx.stopped))) return end("skipped");
      // stopped while the gate's answer was on its way: don't start the command
      if (ctx.stopped()) {
        gate.leave();
        return end("skipped");
      }
      let outcome: Outcome;
      try {
        outcome = await exec(ctx, fill(step.run, id), id, step.id);
      } finally {
        gate.leave();
      }
      // the command said the item isn't worth pursuing: set it aside, whatever its exit code, and stop here
      const gone = readReported(eventsFile(dir, runId, id, step.id), dir).gone;
      if (gone) {
        setAside(dir, [id], gone.reason, step.id);
        return end(outcome);
      }
      if (outcome !== "done") return end(outcome);
      if (step === steps[steps.length - 1]) anyFinished = true;
    }
    end("done");
  };

  // every item sets off at once and goes through its steps in order; the gates decide who goes when, so
  // the items flow like an assembly line (one at Extract while the next is at Fetch)
  await Promise.all(ids.map(runItem));

  let from: number;
  if (ctx.stopped()) from = config.after.length;
  else if (anyFinished) from = 0;
  // no steps for each item: Start is the blocks before, then the ones at the end (unless one before failed)
  else if (!steps.length && req.items === "start" && !beforeFailed) from = 0;
  else {
    // nothing new finished, but Start also finishes what was cut short: an Auto end step whose last attempt
    // failed or was stopped (a build interrupted), and the Auto ones after it; and an end step asked for
    // during the run (Run, and not taken back) goes in any case
    const redo =
      req.items === "start"
        ? config.after.findIndex((a) => afterOn[a.id] && before.after[a.id]?.status === "failed")
        : -1;
    const asked = config.after.findIndex((a) => ctx.also.has(a.id));
    from = Math.min(...[redo, asked].filter((i) => i >= 0), config.after.length);
  }
  appendEvent(dir, runId, { t: Date.now(), step: CHAIN, event: "done", from: config.after[from]?.id });
  ctx.endAt = from - 1; // from here on, one before where the chain starts is too late to ask for
  // its chain does something: it needs the end lock, which a run of the end steps alone (a Build started
  // with Run) may hold; then it waits, and its items go in the build after that one
  const does = chainOf(config.after, from, afterOn, ctx.also).length > 0;
  if (does && !ctx.stopped() && !(await endLock(ctx))) from = config.after.length;
  await runAfter(ctx, from, afterOn);
}

/**
 * Takes the end lock for an items run at its end steps, waiting while another run holds it (recorded as
 * "_wait" lines, so the window says what it waits for). False when the run was stopped meanwhile.
 */
async function endLock(ctx: Ctx): Promise<boolean> {
  const { dir } = ctx.config;
  if (!takeLock(dir, "end", ctx.runId)) return true;
  appendEvent(dir, ctx.runId, { t: Date.now(), step: WAIT_END, event: "start" });
  while (!ctx.stopped()) {
    await sleep(250);
    if (!takeLock(dir, "end", ctx.runId)) {
      appendEvent(dir, ctx.runId, { t: Date.now(), step: WAIT_END, event: "done" });
      return true;
    }
  }
  appendEvent(dir, ctx.runId, { t: Date.now(), step: WAIT_END, event: "skipped" });
  return false;
}

/**
 * The steps at the end, in order, from `from` (those before it are skipped), as a chain: each runs if its Auto
 * is on or it was asked for by name (ctx.also, read as each comes up: one asked for meanwhile still gets its
 * turn, one taken back meanwhile is left to its switch), and only if the one before it ran: the first one off
 * cuts the chain there, as a failure does.
 */
async function runAfter(ctx: Ctx, from: number, on: Record<string, boolean>): Promise<void> {
  const { dir, after } = ctx.config;
  // a chain, like the steps above: each runs only if the one before it did. The first one switched off (and
  // not asked for by name) cuts it, and a failure ends it (don't publish what didn't build)
  let off = false; // cut by a step switched off: one asked for by name starts the chain again from itself
  let failed = false; // cut by a failure: nothing after it runs
  for (const [i, a] of after.entries()) {
    ctx.endAt = i;
    if (ctx.also.has(a.id)) off = false;
    else if (i >= from && !on[a.id]) off = true;
    if (i < from || off || failed || ctx.stopped()) {
      appendEvent(dir, ctx.runId, { t: Date.now(), step: a.id, event: "skipped" });
      continue;
    }
    if ((await exec(ctx, a.run, undefined, a.id)) !== "done") failed = true;
  }
  ctx.endAt = after.length;
}

/**
 * One step's door: at most `limit` items through at once (null: no limit), in the order they came, and
 * `pauseMs` between two starts. A slot freed goes straight to the next one waiting.
 */
export class Gate {
  #limit: number | null;
  #pauseMs: number;
  #busy = 0;
  #waiting: (() => void)[] = [];
  #nextStart = 0;

  constructor(limit: number | null, pauseMs: number) {
    this.#limit = limit;
    this.#pauseMs = pauseMs;
  }

  /** Waits for a slot (and the pause); false when the run was stopped meanwhile (the slot is given back). */
  async enter(stopped: () => boolean): Promise<boolean> {
    if (this.#limit === null || this.#busy < this.#limit) this.#busy++;
    else await new Promise<void>((resolve) => this.#waiting.push(resolve)); // handed a slot by leave()
    const start = Math.max(Date.now(), this.#nextStart);
    this.#nextStart = start + this.#pauseMs;
    while (Date.now() < start && !stopped()) await sleep(Math.min(250, start - Date.now()));
    if (stopped()) {
      this.leave();
      return false;
    }
    return true;
  }

  leave(): void {
    const next = this.#waiting.shift();
    if (next) next();
    else this.#busy--;
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs a block before the items. A source's output lines "id" or "id<TAB>title" are the new items, recorded on
 * its "done" event (with what it reported, like any step: its note, its files).
 */
async function runBefore(ctx: Ctx, block: BeforeStep): Promise<{ outcome: Outcome; found: string[] }> {
  const { dir } = ctx.config;
  const found: { id: string; title: string }[] = [];
  const outcome = await exec(
    ctx,
    block.run,
    undefined,
    block.id,
    block.newItems
      ? () => {
          for (const line of readFileSync(logFile(dir, ctx.runId, undefined, block.id), "utf8").split("\n")) {
            const [id, ...rest] = line.trim().split("\t");
            if (id && ID_RE.test(id) && !found.some((f) => f.id === id))
              found.push({ id, title: rest.join(" ").trim() });
          }
          return { found };
        }
      : undefined,
  );
  return { outcome, found: outcome === "done" ? found.map((f) => f.id) : [] };
}

/**
 * Runs one command with `sh -c` in the project folder, output to its log file, in its own process group (so
 * Stop also ends what it started). Records start and outcome; `onDone` adds to the "done" event (find's ids).
 */
function exec(
  ctx: Ctx,
  command: string,
  item: string | undefined,
  step: string,
  onDone?: () => Partial<RunEvent>,
): Promise<Outcome> {
  const { dir } = ctx.config;
  const log = logFile(dir, ctx.runId, item, step);
  const started = Date.now();
  appendEvent(dir, ctx.runId, { t: started, item, step, event: "start" });
  const fd = openSync(log, "a");
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      const options = {
        cwd: dir,
        // where it is, and where it may report (the optional API, events.ts)
        env: { ...ctx.env, ...workflowEnv(dir, ctx.runId, item, step) },
        stdio: ["ignore", fd, fd] as ["ignore", number, number],
      };
      // sh on Linux and macOS, in a process group of its own (Stop ends the group); cmd.exe on Windows, with
      // no console window (Stop ends its tree: kill below)
      child = WINDOWS
        ? spawn(command, { ...options, shell: true, windowsHide: true })
        : spawn("sh", ["-c", command], { ...options, detached: true });
    } catch (err) {
      closeSync(fd);
      appendEvent(dir, ctx.runId, {
        t: Date.now(),
        item,
        step,
        event: "failed",
        error: (err as Error).message,
      });
      return resolve("failed");
    }
    ctx.children.add(child);
    // Stop came in between deciding to run it and here (it found no command to end): end this one now
    if (ctx.stopped()) kill(child);
    const finish = (code: number | null, error?: string) => {
      ctx.children.delete(child);
      try {
        closeSync(fd);
      } catch {
        /* already closed */
      }
      const ms = Date.now() - started;
      const outcome: Outcome = code === 0 ? "done" : code === WAIT_CODE ? "waiting" : "failed";
      const told = readReported(eventsFile(dir, ctx.runId, item, step), dir);
      const message =
        outcome === "done"
          ? undefined
          : ctx.stopped() && code !== 0
            ? "stopped"
            : outcome === "waiting" && told.waiting
              ? told.waiting.reason
              : (error ?? tail(log) ?? `exited with code ${code}`);
      appendEvent(dir, ctx.runId, {
        t: Date.now(),
        item,
        step,
        event: outcome,
        code: code ?? undefined,
        ms,
        error: message,
        note: told.note ?? undefined,
        retryAfter: outcome === "waiting" ? (told.waiting?.retryAfter ?? undefined) : undefined,
        outputs: told.outputs.length ? told.outputs : undefined,
        gone: told.gone?.reason,
        ...(outcome === "done" ? onDone?.() : undefined),
      });
      resolve(outcome);
    };
    child.on("error", (err) => finish(null, err.message));
    child.on("close", (code) => finish(code));
  });
}

/** The last lines of a log: what a failed command said about why. */
function tail(file: string): string | null {
  try {
    const lines = readFileSync(file, "utf8")
      .split("\n")
      .map((l) => l.trimEnd())
      .filter(Boolean);
    const text = lines.slice(-ERROR_LINES).join("\n");
    return text ? text.slice(-ERROR_CHARS) : null;
  } catch {
    return null;
  }
}

/** Windows: commands run in cmd.exe, and are stopped with taskkill (no signals, no process groups). */
const WINDOWS = process.platform === "win32";

/**
 * Ends a command and everything it started (its process group): TERM, then KILL if still there after 5 s.
 * On Windows, taskkill ends its whole tree at once.
 */
function kill(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;
  if (WINDOWS) {
    spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on(
      "error",
      () => child.kill(),
    );
    return;
  }
  const signal = (sig: NodeJS.Signals) => {
    try {
      process.kill(-pid, sig);
    } catch {
      // no such group: gone, or (Stop right after a start) the command hasn't made its own group yet, so
      // it is still a single process that the signal reaches by its pid
      try {
        process.kill(pid, sig);
      } catch {
        /* already gone */
      }
    }
  };
  signal("SIGTERM");
  setTimeout(() => signal("SIGKILL"), 5000).unref();
}
