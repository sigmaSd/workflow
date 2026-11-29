// Runs a project's pipeline (docs/design.md, "Runner"): its own commands, in its folder, a few items at a time,
// then the after steps; every start and outcome goes to the run log (runlog.ts), every command's output to its
// log file. Used by the window (through api.ts) and by the command line (app/cli.ts, the evening timer).

import { type ChildProcess, spawn } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import { type Config, fill, ID_RE } from "./config.ts";
import {
  appendEvent,
  endRunLog,
  ITEM_END,
  type Lock,
  logFile,
  newRunId,
  type Outcome,
  PLAN,
  readSettings,
  releaseLock,
  type RunInfo,
  startRunLog,
  takeLock,
} from "./runlog.ts";
import { eventsFile, readReported, workflowEnv } from "./events.ts";
import { effective, settingsEnv } from "./settings.ts";
import { computeState, nextStepIndex } from "./state.ts";

export type RunRequest = {
  /**
   * "start": the workflow from the beginning, as the evening timer runs it: its source (find) for new items,
   * then those and every unfinished one (except those waiting with a retry time still ahead).
   */
  items: string[] | "start" | "failed" | "unfinished";
  /** Start every item at this step (default: its first step not done). */
  from?: string | null;
  /** Run only this step. */
  only?: string | null;
  /**
   * Only the steps at the end, from this one: it runs whatever its switch says (the user asked for it), the
   * ones after it if they are on ("Run now" on an end box). `items` is then ignored.
   */
  afterFrom?: string | null;
  by: "window" | "terminal";
};

export type RunHandle = { runId: string; finished: Promise<void>; stop(): void };

/** Exit code meaning "not ready, try again later" (sysexits' EX_TEMPFAIL): waiting, not failed. */
export const WAIT_CODE = 75;
/** How much of a failed command's output becomes the error shown in the window. */
const ERROR_LINES = 12;
const ERROR_CHARS = 1500;

/** Runs going on in this process, by project folder: the window's Stop reaches them here. */
const active = new Map<string, RunHandle>();

export function activeRun(dir: string): RunHandle | undefined {
  return active.get(dir);
}

/** The project folders with a run going in this process (the window asks before quitting over them). */
export function activeRunDirs(): string[] {
  return [...active.keys()];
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

/** Starts a run, or returns the lock of the run already going in this project. */
export function startRun(config: Config, req: RunRequest): RunHandle | { busy: Lock } {
  const { dir } = config;
  const runId = newRunId();
  const busy = takeLock(dir, runId);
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
  };

  const finished = (async () => {
    try {
      await go(ctx, req, eff.atATime, eff.after);
    } catch (err) {
      appendEvent(dir, runId, { t: Date.now(), step: PLAN, event: "failed", error: (err as Error).message });
    } finally {
      endRunLog(dir, runId);
      releaseLock(dir, runId);
      active.delete(dir);
    }
  })();

  const handle: RunHandle = {
    runId,
    finished,
    stop() {
      if (stopping) return;
      stopping = true;
      for (const child of children) kill(child);
    },
  };
  active.set(dir, handle);
  return handle;
}

type Ctx = {
  config: Config;
  runId: string;
  env: NodeJS.ProcessEnv;
  children: Set<ChildProcess>;
  stopped: () => boolean;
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
  if (req.afterFrom) {
    const at = config.after.findIndex((a) => a.id === req.afterFrom);
    appendEvent(dir, runId, { t: Date.now(), step: PLAN, event: "done", plan: [] });
    await runAfter(ctx, config.after.slice(Math.max(0, at)), afterOn, req.afterFrom);
    return;
  }

  if (req.items === "start") {
    const found = config.find ? await find(ctx) : [];
    const now = Date.now();
    const unfinished = [...byId.values()]
      .filter((i) => i.status !== "done")
      // a step that said when to try again isn't tried before then
      .filter((i) => !(i.status === "waiting" && i.at && (i.steps[i.at].retryAfter ?? 0) > now))
      .map((i) => i.id);
    ids = [...new Set([...found.filter((id) => byId.get(id)?.status !== "done"), ...unfinished])];
  } else if (req.items === "failed") {
    ids = [...byId.values()].filter((i) => i.status === "failed" || i.status === "waiting").map((i) => i.id);
  } else if (req.items === "unfinished") {
    ids = [...byId.values()].filter((i) => i.status !== "done").map((i) => i.id);
  } else {
    ids = [...new Set(req.items)].filter((id) => ID_RE.test(id));
  }
  appendEvent(dir, runId, { t: Date.now(), step: PLAN, event: "done", plan: ids });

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
      let outcome: Outcome;
      try {
        outcome = await exec(ctx, fill(step.run, id), id, step.id);
      } finally {
        gate.leave();
      }
      if (outcome !== "done") return end(outcome);
      if (step === steps[steps.length - 1]) anyFinished = true;
    }
    end("done");
  };

  // every item sets off at once and goes through its steps in order; the gates decide who goes when, so
  // the items flow like an assembly line (one at Extract while the next is at Fetch)
  await Promise.all(ids.map(runItem));

  const skipAll = () => {
    for (const a of config.after) appendEvent(dir, runId, { t: Date.now(), step: a.id, event: "skipped" });
  };
  if (ctx.stopped()) return skipAll();
  if (anyFinished) return runAfter(ctx, config.after, afterOn, null);
  // nothing new finished, but Start also finishes what was cut short: a ticked end step whose last attempt
  // failed or was stopped (a build interrupted), and the ticked ones after it
  const redo =
    req.items === "start"
      ? config.after.findIndex((a) => afterOn[a.id] && before.after[a.id]?.status === "failed")
      : -1;
  if (redo < 0) return skipAll();
  for (const a of config.after.slice(0, redo))
    appendEvent(dir, runId, { t: Date.now(), step: a.id, event: "skipped" });
  await runAfter(ctx, config.after.slice(redo), afterOn, null);
}

/** The steps at the end, in order: those switched on (and `force`, the one asked for by name); a failure ends them. */
async function runAfter(
  ctx: Ctx,
  list: Config["after"],
  on: Record<string, boolean>,
  force: string | null,
): Promise<void> {
  const { dir } = ctx.config;
  let failed = false;
  for (const a of list) {
    if (failed || ctx.stopped() || (!on[a.id] && a.id !== force)) {
      appendEvent(dir, ctx.runId, { t: Date.now(), step: a.id, event: "skipped" });
      continue;
    }
    if ((await exec(ctx, a.run, undefined, a.id)) !== "done") failed = true; // don't publish what didn't build
  }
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

/** Runs the project's find command; its output lines "id" or "id<TAB>title" are the new items. */
async function find(ctx: Ctx): Promise<string[]> {
  const { dir } = ctx.config;
  const outcome = await exec(ctx, ctx.config.find!.run, undefined, "find", true);
  if (outcome !== "done") return [];
  const found: { id: string; title: string }[] = [];
  for (const line of readFileSync(logFile(dir, ctx.runId, undefined, "find"), "utf8").split("\n")) {
    const [id, ...rest] = line.trim().split("\t");
    if (id && ID_RE.test(id) && !found.some((f) => f.id === id))
      found.push({ id, title: rest.join(" ").trim() });
  }
  appendEvent(dir, ctx.runId, { t: Date.now(), step: "find", event: "done", found });
  return found.map((f) => f.id);
}

/**
 * Runs one command with `sh -c` in the project folder, output to its log file, in its own process group (so
 * Stop also ends what it started). Records start and outcome; `quietDone` leaves the "done" event to the caller.
 */
function exec(
  ctx: Ctx,
  command: string,
  item: string | undefined,
  step: string,
  quietDone = false,
): Promise<Outcome> {
  const { dir } = ctx.config;
  const log = logFile(dir, ctx.runId, item, step);
  const started = Date.now();
  appendEvent(dir, ctx.runId, { t: started, item, step, event: "start" });
  const fd = openSync(log, "a");
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn("sh", ["-c", command], {
        cwd: dir,
        // where it is, and where it may report (the optional API, events.ts)
        env: { ...ctx.env, ...workflowEnv(dir, ctx.runId, item, step) },
        detached: true,
        stdio: ["ignore", fd, fd],
      });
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
      if (!(quietDone && outcome === "done"))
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

/** Ends a command and everything it started (its process group): TERM, then KILL if still there after 5 s. */
function kill(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    /* already gone */
  }
  setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      /* ended on TERM */
    }
  }, 5000).unref();
}
