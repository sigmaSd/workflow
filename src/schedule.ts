// A project's schedule (docs/design.md, "Schedule"): Start on its own at a time of day, on some days of the
// week, even with the window closed. A systemd user timer does it, so it also runs at the next start-up when
// the computer was off at that time (Persistent=true). Per project, in ~/.config/systemd/user:
//   workflow-<slug>.service   oneshot: <node> <checkout>/app/cli.ts run <project> --notify --by timer
//                             (a package: /bin/sh <data>/cli/run.sh run …, src/cli-launcher.ts)
//   workflow-<slug>.timer     OnCalendar= from the days and the time
// The unit files are the truth: the schedule is read back from them, nothing else is stored. The window asks
// for changes through the server (src/routes.ts), never itself; systemctl and the units' folder are passed in,
// so the tests use a temp folder and a fake systemctl, and never touch the user's systemd.
//
// It replaces the timers projects installed for themselves (an install-timer script): the same idea
// (the PATH captured, Persistent=true, a notification at the end), in one place for every project.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { APP_DIR } from "./paths.ts";
import { cliLauncher } from "./shell.ts";

/** Days of the week as systemd writes them, Monday first (as the window lists them). */
export const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;
export type Day = (typeof DAYS)[number];

/** When Start runs on its own: "HH:MM", on these days. */
export type When = { time: string; days: Day[] };

/** What the window offers first: every evening at 23:30, the time projects' own timers used. */
export const DEFAULT_WHEN: When = { time: "23:30", days: [...DAYS] };

/** Why scheduling isn't available here: not Linux, no systemd user manager, no node, no CLI to run. */
export type Unavailable = "platform" | "systemd" | "node" | "cli";

export type ScheduleState = {
  available: boolean;
  why: Unavailable | null;
  on: boolean;
  /** The schedule's time and days (the defaults when it is off: what the window offers). */
  time: string;
  days: Day[];
  /** When it runs next (ms since 1970): systemd's answer, else worked out from the days and time. */
  next: number | null;
  /** The units' name, without .timer or .service. */
  unit: string;
};

export type Result = { code: number; stdout: string; stderr: string };

export type SchedulerOptions = {
  /** Where the units go (default: ~/.config/systemd/user, or under XDG_CONFIG_HOME). */
  unitDir?: string;
  /** `systemctl --user <args>` (default: the real one). */
  systemctl?: (args: string[]) => Promise<Result>;
  platform?: NodeJS.Platform;
  /**
   * The program that runs the CLI, as an absolute path (default: a package's launcher's /bin/sh, else the first
   * `node` on PATH, at save time).
   */
  node?: () => string | null;
  /** The CLI the timer runs (default: a package's launcher, src/cli-launcher.ts; else app/cli.ts). */
  cli?: string;
  /** The PATH the timer's run gets (default: the one Workflow runs with, which its own runs use too). */
  path?: string;
  /** Workflow's data folder when it isn't the usual one (WORKFLOW_DATA): the timer's run checks trust there. */
  dataDir?: string | null;
};

/** Saving refused because scheduling isn't available here. */
export class ScheduleError extends Error {
  why: Unavailable;
  constructor(why: Unavailable) {
    super(`scheduling isn't available here (${why})`);
    this.why = why;
  }
}

/** How long systemd's "next run" is trusted before asking again (the window asks every second). */
const NEXT_TTL_MS = 30_000;

export class Scheduler {
  #unitDir: string;
  #systemctl: (args: string[]) => Promise<Result>;
  #platform: NodeJS.Platform;
  #node: () => string | null;
  #cliOpt: string | undefined;
  #path: string;
  #dataDir: string | null;
  /** Whether the user's systemd answers, asked once. */
  #systemd: Promise<boolean> | null = null;
  /** systemd's next run per unit, with the timer file it was asked for (its time and size) and when. */
  #next = new Map<string, { file: string; asked: number; next: number | null }>();
  /** Saves one after the other: two at once would write and enable over each other. */
  #queue: Promise<unknown> = Promise.resolve();

  constructor(opts: SchedulerOptions = {}) {
    this.#unitDir =
      opts.unitDir ?? join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd", "user");
    this.#systemctl = opts.systemctl ?? ((args) => run("systemctl", ["--user", ...args]));
    this.#platform = opts.platform ?? process.platform;
    this.#path = opts.path ?? process.env.PATH ?? "/usr/bin:/bin";
    this.#node = opts.node ?? (() => cliLauncher()?.program ?? findOnPath("node", this.#path));
    this.#cliOpt = opts.cli;
    this.#dataDir = opts.dataDir === undefined ? (process.env.WORKFLOW_DATA ?? null) : opts.dataDir;
  }

  /** The CLI the units run: asked each time, since the shell says which once it has started. */
  get #cli(): string {
    return this.#cliOpt ?? cliLauncher()?.script ?? join(APP_DIR, "app", "cli.ts");
  }

  /** Null when a schedule can be set here, else why not. */
  async unavailable(): Promise<Unavailable | null> {
    if (this.#platform !== "linux") return "platform";
    this.#systemd ??= this.#systemctl(["show", "--property=Version", "--value"]).then(
      (r) => r.code === 0,
      () => false,
    );
    if (!(await this.#systemd)) return "systemd";
    if (!existsSync(this.#cli)) return "cli";
    return null;
  }

  /** The units' name for a project: its name made safe, and a short hash of its folder (two with one name). */
  unitName(dir: string, name: string): string {
    return `workflow-${slug(name)}-${folderHash(dir)}`;
  }

  /** The project's schedule, from its unit files, and when it runs next. */
  async read(dir: string, name: string): Promise<ScheduleState> {
    const why = await this.unavailable();
    const found = this.#found(dir);
    const unit = found ?? this.unitName(dir, name);
    const base = { available: why === null, why, unit };
    if (!found) return { ...base, on: false, ...DEFAULT_WHEN, next: null };
    const text = readText(join(this.#unitDir, `${found}.timer`)) ?? "";
    const when = parseOnCalendar(/^OnCalendar=(.*)$/m.exec(text)?.[1] ?? "") ?? DEFAULT_WHEN;
    const next = (why === null ? await this.#nextOf(found) : null) ?? nextRun(when, Date.now());
    return { ...base, on: true, ...when, next };
  }

  /** Writes and enables the project's units (`when`), or disables and removes them (null). */
  save(dir: string, name: string, when: When | null): Promise<ScheduleState> {
    const job = this.#queue.then(() => this.#save(dir, name, when));
    this.#queue = job.catch(() => {}); // the next save goes on whatever this one did
    return job;
  }

  async #save(dir: string, name: string, when: When | null): Promise<ScheduleState> {
    const why = await this.unavailable();
    if (why) throw new ScheduleError(why);
    const unit = this.unitName(dir, name);
    // the project renamed since: its units under the old name go, whatever comes next
    for (const old of this.#all(dir)) if (old !== unit || !when) await this.#remove(old);
    if (when) {
      const node = this.#node();
      if (!node) throw new ScheduleError("node");
      if (/[\n\r]/.test(dir + node + this.#cli + this.#path))
        throw new Error("a path with a line break can't go in a unit file");
      mkdirSync(this.#unitDir, { recursive: true });
      const made = { dir, name, cli: this.#cli };
      writeFileSync(
        join(this.#unitDir, `${unit}.service`),
        serviceUnit({ ...made, node, path: this.#path, dataDir: this.#dataDir }),
      );
      writeFileSync(join(this.#unitDir, `${unit}.timer`), timerUnit({ ...made, unit, when }));
      await this.#check(["daemon-reload"]);
      await this.#check(["enable", "--now", `${unit}.timer`]);
      // already going (a schedule changed): it takes its new time now rather than after its next run
      await this.#check(["restart", `${unit}.timer`]);
    }
    this.#next.clear();
    return this.read(dir, name);
  }

  /** Disables a unit's timer and deletes both files (a run going on is left to finish). */
  async #remove(unit: string): Promise<void> {
    await this.#systemctl(["disable", "--now", `${unit}.timer`]);
    // Persistent= keeps the last run's time in ~/.local/share/systemd/timers: it would outlive the unit, and
    // make a schedule turned on again under that name catch up a "missed" run at once
    await this.#systemctl(["clean", "--what=state", `${unit}.timer`]);
    rmSync(join(this.#unitDir, `${unit}.timer`), { force: true });
    rmSync(join(this.#unitDir, `${unit}.service`), { force: true });
    await this.#systemctl(["daemon-reload"]);
    // a failed last run would leave the service listed (as not found) until the next boot
    await this.#systemctl(["reset-failed", `${unit}.service`, `${unit}.timer`]);
  }

  async #check(args: string[]): Promise<void> {
    const r = await this.#systemctl(args);
    if (r.code !== 0) throw new Error(`systemctl --user ${args.join(" ")}: ${r.stderr.trim() || r.code}`);
  }

  /** The project's units in the folder (one, normally; two right after a rename), by its folder's hash. */
  #all(dir: string): string[] {
    const end = `-${folderHash(dir)}.timer`;
    let files: string[];
    try {
      files = readdirSync(this.#unitDir);
    } catch {
      return []; // no units folder yet: nothing scheduled
    }
    return files.filter((f) => f.startsWith("workflow-") && f.endsWith(end)).map((f) => f.slice(0, -6));
  }

  #found(dir: string): string | null {
    return this.#all(dir)[0] ?? null;
  }

  /** systemd's next run for a timer (null: it has none, or didn't say), asked again every NEXT_TTL_MS. */
  async #nextOf(unit: string): Promise<number | null> {
    const file = fileKey(join(this.#unitDir, `${unit}.timer`));
    const now = Date.now();
    const known = this.#next.get(unit);
    if (known && known.file === file && now - known.asked < NEXT_TTL_MS && (known.next ?? now) >= now)
      return known.next;
    let next: number | null = null;
    try {
      const r = await this.#systemctl(["list-timers", "--all", "--output=json", `${unit}.timer`]);
      const list = JSON.parse(r.stdout) as { unit: string; next: number | null }[];
      const us = list.find((t) => t.unit === `${unit}.timer`)?.next;
      next = typeof us === "number" && us > 0 ? Math.round(us / 1000) : null;
    } catch {
      /* an older systemd without JSON output: the caller works it out from the days and time */
    }
    this.#next.set(unit, { file, asked: now, next });
    return next;
  }
}

/** A project's name as a unit name part: lower-case letters, digits and dashes, short ("project" if none). */
export function slug(name: string): string {
  const s = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "") // é → e, not e-
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  return s || "project";
}

/** 8 hex digits of the folder's hash: keeps two projects with one name apart, and finds a renamed one's units. */
export function folderHash(dir: string): string {
  return createHash("sha256").update(dir).digest("hex").slice(0, 8);
}

/** systemd's OnCalendar for a schedule: "*-*-* 23:30:00" every day, "Mon,Wed *-*-* 07:05:00" on some. */
export function onCalendar(when: When): string {
  const days = DAYS.filter((d) => when.days.includes(d));
  return `${days.length === DAYS.length ? "" : `${days.join(",")} `}*-*-* ${when.time}:00`;
}

/** The schedule back from an OnCalendar this file wrote (null: written some other way). */
export function parseOnCalendar(value: string): When | null {
  const m = /^(?:([A-Za-z,]+) )?\*-\*-\* (\d{2}:\d{2})(?::00)?$/.exec(value.trim());
  if (!m || !TIME_RE.test(m[2])) return null;
  if (!m[1]) return { time: m[2], days: [...DAYS] };
  const days = m[1].split(",");
  if (!days.every((d): d is Day => (DAYS as readonly string[]).includes(d))) return null;
  return { time: m[2], days: DAYS.filter((d) => days.includes(d)) };
}

export const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** A schedule from the window, checked: a valid time, and at least one known day (each once, in order). */
export function cleanWhen(time: unknown, days: unknown): When | null {
  if (typeof time !== "string" || !TIME_RE.test(time) || !Array.isArray(days)) return null;
  if (!days.length || !days.every((d) => (DAYS as readonly unknown[]).includes(d))) return null;
  return { time, days: DAYS.filter((d) => days.includes(d)) };
}

/** The next time a schedule comes up after `now` (local time), for when systemd doesn't say. */
export function nextRun(when: When, now: number): number | null {
  const [hh, mm] = when.time.split(":").map(Number);
  const day = new Date(now);
  for (let k = 0; k <= 7; k++) {
    const t = new Date(day.getFullYear(), day.getMonth(), day.getDate() + k, hh, mm);
    // getDay: 0 is Sunday; DAYS starts on Monday
    if (t.getTime() > now && when.days.includes(DAYS[(t.getDay() + 6) % 7])) return t.getTime();
  }
  return null;
}

/** "every day at 23:30", "Mon, Wed at 07:05": for the units' descriptions (the window words its own). */
function describeWhen(when: When): string {
  return `${when.days.length === DAYS.length ? "every day" : when.days.join(", ")} at ${when.time}`;
}

type Made = { dir: string; name: string; cli: string };

/** The comment heading both files: who made them, for which project, and where to change them. */
function heading({ dir, name, cli }: Made): string[] {
  return [
    `# Made by Workflow (${oneLine(cli)}) for the project "${oneLine(name)}" in ${oneLine(dir)}.`,
    "# Workflow writes and removes this file when its schedule is changed in the window (the clock next to",
    "# Start): change it there, changes made here by hand are lost.",
  ];
}

export function serviceUnit(o: Made & { node: string; path: string; dataDir: string | null }): string {
  return [
    ...heading(o),
    "# It runs Start as the window would, then shows a notification saying how it went. Only PATH is passed on",
    "# (the one Workflow ran with, so node, pnpm and the steps' tools are found), and WORKFLOW_DATA when",
    "# Workflow's data isn't in its usual place (the run checks there that the project is still trusted).",
    "",
    "[Unit]",
    `Description=${spec(`Workflow: ${oneLine(o.name)} (Start on its schedule)`)}`,
    "",
    "[Service]",
    "Type=oneshot",
    `WorkingDirectory=${spec(o.dir)}`,
    `Environment=${quoted(`PATH=${o.path}`, false)}`,
    ...(o.dataDir ? [`Environment=${quoted(`WORKFLOW_DATA=${o.dataDir}`, false)}`] : []),
    `ExecStart=${[o.node, o.cli, "run", o.dir, "--notify", "--by", "timer"].map((a) => quoted(a, true)).join(" ")}`,
    "",
  ].join("\n");
}

export function timerUnit(o: Made & { unit: string; when: When }): string {
  return [
    ...heading(o),
    "# Persistent: when the computer was off at that time, it runs at the next start-up.",
    "",
    "[Unit]",
    `Description=${spec(`Workflow: ${oneLine(o.name)}, ${describeWhen(o.when)}`)}`,
    "",
    "[Timer]",
    `OnCalendar=${onCalendar(o.when)}`,
    "Persistent=true",
    `Unit=${o.unit}.service`,
    "",
    "[Install]",
    "WantedBy=timers.target",
    "",
  ].join("\n");
}

/** One line of text for a comment or description: a line break there would start a line of the unit. */
// eslint-disable-next-line no-control-regex -- control characters are what it removes
const oneLine = (s: string) => s.replace(/[\u0000-\u001f\u007f]+/g, " ");
/** systemd expands %x in most values: a literal % is %%. */
const spec = (s: string) => s.replace(/%/g, "%%");

/**
 * A value in double quotes, as ExecStart= and Environment= read them: backslash and quote escaped, % doubled,
 * and on a command line `$` doubled too (systemd expands $VAR there, not in Environment=).
 */
function quoted(s: string, command: boolean): string {
  let v = spec(s.replace(/\\/g, "\\\\").replace(/"/g, '\\"'));
  if (command) v = v.replace(/\$/g, "$$$$");
  return `"${v}"`;
}

/** The first executable `cmd` on a PATH, as an absolute path. */
export function findOnPath(cmd: string, path: string): string | null {
  for (const d of path.split(delimiter)) {
    if (!d.startsWith("/")) continue; // a relative entry would mean something else from the timer's folder
    try {
      accessSync(join(d, cmd), constants.X_OK);
      return join(d, cmd);
    } catch {
      /* not here */
    }
  }
  return null;
}

/** Runs a program and gives back its exit code and output (127 when it isn't there), never throwing. */
export function run(cmd: string, args: string[], timeoutMs = 15_000): Promise<Result> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const e = err as (NodeJS.ErrnoException & { code?: number | string }) | null;
      const code = !e ? 0 : typeof e.code === "number" ? e.code : e.code === "ENOENT" ? 127 : 1;
      resolve({ code, stdout: String(stdout), stderr: String(stderr || e?.message || "") });
    });
  });
}

function readText(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null; // removed in between
  }
}

/** A file's time and size: changes when Workflow writes it again. */
function fileKey(file: string): string {
  try {
    const st = statSync(file);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "";
  }
}
