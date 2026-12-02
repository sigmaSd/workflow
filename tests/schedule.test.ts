// A project's schedule (src/schedule.ts) against a temp units folder and a fake systemctl, never the user's:
// the unit files and their OnCalendar, removal, names, the window's API (trust first, the state with the next
// run); and the command line's end-of-run summary (src/notify.ts, app/cli.ts --notify) with a fake notify-send.

import "./_env.ts";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vite-plus/test";
import { launcherDir, writeLauncher } from "../src/cli-launcher.ts";
import { loadConfig } from "../src/config.ts";
import { describe as describeRun, summarize } from "../src/notify.ts";
import { createRoutes } from "../src/routes.ts";
import { readRuns, releaseLock, takeLock } from "../src/runlog.ts";
import { startRun } from "../src/runner.ts";
import { noShell, useShell } from "../src/shell.ts";
import {
  nextRun,
  onCalendar,
  parseOnCalendar,
  type Result,
  Scheduler,
  serviceUnit,
  slug,
} from "../src/schedule.ts";

/** A test whose commands are sh (Workflow runs them in cmd.exe on Windows), or of systemd: not on Windows. */
const sh = test.skipIf(process.platform === "win32");

const root = fileURLToPath(
  new URL(
    `../node_modules/.cache/workflow-tests/schedule-${process.env.VITEST_POOL_ID ?? 0}/`,
    import.meta.url,
  ),
);
const cli = fileURLToPath(new URL("../app/cli.ts", import.meta.url));
let n = 0;

function fresh(): string {
  const base = join(root, `t${++n}`);
  rmSync(base, { recursive: true, force: true });
  mkdirSync(base, { recursive: true });
  return base;
}

/** A pipeline with a source, two steps and two end steps: "bad" fails at b, "wait" isn't ready at b. */
function project(base: string, name = "sample"): string {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "workflow.json"),
    JSON.stringify({
      name,
      item: { noun: ["thing", "things"] },
      items: ["out/{id}/a.txt"],
      find: { run: "printf 'one\\ntwo\\nbad\\nwait\\n'" },
      steps: [
        { id: "a", label: "A", run: "mkdir -p out/{id} && echo a > out/{id}/a.txt", done: "out/{id}/a.txt" },
        {
          id: "b",
          label: "Check",
          run: "case {id} in bad) echo 'step b broke'; exit 3;; wait) exit 75;; esac; echo b > out/{id}/b.txt",
          done: "out/{id}/b.txt",
        },
      ],
      after: [
        { id: "build", label: "Build", run: "touch built" },
        { id: "publish", label: "Publish", run: "touch published" },
      ],
    }),
  );
  return dir;
}

/** A Scheduler on a temp folder, with a systemctl that records its calls and knows the timers written there. */
function scheduler(
  base: string,
  opts: { platform?: NodeJS.Platform; systemd?: boolean; next?: number } = {},
) {
  const unitDir = join(base, "units");
  const calls: string[] = [];
  const systemctl = async (args: string[]): Promise<Result> => {
    calls.push(args.join(" "));
    if (args[0] === "show") return { code: opts.systemd === false ? 1 : 0, stdout: "262\n", stderr: "" };
    if (args[0] === "list-timers") {
      const unit = args.at(-1)!;
      const list = existsSync(join(unitDir, unit))
        ? [{ unit, next: opts.next === undefined ? null : opts.next * 1000, activates: "x.service" }]
        : [];
      return { code: 0, stdout: JSON.stringify(list), stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const s = new Scheduler({
    unitDir,
    systemctl,
    platform: opts.platform ?? "linux",
    node: () => "/opt/node/bin/node",
    cli,
    path: "/home/me/.local/bin:/usr/bin",
    dataDir: null,
  });
  return { s, unitDir, calls };
}

test("schedule: OnCalendar for every day, some days, one day, and back", () => {
  const all = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;
  expect(onCalendar({ time: "23:30", days: [...all] })).toBe("*-*-* 23:30:00");
  expect(onCalendar({ time: "07:05", days: ["Fri", "Mon", "Wed"] })).toBe("Mon,Wed,Fri *-*-* 07:05:00");
  expect(onCalendar({ time: "00:00", days: ["Sun"] })).toBe("Sun *-*-* 00:00:00");
  expect(parseOnCalendar("Mon,Wed,Fri *-*-* 07:05:00")).toEqual({
    time: "07:05",
    days: ["Mon", "Wed", "Fri"],
  });
  expect(parseOnCalendar("*-*-* 23:30:00")).toEqual({ time: "23:30", days: [...all] });
  expect(parseOnCalendar("daily")).toBeNull();
});

test("schedule: the next run comes from the days and the time, in local time", () => {
  const wed = new Date(2026, 11, 2, 22, 0).getTime(); // Wednesday 2 Dec 2026, 22:00
  const days = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;
  expect(nextRun({ time: "23:30", days: [...days] }, wed)).toBe(new Date(2026, 11, 2, 23, 30).getTime());
  expect(nextRun({ time: "21:00", days: [...days] }, wed)).toBe(new Date(2026, 11, 3, 21, 0).getTime());
  expect(nextRun({ time: "21:00", days: ["Wed"] }, wed)).toBe(new Date(2026, 11, 9, 21, 0).getTime());
  expect(nextRun({ time: "08:00", days: ["Mon", "Fri"] }, wed)).toBe(new Date(2026, 11, 4, 8, 0).getTime());
});

test("schedule: unit names are safe, short, and two projects with one name stay apart", () => {
  expect(slug("podcast")).toBe("podcast");
  expect(slug("../My Évil name; rm -rf /")).toBe("my-evil-name-rm-rf");
  expect(slug("فتاوى")).toBe("project");
  expect(slug("x".repeat(80))).toHaveLength(40);
  const { s } = scheduler(fresh());
  const a = s.unitName("/home/me/a/site", "site");
  expect(a).toMatch(/^workflow-site-[0-9a-f]{8}$/);
  expect(s.unitName("/home/me/b/site", "site")).not.toBe(a);
});

sh(
  "schedule: turning it on writes both units and enables the timer; off disables and removes them",
  async () => {
    const base = fresh();
    const dir = project(base);
    const { s, unitDir, calls } = scheduler(base);
    const state = await s.save(dir, "sample", { time: "07:05", days: ["Mon", "Wed", "Fri"] });
    const unit = s.unitName(dir, "sample");
    expect(state).toMatchObject({
      available: true,
      on: true,
      time: "07:05",
      days: ["Mon", "Wed", "Fri"],
      unit,
    });

    const timer = readFileSync(join(unitDir, `${unit}.timer`), "utf8");
    expect(timer).toContain("OnCalendar=Mon,Wed,Fri *-*-* 07:05:00\n");
    expect(timer).toContain("Persistent=true\n");
    expect(timer).toContain(`Unit=${unit}.service\n`);
    expect(timer).toContain("WantedBy=timers.target\n");
    expect(timer).toMatch(/^# Made by Workflow .* for the project "sample" in /);
    const service = readFileSync(join(unitDir, `${unit}.service`), "utf8");
    expect(service).toContain("Type=oneshot\n");
    expect(service).toContain(`WorkingDirectory=${dir}\n`);
    expect(service).toContain('Environment="PATH=/home/me/.local/bin:/usr/bin"\n');
    expect(service).toContain(
      `ExecStart="/opt/node/bin/node" "${cli}" "run" "${dir}" "--notify" "--by" "timer"\n`,
    );
    // nothing else from Workflow's environment
    expect(service.match(/^Environment=/gm)).toHaveLength(1);
    expect(calls).toEqual(
      expect.arrayContaining(["daemon-reload", `enable --now ${unit}.timer`, `restart ${unit}.timer`]),
    );

    // read back from the files, by another Scheduler (a restarted app)
    const again = await scheduler(base).s.read(dir, "sample");
    expect(again).toMatchObject({ on: true, time: "07:05", days: ["Mon", "Wed", "Fri"] });

    calls.length = 0;
    const off = await s.save(dir, "sample", null);
    expect(off).toMatchObject({ on: false, time: "23:30", next: null });
    expect(readdirSync(unitDir)).toEqual([]);
    expect(calls).toEqual(
      expect.arrayContaining([
        `disable --now ${unit}.timer`,
        `clean --what=state ${unit}.timer`,
        "daemon-reload",
      ]),
    );
  },
);

test("schedule: a project renamed keeps one timer, under its new name", async () => {
  const base = fresh();
  const dir = project(base);
  const { s, unitDir } = scheduler(base);
  await s.save(dir, "sample", { time: "23:30", days: ["Sun"] });
  await s.save(dir, "Renamed", { time: "23:30", days: ["Sun"] });
  expect(readdirSync(unitDir).sort()).toEqual([
    `${s.unitName(dir, "Renamed")}.service`,
    `${s.unitName(dir, "Renamed")}.timer`,
  ]);
});

test("schedule: odd characters in paths are quoted for systemd", () => {
  const unit = serviceUnit({
    dir: '/home/me/my "site" 100%',
    name: "50% off\n[Service]\nExecStart=/bin/evil",
    cli: "/opt/wf/app/cli.ts",
    node: "/opt/$HOME/node",
    path: "/usr/bin",
    dataDir: null,
  });
  expect(unit).toContain('WorkingDirectory=/home/me/my "site" 100%%\n');
  expect(unit).toContain(
    'ExecStart="/opt/$$HOME/node" "/opt/wf/app/cli.ts" "run" "/home/me/my \\"site\\" 100%%"',
  );
  // a line break in the name can't start a line of its own
  expect(unit).not.toMatch(/^ExecStart=\/bin\/evil/m);
  expect(unit.match(/^ExecStart=/gm)).toHaveLength(1);
});

sh("api: a project is scheduled only once trusted, and its state says when it runs next", async () => {
  const base = fresh();
  const dir = project(base);
  const next = new Date(2030, 0, 1, 23, 30).getTime();
  const { s, unitDir } = scheduler(base, { next });
  const routes = createRoutes({
    dataDir: join(base, "data"),
    version: "1",
    pickFolder: async () => null,
    openPath: async () => false,
    scheduler: s,
  });
  const call = async (method: string, path: string, body?: unknown) => {
    const res = (await routes(
      new Request(
        `http://127.0.0.1${path}`,
        body === undefined ? { method } : { method, body: JSON.stringify(body) },
      ),
    ))!;
    return { status: res.status, data: (await res.json()) as Record<string, any> };
  };
  const opened = await call("POST", "/api/projects/open", { dir });
  const state = async () =>
    (await call("GET", `/api/state?project=${encodeURIComponent(dir)}`)).data.schedule;
  expect(await state()).toMatchObject({
    available: true,
    on: false,
    time: "23:30",
    days: expect.any(Array),
    last: null,
  });

  const want = { dir, on: true, time: "23:30", days: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] };
  expect((await call("POST", "/api/schedule", want)).status).toBe(403);
  expect(existsSync(unitDir)).toBe(false);
  await call("POST", "/api/projects/trust", { dir, hash: opened.data.hash });
  expect((await call("POST", "/api/schedule", { ...want, time: "25:00" })).status).toBe(400);
  expect((await call("POST", "/api/schedule", { ...want, days: [] })).status).toBe(400);
  expect((await call("POST", "/api/schedule", { ...want, days: ["Funday"] })).status).toBe(400);
  const saved = await call("POST", "/api/schedule", want);
  expect(saved.status).toBe(200);
  expect(saved.data.schedule).toMatchObject({ on: true, next });
  expect(await state()).toMatchObject({ available: true, on: true, time: "23:30", next });

  // the last scheduled run, in the words of its notification
  await finished(startRun(loadConfig(dir), { items: "start", by: "timer" }));
  expect((await state()).last).toMatchObject({ ok: false, title: "sample: 2 things done, 1 failed" });

  expect((await call("POST", "/api/schedule", { dir, on: false })).data.schedule).toMatchObject({
    on: false,
  });
  expect(readdirSync(unitDir)).toEqual([]);
});

test("api: where systemd isn't there, scheduling says so and saves nothing", async () => {
  const base = fresh();
  const dir = project(base);
  for (const [opts, why] of [
    [{ platform: "darwin" as const }, "platform"],
    [{ systemd: false }, "systemd"],
  ] as const) {
    const { s, unitDir } = scheduler(base, opts);
    expect(await s.read(dir, "sample")).toMatchObject({ available: false, why, on: false });
    await expect(s.save(dir, "sample", { time: "23:30", days: ["Sun"] })).rejects.toThrow(/available/);
    expect(existsSync(unitDir)).toBe(false);
  }
});

async function finished(h: ReturnType<typeof startRun>) {
  if ("busy" in h) throw new Error("busy");
  await h.finished;
  return h;
}

sh("summary: new items, failures, waiting ones and the end steps, in plain words", async () => {
  const dir = project(fresh());
  const config = loadConfig(dir);
  const h = await finished(startRun(config, { items: "start", by: "terminal" }));
  const told = describeRun(
    config,
    summarize(
      config,
      readRuns(dir).find((r) => r.info.runId === h.runId)!,
    ),
  );
  expect(told.title).toBe("sample: 2 things done, 1 failed");
  expect(told.urgency).toBe("critical");
  expect(told.body).toEqual([
    "Found 4 new things.",
    "Done: one and two.",
    "Failed: bad at Check (step b broke).",
    "Waiting: wait at Check.",
    "Then: Build and Publish done.",
  ]);
  // the source finds "bad" and "wait" again: they aren't new
  const h1 = await finished(startRun(config, { items: "start", by: "terminal" }));
  const again = describeRun(
    config,
    summarize(
      config,
      readRuns(dir).find((r) => r.info.runId === h1.runId)!,
    ),
  );
  expect(again.body[0]).toBe("Found nothing new.");
  // nothing new the next time: the end steps don't run, and it says so
  const h2 = await finished(startRun(config, { items: ["one"], from: "a", only: "a", by: "terminal" }));
  const quiet = describeRun(
    config,
    summarize(
      config,
      readRuns(dir).find((r) => r.info.runId === h2.runId)!,
    ),
  );
  expect(quiet).toMatchObject({ title: "sample: 1 thing done", urgency: "normal" });
  expect(quiet.body.at(-1)).toBe("Build and Publish: not run this time.");
});

/** Runs the command line with a notify-send that writes down what it was asked to show. */
function runCli(dir: string, data: string, ...args: string[]) {
  const bin = join(data, "bin");
  mkdirSync(bin, { recursive: true });
  const log = join(data, "notify.log");
  rmSync(log, { force: true });
  writeFileSync(join(bin, "notify-send"), `#!/bin/sh\nprintf '%s\\0' "$@" > '${log}'\n`);
  chmodSync(join(bin, "notify-send"), 0o755);
  const r = spawnSync(process.execPath, [cli, "run", dir, ...args], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, WORKFLOW_DATA: data },
  });
  const sent = existsSync(log) ? readFileSync(log, "utf8").split("\0").slice(0, -1) : null;
  return { code: r.status, out: r.stdout, err: r.stderr, sent };
}

sh("cli --notify: a notification sums the run up, and the last line printed says the same", () => {
  const base = fresh();
  const dir = project(base);
  const r = runCli(dir, join(base, "data"), "--notify");
  expect(r.code).toBe(1); // an item failed
  expect(r.sent?.slice(0, 2)).toEqual(["--app-name=Workflow", "--urgency=critical"]);
  expect(r.sent?.at(-2)).toBe("sample: 2 things done, 1 failed");
  expect(r.sent?.at(-1)).toContain("Failed: bad at Check (step b broke).\nWaiting: wait at Check.");
  expect(r.out.trim().split("\n").at(-1)).toBe(
    "sample: 2 things done, 1 failed. Found 4 new things. Done: one and two. Failed: bad at Check (step b broke). Waiting: wait at Check. Then: Build and Publish done.",
  );
});

sh("cli --notify: refused because a run was already going, it says skipped and exits 0", () => {
  const base = fresh();
  const dir = project(base);
  takeLock(dir, "items", "someone-else"); // this process holds it: alive
  try {
    const r = runCli(dir, join(base, "data"), "--notify");
    expect(r.code).toBe(0);
    expect(r.out).toContain("skipped: a run was already going");
    expect(r.sent).toEqual([
      "--app-name=Workflow",
      "--urgency=low",
      expect.stringMatching(/--icon=/),
      "sample: skipped",
      "skipped: a run was already going",
    ]);
    // without --notify it stays an error for a terminal
    expect(runCli(dir, join(base, "data")).code).toBe(3);
  } finally {
    releaseLock(dir, "items", "someone-else");
  }
});

sh("cli --by timer: runs only a trusted project, and the run log says the timer started it", () => {
  const base = fresh();
  const dir = project(base);
  const data = join(base, "data");
  const refused = runCli(dir, data, "--notify", "--by", "timer");
  expect(refused.code).toBe(4);
  expect(refused.sent).toContain("sample: not run");
  expect(readRuns(dir)).toEqual([]);

  const config = loadConfig(dir);
  mkdirSync(data, { recursive: true });
  writeFileSync(
    join(data, "projects.json"),
    JSON.stringify({ recent: [dir], trusted: { [dir]: { hash: config.hash, commands: [] } }, last: dir }),
  );
  const ran = runCli(dir, data, "--notify", "--by", "timer");
  expect(ran.code).toBe(1);
  expect(readRuns(dir)[0].info.by).toBe("timer");
});

test.skipIf(process.platform === "win32")(
  "package: the launcher starts the command line with Electron as Node, and finds an AppImage renamed by an update",
  () => {
    const base = fresh();
    const apps = join(base, "Applications");
    mkdirSync(apps);
    // a stand-in for the AppImage: says how it was started
    const fake = '#!/bin/sh\necho "$0 node=$ELECTRON_RUN_AS_NODE icon=$WORKFLOW_ICON $*"\n';
    const old = join(apps, "Workflow-0.1.0-x86_64.AppImage");
    writeFileSync(old, fake, { mode: 0o755 });
    const icon = join(base, "icon.png");
    writeFileSync(icon, "png");
    const l = writeLauncher(launcherDir(join(base, "data")), old, icon, true);
    expect(l.program).toBe("/bin/sh");

    const start = () => spawnSync(l.program, [l.script, "run", "/home/me/my project"], { encoding: "utf8" });
    const load = join(base, "data", "cli", "load.mjs");
    const copy = join(base, "data", "cli", "icon.png");
    expect(start().stdout).toBe(`${old} node=1 icon=${copy} ${load} run /home/me/my project\n`);
    expect(readFileSync(copy, "utf8")).toBe("png");

    // updated under a new name: the old one is gone, the newest one beside it runs
    rmSync(old);
    const next = join(apps, "Workflow-0.2.0-x86_64.AppImage");
    writeFileSync(next, fake, { mode: 0o755 });
    expect(start().stdout).toBe(`${next} node=1 icon=${copy} ${load} run /home/me/my project\n`);
  },
);

sh(
  "package: a schedule saved from a package runs its launcher, not a checkout's node and app/cli.ts",
  async () => {
    const base = fresh();
    const dir = project(base);
    const launcher = writeLauncher(launcherDir(join(base, "data")), "/opt/Workflow/workflow", "", false);
    useShell({ ...noShell, cli: launcher });
    try {
      const s = new Scheduler({
        unitDir: join(base, "units"),
        systemctl: async () => ({ code: 0, stdout: "", stderr: "" }),
        platform: "linux",
        path: "/usr/bin",
        dataDir: null,
      });
      await s.save(dir, "sample", { time: "23:30", days: ["Mon"] });
      const service = readFileSync(join(base, "units", `${s.unitName(dir, "sample")}.service`), "utf8");
      expect(service).toContain(
        `ExecStart="/bin/sh" "${launcher.script}" "run" "${dir}" "--notify" "--by" "timer"\n`,
      );
    } finally {
      useShell(noShell);
    }
  },
);
