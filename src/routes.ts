// The window's API (docs/design.md, "Server and window"), as web-standard Request → Response handlers.
// src/api.ts mounts it behind the guard; what it needs from outside (the data folder, the version, the
// shell's folder picker and file opener) is passed in, so tests drive it without Electron or a server.
//
// Projects: only folders the user opened are served (the recent list), and nothing runs until the user has
// trusted that exact workflow.json (its hash): its commands run as the user, like an npm script.

import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { ASIDE_REASON_MAX, bringBack, readAside, setAside } from "./aside.ts";
import {
  type Command,
  commandsOf,
  CONFIG_FILE,
  type Config,
  ConfigError,
  fill,
  ID_RE,
  loadConfig,
} from "./config.ts";
import { logFile, readLock, readLocks, readRuns, readSettings, writeSettings } from "./runlog.ts";
import { activeRun, activeRuns, type RunRequest, startRun } from "./runner.ts";
import { cleanValue, effective } from "./settings.ts";
import { computeState } from "./state.ts";
import { insideProject } from "./events.ts";
import { describe, summarize } from "./notify.ts";
import { forgetLayout, readLayout, updateLayout } from "./layout.ts";
import { applyEdit, EditError, type EditOp, LISTS, newWorkflow } from "./edit.ts";
import type { Update } from "./shell.ts";
import { cleanWhen, DEFAULT_WHEN, ScheduleError, type ScheduleState, type Scheduler } from "./schedule.ts";

export type RoutesOptions = {
  /** The app's own data folder (recent projects, trusted hashes). */
  dataDir: string;
  version: string;
  /** Asks the user for a folder (Electron's dialog); null when cancelled or without a window. */
  pickFolder: () => Promise<string | null>;
  /** Opens a file in the user's default app for it (Electron's shell.openPath); false when it can't. */
  openPath: (file: string) => Promise<boolean>;
  /** A newer version of the app, if any (shell/electron/updates.ts); none outside a package. */
  update?: () => Update;
  /** Restart into the downloaded version. */
  installUpdate?: () => void;
  /** How often the live view looks for changes (ms). */
  pollMs?: number;
  /**
   * Writes and reads the projects' schedules (systemd user timers, src/schedule.ts). Without one, scheduling
   * isn't available: the tests pass a fake, and never reach the user's systemd by leaving it out.
   */
  scheduler?: Scheduler;
};

/** What the user approved for a project: the commands' hash, and the commands themselves (to show changes). */
type Trust = { hash: string; commands: Command[] };
/** `trusted` held a bare hash of the whole file before 29 Nov 2026: such an entry counts as not trusted. */
type Store = { recent: string[]; trusted: Record<string, Trust | string>; last: string | null };

const isTrusted = (s: Store, config: Config) => {
  const t = s.trusted[config.dir];
  return typeof t === "object" && t.hash === config.hash;
};

function readStore(dataDir: string): Store {
  try {
    const s = JSON.parse(readFileSync(join(dataDir, "projects.json"), "utf8")) as Partial<Store>;
    return { recent: s.recent ?? [], trusted: s.trusted ?? {}, last: s.last ?? null };
  } catch {
    return { recent: [], trusted: {}, last: null }; // first launch
  }
}

/**
 * Whether the user trusted this project's workflow.json as it is now, in Workflow's data folder: a scheduled run
 * (app/cli.ts --by timer) checks it, since its commands run with nobody watching.
 */
export function trustedIn(dataDir: string, config: Config): boolean {
  return isTrusted(readStore(dataDir), config);
}

/** How many recent projects are remembered. */
const RECENT = 12;
/** Outputs and logs are shown up to this size; the rest is cut (the window says so). */
export const MAX_TEXT = 512 * 1024;

export function createRoutes(opts: RoutesOptions): (req: Request) => Promise<Response | undefined> {
  const storeFile = join(opts.dataDir, "projects.json");
  const load = () => readStore(opts.dataDir);
  const save = (s: Store) => {
    mkdirSync(opts.dataDir, { recursive: true });
    writeFileSync(storeFile, `${JSON.stringify(s, null, 2)}\n`);
  };

  /** A project the user opened before, with its workflow.json read now (it may have changed). */
  const project = (dir: string | null): Loaded => {
    if (!dir || !load().recent.includes(dir)) return json({ error: "unknown project" }, 404);
    try {
      const config = loadConfig(dir);
      const s = load();
      const t = s.trusted[dir];
      return { config, trusted: isTrusted(s, config), previous: typeof t === "object" ? t.commands : null };
    } catch (err) {
      return configError(err);
    }
  };

  const opened = (dir: string): Response => {
    dir = resolve(dir);
    let config: Config;
    try {
      config = loadConfig(dir);
    } catch (err) {
      // a folder without a workflow.json: the window offers to make one there
      if (!existsSync(join(dir, CONFIG_FILE)) && isDir(dir))
        return json(
          {
            error: "workflow.json has problems",
            problems: [`no ${CONFIG_FILE} in this folder`],
            missing: true,
            dir,
          },
          422,
        );
      return configError(err);
    }
    const s = load();
    s.recent = [dir, ...s.recent.filter((d) => d !== dir)].slice(0, RECENT);
    s.last = dir;
    save(s);
    return json({
      dir,
      name: config.name,
      trusted: isTrusted(s, config),
      hash: config.hash,
      commands: commandsOf(config),
    });
  };

  const handleRoute = async (req: Request, body: Record<string, unknown>): Promise<Response | undefined> => {
    const url = new URL(req.url);
    const q = (k: string) => url.searchParams.get(k);
    const route = `${req.method} ${url.pathname}`;

    switch (route) {
      case "GET /api/hello":
        return json({ ok: true, version: opts.version, update: opts.update?.() ?? {} });

      // the user chose "Restart to update" (an update downloaded and verified: GET /api/hello said `ready`)
      case "POST /api/update/install":
        if (!opts.update?.().ready) return json({ error: "no update ready" }, 409);
        opts.installUpdate?.();
        return json({ ok: true });

      // the window's layout (src/layout.ts): the dock, Edit/Locked, and each project's sizes
      case "GET /api/layout":
        return json(readLayout(opts.dataDir));
      case "POST /api/layout": {
        const dir = str(body.dir);
        if (dir && !load().recent.includes(dir)) return json({ error: "unknown project" }, 404);
        try {
          return json(updateLayout(opts.dataDir, body, dir));
        } catch (err) {
          return json({ error: (err as Error).message }, 400);
        }
      }
      case "GET /api/projects": {
        const s = load();
        return json({
          last: s.last,
          projects: s.recent.map((dir) => {
            try {
              const c = loadConfig(dir);
              return { dir, name: c.name, trusted: isTrusted(s, c) };
            } catch (err) {
              return { dir, name: dir.split("/").pop(), trusted: false, error: (err as Error).message };
            }
          }),
        });
      }
      case "POST /api/projects/open":
        return typeof body.dir === "string" && body.dir
          ? opened(body.dir)
          : json({ error: "no folder" }, 400);
      case "POST /api/projects/pick": {
        const dir = await opts.pickFolder();
        return dir ? opened(dir) : json({ cancelled: true });
      }
      case "POST /api/projects/create": {
        // a workflow.json in a folder the user picked that has none: a name, no blocks (made in the window)
        const dir = str(body.dir) ? resolve(body.dir as string) : null;
        if (!dir || !isDir(dir)) return json({ error: "no such folder" }, 400);
        const file = join(dir, CONFIG_FILE);
        if (existsSync(file)) return json({ error: "this folder already has a workflow.json" }, 409);
        const name =
          basename(dir)
            .toLowerCase()
            .replace(/[^a-z0-9_-]+/g, "-")
            .replace(/^[^a-z]+/, "") || "workflow";
        writeFileSync(file, newWorkflow(name));
        // nothing in it can run yet: trusted as it is, so the first blocks don't ask (edits keep the trust)
        const config = loadConfig(dir);
        const s = load();
        s.trusted[dir] = { hash: config.hash, commands: commandsOf(config) };
        save(s);
        return opened(dir);
      }
      case "POST /api/projects/trust": {
        const p = project(str(body.dir));
        if (p instanceof Response) return p;
        // trust is for the commands the user was shown: if they changed since, they must look again
        if (body.hash !== p.config.hash)
          return json({ error: "workflow.json changed: look at it again" }, 409);
        const s = load();
        s.trusted[p.config.dir] = { hash: p.config.hash, commands: commandsOf(p.config) };
        save(s);
        return json({ ok: true });
      }
      case "POST /api/projects/forget": {
        const s = load();
        const dir = str(body.dir);
        s.recent = s.recent.filter((d) => d !== dir);
        if (dir) delete s.trusted[dir];
        if (dir) forgetLayout(opts.dataDir, dir);
        if (s.last === dir) s.last = s.recent[0] ?? null;
        save(s);
        return json({ ok: true });
      }

      case "GET /api/state": {
        const p = project(q("project"));
        return p instanceof Response ? p : json(await snapshot(p, opts.scheduler));
      }
      case "GET /api/events": {
        const p = project(q("project"));
        return p instanceof Response
          ? p
          : events(
              p.config.dir,
              () => project(p.config.dir),
              opts.scheduler,
              req.signal,
              opts.pollMs ?? 1000,
            );
      }
      case "GET /api/item": {
        const p = project(q("project"));
        if (p instanceof Response) return p;
        const id = q("id") ?? "";
        return ID_RE.test(id) ? json(trail(p.config, id)) : json({ error: "bad id" }, 400);
      }
      case "GET /api/file": {
        const p = project(q("project"));
        if (p instanceof Response) return p;
        const id = q("id") ?? "";
        const step = p.config.steps.find((s) => s.id === q("step"));
        if (!ID_RE.test(id) || !step) return json({ error: "unknown output" }, 404);
        if (q("extra") !== null) {
          // a file the command reported: only from the run log, and only inside the project (checked again)
          const out = reportedOutputs(readRuns(p.config.dir), id, step.id)[Number(q("extra"))];
          const rel = out && insideProject(p.config.dir, out.file);
          return rel ? json(readText(join(p.config.dir, rel))) : json({ error: "unknown output" }, 404);
        }
        const out = step.outputs[Number(q("output"))];
        if (!out) return json({ error: "unknown output" }, 404);
        return json(readText(join(p.config.dir, fill(out.file, id))));
      }
      case "GET /api/log": {
        const p = project(q("project"));
        if (p instanceof Response) return p;
        const run = q("run") ?? "";
        const id = q("id");
        const step = q("step") ?? "";
        const known = [...p.config.before, ...p.config.steps, ...p.config.after].some((s) => s.id === step);
        if (!/^[\w-]+$/.test(run) || !known || (id !== null && !ID_RE.test(id)))
          return json({ error: "unknown log" }, 404);
        const file = logFile(p.config.dir, run, id ?? undefined, step);
        // ?from=<byte>: only what was written since (the live view follows a running step this way)
        const from = q("from");
        return json(from === null ? readText(file) : readFrom(file, Number(from)));
      }

      case "POST /api/run": {
        const p = project(str(body.dir));
        if (p instanceof Response) return p;
        if (!p.trusted) return json({ error: "trust this project's workflow.json first" }, 403);
        // Run on a box before the items: that block alone
        const onlyBefore = str(body.onlyBefore);
        if (onlyBefore) {
          if (!p.config.before.some((b) => b.id === onlyBefore))
            return json({ error: "bad run request" }, 400);
          const h = startRun(p.config, { items: [], onlyBefore, by: "window" });
          return "busy" in h ? json({ busy: h.busy }, 409) : json({ runId: h.runId });
        }
        // Run on an end box: only the steps at the end, from that one
        const afterFrom = str(body.afterFrom);
        if (afterFrom) {
          const { dir } = p.config;
          if (!p.config.after.some((a) => a.id === afterFrom)) return json({ error: "bad run request" }, 400);
          // during this app's items run: that run does it at its end; during an items run from a terminal,
          // which can't be asked, busy (it will do its own end steps); during this app's end run, it joins
          // that one, as long as that one isn't at that step or past it
          const join = (going: ReturnType<typeof activeRun>) =>
            going!.alsoAfter(afterFrom)
              ? json({ added: true, runId: going!.runId })
              : json({ busy: readLock(dir, going!.kind) }, 409);
          if (activeRun(dir, "items")) return join(activeRun(dir, "items"));
          const items = readLock(dir, "items");
          if (items) return json({ busy: items }, 409);
          if (activeRun(dir, "end")) return join(activeRun(dir, "end"));
          const h = startRun(p.config, { items: [], afterFrom, by: "window" });
          return "busy" in h ? json({ busy: h.busy }, 409) : json({ runId: h.runId });
        }
        const items = body.items;
        const ok =
          items === "start" ||
          items === "failed" ||
          items === "unfinished" ||
          (Array.isArray(items) &&
            items.length > 0 &&
            items.every((i) => typeof i === "string" && ID_RE.test(i)));
        const stepIds = p.config.steps.map((s) => s.id);
        const from = str(body.from);
        const only = str(body.only);
        if (!ok || (from && !stepIds.includes(from)) || (only && !stepIds.includes(only)))
          return json({ error: "bad run request" }, 400);
        const h = startRun(p.config, { items: items as RunRequest["items"], from, only, by: "window" });
        return "busy" in h ? json({ busy: h.busy }, 409) : json({ runId: h.runId });
      }
      case "POST /api/run/also/cancel": {
        // Cancel under "Runs after this batch": the run going takes back an end step asked for during it
        const p = project(str(body.dir));
        if (p instanceof Response) return p;
        const step = str(body.step);
        if (!step || !p.config.after.some((a) => a.id === step)) return json({ error: "bad step" }, 400);
        // nothing to take back (no run of this app, or it wasn't asked for), or it has started: too late
        return activeRuns(p.config.dir).some((r) => r.cancelAlso(step))
          ? json({ cancelled: true })
          : json({ tooLate: true }, 409);
      }
      case "POST /api/stop": {
        // {runId}: that run (Stop in its part of the run bar); without: every run going in the project
        const p = project(str(body.dir));
        if (p instanceof Response) return p;
        const runId = str(body.runId);
        const wanted = (id: string) => runId === null || id === runId;
        for (const mine of activeRuns(p.config.dir)) if (wanted(mine.runId)) mine.stop();
        // a run from a terminal or the timer: ask that process to stop (it stops its commands on SIGTERM)
        for (const lock of readLocks(p.config.dir)) {
          if (!wanted(lock.runId) || lock.pid === process.pid) continue;
          try {
            process.kill(lock.pid, "SIGTERM");
          } catch {
            /* gone in between */
          }
        }
        return json({ ok: true });
      }
      case "POST /api/open": {
        // workflow.json, or a step's script (config.ts: declared, or found in its command), never another file
        const p = project(str(body.dir));
        if (p instanceof Response) return p;
        const step = str(body.step);
        const file = step === null ? CONFIG_FILE : scriptOf(p.config, step);
        const rel = file && insideProject(p.config.dir, file);
        if (!rel) return json({ error: "no such script" }, 404);
        return json({ opened: await opts.openPath(join(p.config.dir, rel)), file: rel });
      }
      case "POST /api/aside":
      case "POST /api/aside/undo": {
        const p = project(str(body.dir));
        if (p instanceof Response) return p;
        const ids = body.ids;
        if (!Array.isArray(ids) || !ids.length || !ids.every((i) => typeof i === "string" && ID_RE.test(i)))
          return json({ error: "bad ids" }, 400);
        if (route === "POST /api/aside/undo") bringBack(p.config.dir, ids as string[]);
        else {
          const reason = body.reason ?? "";
          if (typeof reason !== "string" || reason.length > ASIDE_REASON_MAX)
            return json({ error: "bad reason" }, 400);
          setAside(p.config.dir, ids as string[], reason, "you");
        }
        return json({ ok: true });
      }
      case "POST /api/schedule": {
        // {dir, on: true, time, days} writes and enables the project's timer; {dir, on: false} removes it
        const p = project(str(body.dir));
        if (p instanceof Response) return p;
        if (!opts.scheduler) return json({ error: "scheduling isn't available here", why: "platform" }, 409);
        const when = body.on === true ? cleanWhen(body.time, body.days) : null;
        if (body.on !== false && !when) return json({ error: "bad schedule" }, 400);
        // its commands will run with nobody watching: only those the user looked at and trusted
        if (when && !p.trusted) return json({ error: "trust this project's workflow.json first" }, 403);
        try {
          const schedule = await opts.scheduler.save(p.config.dir, p.config.name, when);
          return json({ ok: true, schedule });
        } catch (err) {
          if (err instanceof ScheduleError) return json({ error: err.message, why: err.why }, 409);
          return json({ error: (err as Error).message }, 500);
        }
      }
      case "POST /api/edit": {
        // a change to the blocks made in the window (src/edit.ts), to the workflow.json it was made from
        const p = project(str(body.dir));
        if (p instanceof Response) return p;
        const { dir } = p.config;
        if (body.version !== p.config.version)
          return json({ error: "workflow.json changed meanwhile: look at it again", changed: true }, 409);
        // a run going works from the workflow.json it started with: blocks change between runs
        if (readLocks(dir).length)
          return json({ error: "a run is going: change the blocks once it is over" }, 409);
        const op = body.op as EditOp;
        if (!op || typeof op !== "object" || !LISTS.includes(op.list))
          return json({ error: "bad change" }, 400);
        const file = join(dir, CONFIG_FILE);
        let out: ReturnType<typeof applyEdit>;
        try {
          out = applyEdit(readFileSync(file, "utf8"), op);
        } catch (err) {
          if (err instanceof EditError) return json({ error: err.message, problems: err.problems }, 422);
          throw err;
        }
        // written whole or not at all: a half-written file would be read as broken by a run starting now
        const tmp = `${file}.${process.pid}.tmp`;
        writeFileSync(tmp, out.text);
        renameSync(tmp, file);
        // a change made here is the user's own: a project they trusted stays trusted with its new commands
        const config = loadConfig(dir);
        if (p.trusted) {
          const s = load();
          s.trusted[dir] = { hash: config.hash, commands: commandsOf(config) };
          save(s);
        }
        return json({ ok: true, version: config.version, id: out.id, removed: out.removed });
      }
      case "POST /api/settings": {
        const p = project(str(body.dir));
        if (p instanceof Response) return p;
        const key = str(body.key) ?? "";
        const value = cleanValue(p.config, key, body.value);
        if (value === null) return json({ error: "bad setting" }, 400);
        writeSettings(p.config.dir, { ...readSettings(p.config.dir), [key]: value });
        return json({ ok: true, settings: effective(p.config, readSettings(p.config.dir)) });
      }
    }
    return undefined;
  };

  return async (req) => {
    const body = req.method === "POST" ? await readBody(req) : {};
    const res = await handleRoute(req, body);
    // an action on a project: its windows see the result now, not at the next second's check
    const dir = req.method === "POST" && typeof body.dir === "string" ? resolve(body.dir) : null;
    if (dir && res && res.status < 400) nudge(dir);
    return res;
  };
}

/** Everything the window shows for a project. */
async function snapshot({ config, trusted, previous }: Project, scheduler: Scheduler | undefined) {
  const state = computeState(config);
  return {
    project: {
      dir: config.dir,
      name: config.name,
      noun: config.item.noun,
      // which version of workflow.json this is: an edit applies to it (POST /api/edit)
      version: config.version,
      // script: whether its box offers "Script" (POST /api/open opens it); run and the rest: for editing
      before: config.before.map(({ id, label, hint, about, run, newItems, script }) => ({
        id,
        label,
        hint,
        about,
        run,
        newItems,
        script: script !== null,
      })),
      steps: config.steps.map(
        ({ id, label, hint, about, run, done, outputs, retryFrom, atATime, pauseBetween, script }) => ({
          id,
          label,
          about,
          hint,
          run,
          done,
          outputs: outputs.map((o) => o.label),
          retryFrom,
          atATime,
          pauseBetween,
          script: script !== null,
        }),
      ),
      after: config.after.map(({ id, label, hint, about, run, on, script }) => ({
        id,
        label,
        hint,
        about,
        run,
        on,
        script: script !== null,
      })),
      settings: config.settings,
      trusted,
      hash: config.hash,
      commands: trusted ? null : commandsOf(config),
      changes: trusted ? null : changes(previous, commandsOf(config)),
    },
    settings: effective(config, readSettings(config.dir)),
    state,
    // the runs going that are this process's own: Run on an end box can join them (RunHandle.alsoAfter),
    // Cancel take back what was asked of them
    here: activeRuns(config.dir).map((r) => r.runId),
    schedule: { ...(await scheduleOf(config, scheduler)), last: lastScheduled(config) },
  };
}

/** The project's schedule, or "not available" without a scheduler (tests that don't pass one). */
async function scheduleOf(config: Config, scheduler: Scheduler | undefined): Promise<ScheduleState> {
  if (scheduler) return scheduler.read(config.dir, config.name);
  return { available: false, why: "platform", on: false, ...DEFAULT_WHEN, next: null, unit: "" };
}

/** The last run the schedule started, in the words its notification used (null: none kept). */
function lastScheduled(config: Config) {
  const r = readRuns(config.dir).find((x) => x.info.by === "timer");
  if (!r) return null;
  const told = describe(config, summarize(config, r));
  return {
    runId: r.info.runId,
    started: r.info.started,
    ended: r.ended,
    title: told.title,
    body: told.body,
    ok: told.urgency !== "critical",
  };
}

/**
 * What changed since the user last trusted this project: commands added, removed or different. Null when
 * there is nothing to compare with (never trusted): the prompt then lists every command.
 */
export function changes(before: Command[] | null, now: Command[]) {
  if (!before) return null;
  const old = new Map(before.map((c) => [c.key, c]));
  const list: { label: string; before: string | null; after: string | null }[] = [];
  for (const c of now) {
    const o = old.get(c.key);
    if (!o) list.push({ label: c.label, before: null, after: c.run });
    else if (o.run !== c.run) list.push({ label: c.label, before: o.run, after: c.run });
    old.delete(c.key);
  }
  for (const o of old.values()) list.push({ label: o.label, before: o.run, after: null });
  return list;
}

/** The script of a block (before the items, for each item, or at the end), if it has one. */
function scriptOf(config: Config, step: string): string | null {
  return [...config.before, ...config.steps, ...config.after].find((s) => s.id === step)?.script ?? null;
}

/** The files a step's command reported for an item, from its latest attempt that reported any. */
function reportedOutputs(runs: ReturnType<typeof readRuns>, id: string, step: string) {
  for (const run of runs)
    for (const e of [...run.events].reverse())
      if (e.item === id && e.step === step && e.outputs?.length) return e.outputs;
  return [];
}

/** One item's trail: each step's status, its recent attempts (newest first) and its outputs. */
function trail(config: Config, id: string) {
  const state = computeState(config).items.find((i) => i.id === id) ?? null;
  const runs = readRuns(config.dir);
  return {
    id,
    title: state?.title ?? "",
    status: state?.status ?? "todo",
    aside: state?.aside ?? readAside(config.dir)[id] ?? null,
    steps: config.steps.map((step) => {
      const attempts: {
        runId: string;
        by: string;
        event: string;
        t: number;
        ms: number | null;
        error: string | null;
        note: string | null;
      }[] = [];
      for (const run of runs)
        for (const e of [...run.events].reverse())
          if (e.item === id && e.step === step.id && e.event !== "start" && attempts.length < 10)
            attempts.push({
              runId: run.info.runId,
              by: run.info.by,
              event: e.event,
              t: e.t,
              ms: e.ms ?? null,
              error: e.error ?? null,
              note: e.note ?? null,
            });
      const fileInfo = (rel: string) => {
        const st = existsSync(join(config.dir, rel)) ? statSync(join(config.dir, rel)) : null;
        return { size: st?.size ?? null, mtime: st?.mtimeMs ?? null };
      };
      return {
        id: step.id,
        state: state?.steps[step.id] ?? null,
        attempts,
        outputs: [
          ...step.outputs.map((o, i) => ({
            index: i,
            extra: false,
            label: o.label,
            file: fill(o.file, id),
            ...fileInfo(fill(o.file, id)),
          })),
          // files the command itself pointed at (optional API), from its latest attempt that did
          ...reportedOutputs(runs, id, step.id).map((o, i) => ({
            index: i,
            extra: true,
            label: o.label,
            file: o.file,
            ...fileInfo(o.file),
          })),
        ],
      };
    }),
  };
}

type Project = { config: Config; trusted: boolean; previous: Command[] | null };
type Loaded = Project | Response;

/** The live views open per project folder, each a function sending a fresh snapshot (if it changed). */
const watchers = new Map<string, Set<() => void>>();

/**
 * After an action (start, stop, a setting…), the windows see its effect at once instead of at the next
 * second's check; and again shortly after, for what takes a moment to settle (a stopped command ending).
 */
function nudge(dir: string): void {
  const send = () => {
    for (const tick of watchers.get(dir) ?? []) tick();
  };
  send();
  setTimeout(send, 250).unref?.();
  setTimeout(send, 900).unref?.();
}

/** Server-Sent Events: the whole snapshot whenever it changed, checked every pollMs while the window listens. */
function events(
  dir: string,
  reload: () => Loaded,
  scheduler: Scheduler | undefined,
  signal: AbortSignal,
  pollMs: number,
): Response {
  const encoder = new TextEncoder();
  let timer: ReturnType<typeof setInterval> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let last = "";
      // one snapshot at a time (asking systemd for the next run takes a moment): a tick meanwhile asks for
      // another after it, so what was just done still shows
      let busy = false;
      let again = false;
      const tick = async (): Promise<void> => {
        if (busy) {
          again = true;
          return;
        }
        busy = true;
        try {
          const p = reload();
          const data =
            p instanceof Response
              ? JSON.stringify({ error: "project unavailable" })
              : JSON.stringify(await snapshot(p, scheduler));
          if (data === last) return;
          last = data;
          try {
            controller.enqueue(encoder.encode(`event: state\ndata: ${data}\n\n`));
          } catch {
            clearInterval(timer); // the window went away
          }
        } finally {
          busy = false;
          if (again) {
            again = false;
            void tick();
          }
        }
      };
      void tick();
      timer = setInterval(() => void tick(), pollMs);
      const mine = watchers.get(dir) ?? new Set<() => void>();
      const nudged = () => void tick();
      mine.add(nudged);
      watchers.set(dir, mine);
      signal.addEventListener("abort", () => {
        clearInterval(timer);
        mine.delete(nudged);
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      });
    },
    cancel() {
      clearInterval(timer);
    },
  });
  return new Response(stream, {
    headers: { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" },
  });
}

/** The bytes of a log written since `from` (at most LIVE_CHUNK), cut on a whole character, and where to go on. */
export function readFrom(file: string, from: number): { text: string; next: number; size: number | null } {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    return { text: "", next: 0, size: null }; // not written yet: the command hasn't printed anything
  }
  try {
    const size = fstatSync(fd).size;
    const start = Number.isInteger(from) && from >= 0 && from <= size ? from : 0;
    const buf = Buffer.alloc(Math.min(LIVE_CHUNK, size - start));
    readSync(fd, buf, 0, buf.length, start);
    // don't cut a character in two: stop before an unfinished UTF-8 sequence (it comes with the next chunk)
    let end = buf.length;
    let back = 0;
    while (back < 4 && end - back - 1 >= 0 && (buf[end - back - 1] & 0xc0) === 0x80) back++;
    if (end - back - 1 >= 0) {
      const lead = buf[end - back - 1];
      const len = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
      if (len > back + 1) end -= back + 1;
    }
    return { text: buf.subarray(0, end).toString("utf8"), next: start + end, size };
  } finally {
    closeSync(fd);
  }
}

/** How much of a log one request of the live view brings at most. */
const LIVE_CHUNK = 256 * 1024;

function readText(file: string): {
  text: string | null;
  size: number | null;
  truncated: boolean;
  mtime: number | null;
} {
  try {
    const st = statSync(file);
    const buf = readFileSync(file);
    const cut = buf.length > MAX_TEXT;
    return {
      text: buf.subarray(0, MAX_TEXT).toString("utf8"),
      size: st.size,
      truncated: cut,
      mtime: st.mtimeMs,
    };
  } catch {
    return { text: null, size: null, truncated: false, mtime: null }; // not written (yet)
  }
}

function configError(err: unknown): Response {
  if (err instanceof ConfigError)
    return json({ error: "workflow.json has problems", problems: err.problems }, 422);
  return json({ error: (err as Error).message }, 500);
}

async function readBody(req: Request): Promise<Record<string, unknown>> {
  try {
    const v = (await req.json()) as unknown;
    return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
  } catch {
    return {}; // empty or not JSON: the route says what was missing
  }
}

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

function isDir(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function json(data: unknown, status = 200): Response {
  return Response.json(data, { status, headers: { "cache-control": "no-store" } });
}
