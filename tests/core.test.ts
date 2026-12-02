// The core on a small throwaway project (a scratch folder per test): workflow.json checking, finding items,
// a run through find → steps → after steps, the statuses that come out, stale steps, the locks (two runs at once), Stop, settings.

import "./_env.ts";
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vite-plus/test";
import { ConfigError, listIds, loadConfig } from "../src/config.ts";
import { readRuns, writeSettings } from "../src/runlog.ts";
import { startRun, type RunHandle } from "../src/runner.ts";
import { computeState } from "../src/state.ts";

/** A test whose commands are sh (Workflow runs them in cmd.exe on Windows), or of systemd: not on Windows. */
const sh = test.skipIf(process.platform === "win32");

const root = fileURLToPath(
  new URL(
    `../node_modules/.cache/workflow-tests/projects-${process.env.VITEST_POOL_ID ?? 0}/`,
    import.meta.url,
  ),
);
let n = 0;

/** A fresh project folder with this workflow.json (an object is written as JSON). */
function project(config: unknown = sample()): string {
  const dir = join(root, `p${++n}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "workflow.json"), typeof config === "string" ? config : JSON.stringify(config));
  return dir;
}

function sample() {
  return {
    name: "sample",
    item: { noun: ["thing", "things"], title: { file: "out/{id}/meta.json", field: "title" } },
    items: ["out/{id}/a.txt"],
    // "bad" fails at b, "wait" is not ready at b, "slow" takes a while at b
    find: { run: "printf 'one\\tFirst one\\ntwo\\nbad\\nwait\\n'; echo 'not an id!'" },
    steps: [
      {
        id: "a",
        label: "A",
        run: `mkdir -p out/{id} && echo '{"title":"T {id}"}' > out/{id}/meta.json && echo a > out/{id}/a.txt`,
        done: "out/{id}/a.txt",
        outputs: [{ label: "A", file: "out/{id}/a.txt" }],
      },
      {
        id: "b",
        label: "B",
        run: `case {id} in bad) echo 'step b broke'; exit 3;; wait) exit 75;; slow) sleep 30;; esac; echo "$GREETING" > out/{id}/b.txt`,
        done: "out/{id}/b.txt",
      },
    ],
    after: [
      { id: "build", label: "Build", run: "touch built" },
      { id: "publish", label: "Publish", run: "touch published", optional: true },
    ],
    settings: [
      {
        id: "greeting",
        label: "Greeting",
        step: "b",
        choices: [
          { label: "Hello", env: { GREETING: "hello" } },
          { label: "Salam", env: { GREETING: "salam" } },
        ],
      },
    ],
  };
}

async function finish(h: ReturnType<typeof startRun>): Promise<RunHandle> {
  if ("busy" in h) throw new Error("busy");
  await h.finished;
  return h;
}

test("config: a valid workflow.json loads with defaults", () => {
  const c = loadConfig(project());
  expect(c.name).toBe("sample");
  expect(c.steps.map((s) => s.id)).toEqual(["a", "b"]);
  expect(c.after.find((a) => a.id === "publish")?.on).toBe(true);
  expect(c.settings[0]).toMatchObject({ kind: "choice", default: "Hello" });
  expect(c.hash).toMatch(/^[0-9a-f]{64}$/);
});

test("config: comments are allowed, and every problem is listed at once", () => {
  const dir = project(`{
    // a comment
    "name": "x", "items": ["../outside/{id}"],
    "steps": [{ "id": "A", "run": "echo" }, { "id": "b", "run": "echo {id}", "done": "/etc/{id}" }]
  }`);
  let err: unknown;
  try {
    loadConfig(dir);
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(ConfigError);
  const problems = (err as ConfigError).problems.join("\n");
  expect(problems).toContain("items[0]");
  expect(problems).toContain(`steps[0]: "id"`);
  expect(problems).toContain("steps[1].done");
});

test("config: listIds finds items by their path template", () => {
  const dir = project();
  for (const id of ["x1", "x2"]) {
    mkdirSync(join(dir, "out", id), { recursive: true });
    writeFileSync(join(dir, "out", id, "a.txt"), "");
  }
  mkdirSync(join(dir, "out", "empty"), { recursive: true }); // no a.txt: not an item
  expect(listIds(dir, "out/{id}/a.txt").sort()).toEqual(["x1", "x2"]);
  expect(listIds(dir, "missing/{id}.json")).toEqual([]);
});

sh("run: new items go through find, the steps and the after steps", async () => {
  const dir = project();
  const config = loadConfig(dir);
  await finish(startRun(config, { items: "start", by: "terminal" }));

  const state = computeState(config);
  const by = Object.fromEntries(state.items.map((i) => [i.id, i]));
  expect(Object.keys(by).sort()).toEqual(["bad", "one", "two", "wait"]);
  expect(by.one.status).toBe("done");
  expect(by.one.title).toBe("T one"); // from out/one/meta.json, written by step a
  expect(by.bad.status).toBe("failed");
  expect(by.bad.at).toBe("b");
  expect(by.bad.steps.b.error).toContain("step b broke");
  expect(by.wait.status).toBe("waiting");
  expect(state.counts.b).toMatchObject({ done: 2, failed: 1, waiting: 1 });
  expect(readFileSync(join(dir, "out/one/b.txt"), "utf8").trim()).toBe("hello"); // the setting's default
  expect(existsSync(join(dir, "built"))).toBe(true);
  expect(existsSync(join(dir, "published"))).toBe(true);
  expect(state.after.build.status).toBe("done");
  expect(state.runs).toEqual([]); // over, lock released
});

sh(
  "run: a step done again makes the next one stale; failed items can be rerun with other settings",
  async () => {
    const dir = project();
    const config = loadConfig(dir);
    await finish(startRun(config, { items: ["one"], by: "terminal" }));
    const later = new Date(Date.now() + 5000);
    utimesSync(join(dir, "out/one/a.txt"), later, later);
    expect(computeState(config).items[0].steps.b.status).toBe("stale");

    writeSettings(dir, { greeting: "Salam", "after.publish": false });
    await finish(startRun(config, { items: ["one"], from: "b", by: "window" }));
    expect(readFileSync(join(dir, "out/one/b.txt"), "utf8").trim()).toBe("salam");
    const last = readRuns(dir)[0];
    expect(last.info.env).toEqual({ GREETING: "salam" });
    expect(last.events.find((e) => e.step === "publish")?.event).toBe("skipped"); // switched off
  },
);

sh("run: one items run at a time per project, and Stop ends a running command", async () => {
  const dir = project();
  const config = loadConfig(dir);
  const h = startRun(config, { items: ["slow"], by: "window" });
  if ("busy" in h) throw new Error("busy");
  await new Promise((r) => setTimeout(r, 300));
  expect(computeState(config).runs[0]?.running).toMatchObject([{ item: "slow", step: "b" }]);
  const second = startRun(config, { items: ["one"], by: "terminal" });
  expect("busy" in second && second.busy.runId).toBe(h.runId);

  const t0 = Date.now();
  h.stop();
  await h.finished;
  expect(Date.now() - t0).toBeLessThan(4000);
  const slow = computeState(config).items.find((i) => i.id === "slow")!;
  expect(slow.steps.b).toMatchObject({ status: "failed", error: "stopped" });
  expect(existsSync(join(dir, "built"))).toBe(false); // nothing new done: no after steps
});

sh(
  "run: an earlier step alone doesn't trigger the after steps (nothing new to build or publish)",
  async () => {
    const dir = project();
    const config = loadConfig(dir);
    await finish(startRun(config, { items: ["one"], only: "a", by: "window" }));
    expect(existsSync(join(dir, "out/one/a.txt"))).toBe(true);
    expect(existsSync(join(dir, "built"))).toBe(false);
    expect(readRuns(dir)[0].events.find((e) => e.step === "build")?.event).toBe("skipped");
  },
);

sh("state: a running step shows its latest output line, and how far when it prints a count", async () => {
  const dir = project({
    name: "p",
    items: ["out/{id}"],
    steps: [
      {
        id: "count",
        run: "mkdir -p out; printf 'starting\\n  done 3/10  done 7/10'; sleep 30; touch out/{id}",
      },
    ],
  });
  const config = loadConfig(dir);
  const h = startRun(config, { items: ["x"], by: "window" });
  if ("busy" in h) throw new Error("busy");
  await new Promise((r) => setTimeout(r, 400));
  const [now] = computeState(config).runs[0].running;
  expect(now).toMatchObject({
    item: "x",
    step: "count",
    line: "done 3/10  done 7/10",
    progress: { done: 7, total: 10 },
  });
  h.stop();
  await h.finished;
});

sh(
  "run: a step limited to 1 takes one item at a time, with its pause, while a step without a limit takes all",
  async () => {
    // each command appends "<step> start|end <ms>" to a shared file; overlaps are read back from it
    const stamp = (step: string) =>
      `echo "${step} start $(node -p 'Date.now()')" >> times && sleep 0.3 && echo "${step} end $(node -p 'Date.now()')" >> times`;
    const dir = project({
      name: "limits",
      items: ["out/{id}"],
      steps: [
        { id: "slow", run: `${stamp("slow")} # {id}`, atATime: 1, pauseBetween: 0.2 },
        { id: "free", run: `${stamp("free")} && mkdir -p out && touch out/{id}` },
      ],
    });
    const config = loadConfig(dir);
    const t0 = Date.now();
    await finish(startRun(config, { items: ["a", "b", "c"], by: "terminal" }));
    const lines = readFileSync(join(dir, "times"), "utf8")
      .trim()
      .split("\n")
      .map((l) => l.split(" "));
    const intervals = (step: string) => {
      const starts = lines.filter(([s, e]) => s === step && e === "start").map(([, , t]) => Number(t));
      const ends = lines.filter(([s, e]) => s === step && e === "end").map(([, , t]) => Number(t));
      return starts.map((st, i) => [st, ends[i]] as const);
    };
    const slow = intervals("slow");
    expect(slow).toHaveLength(3);
    for (let i = 1; i < slow.length; i++) {
      expect(slow[i][0]).toBeGreaterThanOrEqual(slow[i - 1][1]); // one at a time: never overlapping
      expect(slow[i][0] - slow[i - 1][0]).toBeGreaterThanOrEqual(190); // and pauseBetween from start to start
    }
    // the assembly line: item a's "free" step ran while b was at "slow"
    const [aFree] = intervals("free");
    expect(aFree[0]).toBeLessThan(slow[1][1]);
    expect(computeState(config).items.every((i) => i.status === "done")).toBe(true);
    expect(Date.now() - t0).toBeLessThan(5000);
  },
);

sh(
  "api for scripts: notes, progress, waiting with a retry time and outputs reach the state; outside files don't",
  async () => {
    const sdk = fileURLToPath(new URL("../sdk/workflow.ts", import.meta.url));
    const node = (code: string) => `node --input-type=module -e '${code.replaceAll("'", "'\\''")}'`;
    const dir = project({
      name: "api",
      items: ["out/{id}.txt"],
      steps: [
        {
          id: "work",
          run: node(
            `const w = await import("${sdk}");
           if (w.item === "later") { w.waiting("not ready yet", { retryAfterSeconds: 3600 }); process.exit(w.WAIT); }
           const fs = await import("node:fs"); fs.mkdirSync("out", { recursive: true });
           fs.writeFileSync("out/" + w.item + ".txt", "x"); fs.writeFileSync("out/" + w.item + ".extra", "more");
           w.progress(2, 2, "things"); w.note("3 things for " + w.item + " at " + w.step);
           w.output("Extra", "out/" + w.item + ".extra"); w.output("Outside", "../../etc/passwd");`,
          ),
          done: "out/{id}.txt",
        },
      ],
    });
    const config = loadConfig(dir);
    await finish(startRun(config, { items: ["now", "later"], by: "terminal" }));
    const by = Object.fromEntries(computeState(config).items.map((i) => [i.id, i]));
    expect(by.now.steps.work.note).toBe("3 things for now at work");
    expect(by.now.note).toBe("3 things for now at work");
    expect(by.later.status).toBe("waiting");
    expect(by.later.steps.work.error).toBe("not ready yet"); // the reason, not the tail of the log
    expect(by.later.steps.work.retryAfter).toBeGreaterThan(Date.now() + 3500_000);
    const done = readRuns(dir)[0].events.find(
      (e) => e.item === "now" && e.event === "done" && e.step === "work",
    );
    expect(done?.outputs).toEqual([{ label: "Extra", file: "out/now.extra" }]); // the outside path was dropped
  },
);

sh("api for scripts: outside Workflow the helper prints readable lines instead", async () => {
  const { execFileSync } = await import("node:child_process");
  const sdk = fileURLToPath(new URL("../sdk/workflow.ts", import.meta.url));
  const env = { ...process.env };
  delete env.WORKFLOW_EVENTS;
  const r = execFileSync(
    "node",
    [
      "--input-type=module",
      "-e",
      `const w = await import("${sdk}"); w.progress(5, 5, "files"); w.note("all good");`,
    ],
    { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  expect(r).toBe(""); // nothing on stdout: a script's own output stays clean
});

sh(
  "run: start takes the source's new items and the unfinished ones, but not those waiting for a later time",
  async () => {
    const sdk = fileURLToPath(new URL("../sdk/workflow.ts", import.meta.url));
    const dir = project({
      name: "start",
      items: ["out/{id}.txt"],
      find: { run: "printf 'fresh\\n'", label: "New things" },
      steps: [
        {
          id: "make",
          // "old" fails the first time (a marker file), "later" waits with a retry time an hour away
          run: `case {id} in old) [ -e retry-ok ] || { touch retry-ok; exit 1; };; later) node --input-type=module -e 'const w = await import("${sdk}"); w.waiting("not yet", { retryAfterSeconds: 3600 })'; exit 75;; esac; mkdir -p out && touch out/{id}.txt`,
          done: "out/{id}.txt",
        },
      ],
    });
    const config = loadConfig(dir);
    expect(config.before[0]).toMatchObject({ id: "find", label: "New things", newItems: true });
    await finish(startRun(config, { items: ["old", "later"], by: "terminal" }));
    expect(
      computeState(config)
        .items.map((i) => `${i.id}:${i.status}`)
        .sort(),
    ).toEqual(["later:waiting", "old:failed"]);

    await finish(startRun(config, { items: "start", by: "window" }));
    const plan = readRuns(dir)[0].events.find((e) => e.step === "_plan")?.plan;
    expect(plan).toEqual(["fresh", "old"]); // the new one first, then the failed one; "later" isn't due yet
    const by = Object.fromEntries(computeState(config).items.map((i) => [i.id, i.status]));
    expect(by).toEqual({ fresh: "done", old: "done", later: "waiting" });
  },
);

test("end steps: with Auto off they wait, and Run runs one and the Auto ones after it", async () => {
  const dir = project();
  const config = loadConfig(dir);
  // a long batch: build and publish switched off, each switch on its own
  writeSettings(dir, { "after.build": false, "after.publish": false });
  await finish(startRun(config, { items: ["one"], by: "window" }));
  expect(existsSync(join(dir, "built"))).toBe(false);
  expect(existsSync(join(dir, "published"))).toBe(false);
  // the batch is over: publish on Auto again, then Run on build
  writeSettings(dir, { "after.build": false, "after.publish": true });
  await finish(startRun(config, { items: [], afterFrom: "build", by: "window" }));
  expect(existsSync(join(dir, "built"))).toBe(true); // asked for by name, even though off
  expect(existsSync(join(dir, "published"))).toBe(true); // Auto, so it follows
  expect(readRuns(dir)[0].events.find((e) => e.step === "_plan")?.plan).toEqual([]);
});

test("done means every step done: an item with only its last file is still to do, and Start takes it", async () => {
  const dir = project();
  mkdirSync(join(dir, "out", "imported"), { recursive: true });
  writeFileSync(join(dir, "out", "imported", "b.txt"), "from somewhere else");
  writeFileSync(join(dir, "out", "imported", "a.txt"), ""); // makes it an item (items: out/{id}/a.txt)…
  utimesSync(join(dir, "out", "imported", "a.txt"), new Date(Date.now() + 5000), new Date(Date.now() + 5000)); // …newer than b
  const config = loadConfig(dir);
  const before = computeState(config).items.find((i) => i.id === "imported")!;
  expect(before.status).toBe("stale"); // b is older than a: not done
  await finish(startRun(config, { items: "start", by: "terminal" }));
  expect(readRuns(dir)[0].events.find((e) => e.step === "_plan")?.plan).toContain("imported");
});

sh("retryFrom: a failed check goes back to the step it checks", async () => {
  const dir = project({
    name: "retry",
    items: ["out/{id}.n"],
    steps: [
      // each run of "make" adds a line; "check" passes from the second one
      { id: "make", run: "mkdir -p out && echo x >> out/{id}.n", done: "out/{id}.n" },
      {
        id: "check",
        run: "[ $(wc -l < out/{id}.n) -ge 2 ] && touch out/{id}.ok",
        done: "out/{id}.ok",
        retryFrom: "make",
      },
    ],
  });
  const config = loadConfig(dir);
  await finish(startRun(config, { items: ["e"], by: "terminal" }));
  expect(computeState(config).items[0]).toMatchObject({ status: "failed", at: "check" });
  await finish(startRun(config, { items: "start", by: "terminal" }));
  const steps = readRuns(dir)[0]
    .events.filter((e) => e.item === "e" && e.event === "start")
    .map((e) => e.step);
  expect(steps).toEqual(["make", "check"]); // back to make, not check alone
  expect(computeState(config).items[0].status).toBe("done");
  expect(() =>
    loadConfig(
      project({
        name: "x",
        items: ["{id}"],
        steps: [
          { id: "a", run: "true", retryFrom: "b" },
          { id: "b", run: "true" },
        ],
      }),
    ),
  ).toThrow(/earlier step/);
});

sh("state: the current run says how many items wait their turn in front of each step", async () => {
  const dir = project({
    name: "queue",
    items: ["out/{id}"],
    steps: [{ id: "slow", run: "sleep 0.6; mkdir -p out && touch out/{id}", done: "out/{id}", atATime: 1 }],
  });
  const config = loadConfig(dir);
  const h = startRun(config, { items: ["a", "b", "c"], by: "window" });
  if ("busy" in h) throw new Error("busy");
  await new Promise((r) => setTimeout(r, 300));
  const run = computeState(config).runs[0];
  expect(run.running.map((r) => r.item)).toEqual(["a"]);
  expect(run.queued).toEqual({ slow: 2 });
  await h.finished;
  expect(computeState(config).runs).toEqual([]);
});

sh("state: a step whose done file was deleted is to do again, whatever the log says", async () => {
  const dir = project();
  const config = loadConfig(dir);
  await finish(startRun(config, { items: ["one"], by: "terminal" }));
  expect(computeState(config).items.find((i) => i.id === "one")?.status).toBe("done");
  rmSync(join(dir, "out", "one", "b.txt"));
  const one = computeState(config).items.find((i) => i.id === "one")!;
  expect(one).toMatchObject({ status: "todo", at: "b" });
});

sh("run: Start redoes an end step that failed or was stopped, even with nothing new", async () => {
  const dir = project({
    name: "redo-end",
    items: ["out/{id}"],
    steps: [{ id: "make", run: "mkdir -p out && touch out/{id}", done: "out/{id}" }],
    // the build fails the first time (a marker file), then works
    after: [{ id: "build", run: "[ -e tried ] || { touch tried; exit 1; }; touch built" }],
  });
  const config = loadConfig(dir);
  await finish(startRun(config, { items: ["x"], by: "terminal" }));
  expect(computeState(config).after.build.status).toBe("failed");
  await finish(startRun(config, { items: "start", by: "terminal" })); // nothing new to do
  expect(existsSync(join(dir, "built"))).toBe(true);
  expect(computeState(config).after.build.status).toBe("done");
  await finish(startRun(config, { items: "start", by: "terminal" })); // and not again once it worked
  expect(readRuns(dir)[0].events.find((e) => e.step === "build")?.event).toBe("skipped");
});

sh("run: stopAll ends the runs of this process and their commands", async () => {
  const { stopAll, activeRunDirs } = await import("../src/runner.ts");
  const dir = project({
    name: "quit",
    items: ["out/{id}"],
    steps: [{ id: "slow", run: "sleep 30; touch out/{id}", done: "out/{id}" }],
  });
  const config = loadConfig(dir);
  startRun(config, { items: ["q"], by: "window" });
  await new Promise((r) => setTimeout(r, 300));
  expect(activeRunDirs()).toContain(dir);
  const t0 = Date.now();
  await stopAll();
  expect(Date.now() - t0).toBeLessThan(4000);
  expect(activeRunDirs()).not.toContain(dir);
  expect(computeState(config).items[0].steps.slow).toMatchObject({ status: "failed", error: "stopped" });
});

sh(
  "aside: set-aside items leave the counts and Start, an explicit list still runs them, and they come back",
  async () => {
    const { setAside, bringBack, readAside } = await import("../src/aside.ts");
    const dir = project();
    const config = loadConfig(dir);
    await finish(startRun(config, { items: ["bad", "one"], by: "terminal" }));
    expect(computeState(config).counts.b).toMatchObject({ failed: 1, done: 1 });

    setAside(dir, ["bad"], "not a real episode", "you");
    expect(readAside(dir).bad).toMatchObject({ reason: "not a real episode", by: "you" });
    const state = computeState(config);
    const bad = state.items.find((i) => i.id === "bad")!;
    expect(bad).toMatchObject({ status: "aside", aside: { reason: "not a real episode" } });
    expect(bad.steps.b.status).toBe("failed"); // its steps still say what happened
    expect(state.counts.b).toMatchObject({ failed: 0, done: 1 }); // its red left the box
    expect(state.counts.a.done).toBe(1);
    expect(state.found).not.toContain("bad"); // found again by the source, but not "new"

    // Start, "failed" and "unfinished" leave it alone, although the source prints it again
    for (const items of ["start", "failed", "unfinished"] as const) {
      await finish(startRun(config, { items, by: "terminal" }));
      expect(readRuns(dir)[0].events.find((e) => e.step === "_plan")?.plan).not.toContain("bad");
    }
    // named explicitly, it runs (and fails again at b)
    await finish(startRun(config, { items: ["bad"], by: "window" }));
    expect(
      readRuns(dir)[0].events.some((e) => e.item === "bad" && e.step === "b" && e.event === "failed"),
    ).toBe(true);
    expect(computeState(config).items.find((i) => i.id === "bad")?.status).toBe("aside");

    bringBack(dir, ["bad"]);
    const back = computeState(config);
    expect(back.items.find((i) => i.id === "bad")).toMatchObject({ status: "failed", aside: null });
    expect(back.counts.b.failed).toBe(1);
  },
);

sh("api for scripts: gone() sets the item aside with its reason, whatever the exit code", async () => {
  const sdk = fileURLToPath(new URL("../sdk/workflow.ts", import.meta.url));
  const dir = project({
    name: "gone",
    items: ["out/{id}.txt"],
    steps: [
      {
        id: "look",
        // "deleted" reports gone and exits 0; "broken" reports gone and fails; "fine" goes on
        run: `case {id} in deleted|broken) node --input-type=module -e 'const w = await import("${sdk}"); w.gone("the live was deleted")'; [ {id} = broken ] && exit 4;; esac; mkdir -p out && touch out/{id}.txt`,
        done: "out/{id}.txt",
      },
      { id: "next", run: "touch out/{id}.next", done: "out/{id}.next" },
    ],
  });
  const config = loadConfig(dir);
  await finish(startRun(config, { items: ["deleted", "broken", "fine"], by: "terminal" }));
  const by = Object.fromEntries(computeState(config).items.map((i) => [i.id, i]));
  expect(by.deleted).toMatchObject({
    status: "aside",
    aside: { reason: "the live was deleted", by: "look" },
  });
  expect(by.broken).toMatchObject({ status: "aside", aside: { reason: "the live was deleted", by: "look" } });
  expect(by.fine.status).toBe("done");
  expect(by.deleted.steps.next.status).toBe("todo"); // a gone item goes no further
  expect(
    readRuns(dir)[0].events.find((e) => e.item === "deleted" && e.step === "look" && e.event === "done")
      ?.gone,
  ).toBe("the live was deleted");
});

sh("find: its note and the ids it found reach the state", async () => {
  const sdk = fileURLToPath(new URL("../sdk/workflow.ts", import.meta.url));
  const dir = project({
    name: "found",
    items: ["out/{id}.txt"],
    find: {
      run: `node --input-type=module -e 'const w = await import("${sdk}"); w.note("2 new lives")'; printf 'n1\\nn2\\n'`,
    },
    steps: [{ id: "make", run: "mkdir -p out && touch out/{id}.txt", done: "out/{id}.txt" }],
  });
  const config = loadConfig(dir);
  expect(computeState(config)).toMatchObject({ before: { find: { status: "todo" } }, found: [] });
  await finish(startRun(config, { items: "start", by: "terminal" }));
  const done = readRuns(dir)[0].events.find((e) => e.step === "find" && e.event === "done");
  expect(done).toMatchObject({ note: "2 new lives", found: [{ id: "n1" }, { id: "n2" }] });
  expect(done?.ms).toBeGreaterThanOrEqual(0);
  expect(computeState(config)).toMatchObject({
    before: { find: { status: "done", note: "2 new lives" } },
    found: ["n1", "n2"],
  });
});

sh("config: a step's script is the one workflow.json names, or the file its command runs", async () => {
  const { scriptIn } = await import("../src/config.ts");
  const dir = project({
    name: "scripts",
    items: ["out/{id}"],
    find: { run: "node pipeline/find.ts --ids" },
    steps: [
      { id: "fetch", run: "node pipeline/fetch.ts {id}" },
      { id: "extract", run: "EXTRACT=1 scripts/extract.sh {id}" },
      { id: "named", run: "make it", script: "pipeline/fetch.ts" },
      { id: "missing", run: "true", script: "pipeline/gone.ts" },
    ],
    after: [
      { id: "commit", run: "git add data && git commit -qm x" },
      { id: "build", run: "pnpm -s build" },
      { id: "touch", run: "touch built" },
    ],
  });
  for (const f of ["pipeline/find.ts", "pipeline/fetch.ts", "scripts/extract.sh", "built", "data/x"]) {
    mkdirSync(join(dir, f, ".."), { recursive: true });
    writeFileSync(join(dir, f), "");
  }
  mkdirSync(join(dir, "build"));
  const c = loadConfig(dir);
  expect(c.before[0].script).toBe("pipeline/find.ts");
  expect(c.steps.map((s) => s.script)).toEqual([
    "pipeline/fetch.ts",
    "scripts/extract.sh",
    "pipeline/fetch.ts",
    null, // declared, but not there
  ]);
  expect(c.after.map((s) => s.script)).toEqual([null, null, null]); // "data", "build", "built" aren't scripts
  expect(scriptIn(dir, "uv run pipeline/fetch.ts")).toBe("pipeline/fetch.ts");
  expect(scriptIn(dir, "cd .. && node ../outside.ts")).toBeNull();
  expect(scriptIn(dir, "node /etc/passwd")).toBeNull();
  expect(() =>
    loadConfig(project({ name: "x", items: ["{id}"], steps: [{ id: "a", run: "true", script: "../x.ts" }] })),
  ).toThrow(/inside the project/);
});

sh("end steps: Run during a run is done at its end, even with Auto off and nothing finished", async () => {
  const dir = project({
    name: "also",
    items: ["out/{id}"],
    // "x" fails after a while: no item finishes, so normally no end step would run
    steps: [{ id: "slow", run: "sleep 0.6; exit 1", done: "out/{id}" }],
    after: [
      { id: "commit", run: "touch committed" },
      { id: "build", run: "touch built", on: false },
      { id: "publish", run: "touch published" },
    ],
  });
  const config = loadConfig(dir);
  const h = startRun(config, { items: ["x"], by: "window" });
  if ("busy" in h) throw new Error("busy");
  await new Promise((r) => setTimeout(r, 200));
  expect(h.alsoAfter("build")).toBe(true);
  expect(h.alsoAfter("nope")).toBe(false);
  expect(computeState(config).runs[0]?.alsoAfter).toEqual(["build"]);
  await h.finished;
  expect(existsSync(join(dir, "committed"))).toBe(false); // before the one asked for: not part of it
  expect(existsSync(join(dir, "built"))).toBe(true); // asked for, although its Auto is off
  expect(existsSync(join(dir, "published"))).toBe(true); // Auto, after it
  expect(h.alsoAfter("publish")).toBe(false); // the run is over
});

test("api: Run on an end box during this app's run joins that run", async () => {
  const { createRoutes } = await import("../src/routes.ts");
  const dir = project({
    name: "also-api",
    items: ["out/{id}"],
    steps: [{ id: "slow", run: "sleep 0.6; mkdir -p out && touch out/{id}", done: "out/{id}" }],
    after: [{ id: "build", run: "touch built", on: false }],
  });
  const routes = createRoutes({
    dataDir: join(dir, ".data"),
    version: "0",
    pickFolder: async () => null,
    openPath: async () => false,
  });
  const call = async (path: string, body: unknown) =>
    (await routes(new Request(`http://127.0.0.1${path}`, { method: "POST", body: JSON.stringify(body) })))!;
  const opened = (await (await call("/api/projects/open", { dir })).json()) as { hash: string };
  await call("/api/projects/trust", { dir, hash: opened.hash });
  const run = (await (await call("/api/run", { dir, items: ["y"] })).json()) as { runId: string };
  const added = await call("/api/run", { dir, afterFrom: "build" });
  expect(await added.json()).toEqual({ added: true, runId: run.runId });
  const { activeRun } = await import("../src/runner.ts");
  await activeRun(dir, "items")?.finished;
  expect(existsSync(join(dir, "built"))).toBe(true);
});

sh("end steps: one asked for during a run can be taken back until it starts", async () => {
  const dir = project({
    name: "also-cancel",
    items: ["out/{id}"],
    // no item finishes: only what is asked for runs at the end
    steps: [{ id: "slow", run: "sleep 0.6; exit 1", done: "out/{id}" }],
    after: [
      { id: "build", run: "sleep 0.6; touch built", on: false },
      { id: "publish", run: "touch published", on: false },
    ],
  });
  const config = loadConfig(dir);
  const h = startRun(config, { items: ["x"], by: "window" });
  if ("busy" in h) throw new Error("busy");
  await new Promise((r) => setTimeout(r, 150));
  expect(h.alsoAfter("build")).toBe(true);
  expect(h.alsoAfter("publish")).toBe(true);
  expect(h.cancelAlso("publish")).toBe(true);
  expect(h.cancelAlso("publish")).toBe(false); // already taken back
  expect(h.cancelAlso("nope")).toBe(false);
  // the run log says so: the window stops showing it ("Runs after this batch")
  expect(computeState(config).runs[0]?.alsoAfter).toEqual(["build"]);
  // asked again, then taken back again: the latest word counts
  expect(h.alsoAfter("publish")).toBe(true);
  expect(computeState(config).runs[0]?.alsoAfter).toEqual(["build", "publish"]);
  expect(h.cancelAlso("publish")).toBe(true);
  expect(computeState(config).runs[0]?.alsoAfter).toEqual(["build"]);
  // once build has started, it is too late to take it back
  for (let i = 0; i < 40 && !computeState(config).runs[0]?.running.some((r) => r.step === "build"); i++)
    await new Promise((r) => setTimeout(r, 50));
  expect(computeState(config).runs[0]?.running.map((r) => r.step)).toEqual(["build"]);
  expect(h.cancelAlso("build")).toBe(false);
  await h.finished;
  expect(existsSync(join(dir, "built"))).toBe(true);
  expect(existsSync(join(dir, "published"))).toBe(false); // taken back, and its Auto is off
  const events = readRuns(dir)[0].events;
  expect(events.filter((e) => e.step === "_also").map((e) => [e.after, e.event])).toEqual([
    ["build", "done"],
    ["publish", "done"],
    ["publish", "skipped"],
    ["publish", "done"],
    ["publish", "skipped"],
  ]);
  expect(events.find((e) => e.step === "publish")?.event).toBe("skipped");
});

test("api: Cancel takes back an end step asked for during this app's run", async () => {
  const { createRoutes } = await import("../src/routes.ts");
  const dir = project({
    name: "also-cancel-api",
    items: ["out/{id}"],
    steps: [{ id: "slow", run: "sleep 0.6; mkdir -p out && touch out/{id}", done: "out/{id}" }],
    after: [{ id: "build", run: "touch built", on: false }],
  });
  const routes = createRoutes({
    dataDir: join(dir, ".data"),
    version: "0",
    pickFolder: async () => null,
    openPath: async () => false,
  });
  const call = async (path: string, body: unknown) =>
    (await routes(new Request(`http://127.0.0.1${path}`, { method: "POST", body: JSON.stringify(body) })))!;
  const opened = (await (await call("/api/projects/open", { dir })).json()) as { hash: string };
  await call("/api/projects/trust", { dir, hash: opened.hash });
  // no run going: nothing to take back
  const none = await call("/api/run/also/cancel", { dir, step: "build" });
  expect([none.status, await none.json()]).toEqual([409, { tooLate: true }]);
  await call("/api/run", { dir, items: ["y"] });
  expect((await call("/api/run/also/cancel", { dir, step: "nope" })).status).toBe(400);
  await call("/api/run", { dir, afterFrom: "build" });
  const cancelled = await call("/api/run/also/cancel", { dir, step: "build" });
  expect([cancelled.status, await cancelled.json()]).toEqual([200, { cancelled: true }]);
  const { activeRun } = await import("../src/runner.ts");
  await activeRun(dir, "items")?.finished;
  expect(existsSync(join(dir, "built"))).toBe(false); // taken back, and its Auto is off
});

test("end steps are a chain: one switched off cuts it, Run starts it again from its own box", async () => {
  const dir = project();
  const config = loadConfig(dir);
  writeSettings(dir, { "after.build": false, "after.publish": true });
  await finish(startRun(config, { items: ["one"], by: "window" }));
  expect(existsSync(join(dir, "built"))).toBe(false);
  expect(existsSync(join(dir, "published"))).toBe(false); // on, but build before it was off: not reached
  expect(readRuns(dir)[0].events.find((e) => e.step === "publish")?.event).toBe("skipped");
  // Run on build starts the chain there: build (asked), then publish (on)
  await finish(startRun(config, { items: [], afterFrom: "build", by: "window" }));
  expect(existsSync(join(dir, "built"))).toBe(true);
  expect(existsSync(join(dir, "published"))).toBe(true);
});

test("end steps: one asked for during a run starts the chain from itself, past one switched off", async () => {
  const dir = project({
    name: "chain",
    items: ["out/{id}"],
    steps: [{ id: "slow", run: "sleep 0.5; mkdir -p out && touch out/{id}", done: "out/{id}" }],
    after: [
      { id: "commit", run: "touch committed" },
      { id: "build", run: "touch built" },
      { id: "publish", run: "touch published" },
    ],
  });
  const config = loadConfig(dir);
  writeSettings(dir, { "after.commit": false, "after.build": false, "after.publish": true });
  const h = startRun(config, { items: ["x"], by: "window" });
  if ("busy" in h) throw new Error("busy");
  h.alsoAfter("build"); // Run on Build while the run goes
  await h.finished;
  expect(existsSync(join(dir, "committed"))).toBe(false); // off, not asked
  expect(existsSync(join(dir, "built"))).toBe(true); // asked: the chain starts again here
  expect(existsSync(join(dir, "published"))).toBe(true); // on, after a step that ran
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Waits (at most 5 s) until the state says so. */
async function until(
  config: ReturnType<typeof loadConfig>,
  ok: (s: ReturnType<typeof computeState>) => boolean,
) {
  for (let i = 0; i < 100; i++) {
    const s = computeState(config);
    if (ok(s)) return s;
    await sleep(50);
  }
  throw new Error("never happened");
}

sh(
  "two runs: the end steps alone and an items run go at once, the items run's end steps after the other's",
  async () => {
    // each command appends "<what> <run> start|end <ms>" to a shared file; who overlapped is read back from it
    const at = (what: string, edge: string) =>
      `echo "${what} $WORKFLOW_RUN ${edge} $(node -p 'Date.now()')" >> times`;
    const dir = project({
      name: "two",
      items: ["out/{id}"],
      steps: [
        {
          id: "make",
          run: `${at("make", "start")}; sleep 0.2; mkdir -p out && touch out/{id}`,
          done: "out/{id}",
        },
      ],
      after: [{ id: "build", run: `${at("build", "start")}; sleep 1; ${at("build", "end")}` }],
    });
    const config = loadConfig(dir);
    const end = startRun(config, { items: [], afterFrom: "build", by: "window" }); // Run on Build
    if ("busy" in end) throw new Error("busy");
    await sleep(150);
    const items = startRun(config, { items: ["x"], by: "terminal" }); // Start during that build: goes at once
    if ("busy" in items) throw new Error("busy");
    // the items are through: their end steps wait for the build going on, and the state says so
    const s = await until(config, (s) => !!s.runs[0]?.waitingFor);
    expect(s.runs.map((r) => [r.runId, r.kind])).toEqual([
      [items.runId, "items"],
      [end.runId, "end"],
    ]);
    expect(s.runs[0]).toMatchObject({
      waitingFor: { runId: end.runId, step: "build" },
      atEnd: true,
      chain: [{ step: "build", status: "next" }],
    });
    expect(s.runs[1].chain).toEqual([{ step: "build", status: "running" }]);
    await Promise.all([end.finished, items.finished]);

    const lines = readFileSync(join(dir, "times"), "utf8")
      .trim()
      .split("\n")
      .map((l) => l.split(" "));
    const t = (what: string, run: string, edge: string) =>
      Number(lines.find(([w, r, e]) => w === what && r === run && e === edge)![3]);
    expect(t("make", items.runId, "start")).toBeLessThan(t("build", end.runId, "end")); // during the build
    // its own build: after the other one, never overlapping
    expect(t("build", items.runId, "start")).toBeGreaterThanOrEqual(t("build", end.runId, "end"));
    expect(
      readRuns(dir)
        .find((r) => r.info.runId === items.runId)!
        .events.filter((e) => e.step === "_wait")
        .map((e) => e.event),
    ).toEqual(["start", "done"]);
    expect(computeState(config).runs).toEqual([]);
  },
);

test("locks: one items run and one end run at a time; a dead process's lock doesn't count", async () => {
  const dir = project({
    name: "locks",
    items: ["out/{id}"],
    steps: [{ id: "slow", run: "sleep 30; mkdir -p out && touch out/{id}", done: "out/{id}" }],
    after: [{ id: "build", run: "sleep 30" }],
  });
  const config = loadConfig(dir);
  const items = startRun(config, { items: ["a"], by: "window" });
  if ("busy" in items) throw new Error("busy");
  const second = startRun(config, { items: ["b"], by: "terminal" });
  expect("busy" in second && second.busy.runId).toBe(items.runId);
  const end = startRun(config, { items: [], afterFrom: "build", by: "window" }); // alongside: fine
  if ("busy" in end) throw new Error("busy");
  const secondEnd = startRun(config, { items: [], afterFrom: "build", by: "window" });
  expect("busy" in secondEnd && secondEnd.busy.runId).toBe(end.runId);
  items.stop();
  end.stop();
  await Promise.all([items.finished, end.finished]);
  // a lock left by a process that died (a crash): ignored, and replaced
  writeFileSync(
    join(dir, ".workflow", "end.lock"),
    JSON.stringify({ pid: 999_999_999, runId: "old", started: 1, kind: "end" }),
  );
  writeFileSync(
    join(dir, ".workflow", "run.lock"),
    JSON.stringify({ pid: 999_999_999, runId: "old", started: 1, kind: "items" }),
  );
  expect(computeState(config).runs).toEqual([]);
  const again = startRun(config, { items: [], afterFrom: "build", by: "window" });
  if ("busy" in again) throw new Error("busy");
  const alongside = startRun(config, { items: ["a"], by: "window" });
  if ("busy" in alongside) throw new Error("busy");
  again.stop();
  alongside.stop();
  await Promise.all([again.finished, alongside.finished]);
});

test("locks: a run.lock from before the two locks holds both", async () => {
  const dir = project();
  const config = loadConfig(dir);
  mkdirSync(join(dir, ".workflow"), { recursive: true });
  // this process stands in for an older Workflow's run (alive)
  writeFileSync(
    join(dir, ".workflow", "run.lock"),
    JSON.stringify({ pid: process.pid, runId: "older", started: 1 }),
  );
  const end = startRun(config, { items: [], afterFrom: "build", by: "window" });
  expect("busy" in end && end.busy.runId).toBe("older");
  rmSync(join(dir, ".workflow", "run.lock"));
});

sh("run: stopAll stops both runs of a project, and the state shows both while they go", async () => {
  const { stopAll, activeRunDirs, activeRuns } = await import("../src/runner.ts");
  const dir = project({
    name: "quit-both",
    items: ["out/{id}"],
    steps: [{ id: "slow", run: "sleep 30; touch out/{id}", done: "out/{id}" }],
    after: [{ id: "build", run: "sleep 30" }],
  });
  const config = loadConfig(dir);
  startRun(config, { items: [], afterFrom: "build", by: "window" });
  startRun(config, { items: ["q"], by: "window" });
  const s = await until(config, (s) => s.runs.length === 2 && s.runs.every((r) => r.running.length));
  expect(s.runs.map((r) => [r.kind, r.running.map((x) => x.step)])).toEqual([
    ["items", ["slow"]],
    ["end", ["build"]],
  ]);
  expect(activeRuns(dir)).toHaveLength(2);
  expect(activeRunDirs().filter((d) => d === dir)).toEqual([dir]);
  const t0 = Date.now();
  await stopAll();
  expect(Date.now() - t0).toBeLessThan(4000);
  expect(activeRuns(dir)).toEqual([]);
  expect(computeState(config).runs).toEqual([]);
  expect(computeState(config).after.build).toMatchObject({ status: "failed", error: "stopped" });
});

test("state: a run's chain, from where it starts, past a step switched off, by the switches it started with", async () => {
  const dir = project({
    name: "planned",
    items: ["out/{id}"],
    steps: [{ id: "slow", run: "sleep 0.6; mkdir -p out && touch out/{id}", done: "out/{id}" }],
    after: [
      { id: "commit", run: "sleep 0.6" },
      { id: "build", run: "sleep 0.6" },
      { id: "publish", run: "true" },
    ],
  });
  const config = loadConfig(dir);
  // Run on Build, Commit and Build off: Build (asked) then Publish (on), though the automatic chain stops at Commit
  writeSettings(dir, { "after.commit": false, "after.build": false, "after.publish": true });
  const h = await finishLater(startRun(config, { items: [], afterFrom: "build", by: "window" }));
  let s = await until(config, (s) => !!s.runs[0]?.running.length);
  expect(s.runs[0]).toMatchObject({
    kind: "end",
    atEnd: true,
    chain: [
      { step: "build", status: "running" },
      { step: "publish", status: "next" },
    ],
  });
  // a switch changed meanwhile doesn't change this run: it goes by the ones it started with
  writeSettings(dir, { "after.commit": false, "after.build": false, "after.publish": false });
  expect(computeState(config).runs[0].chain.map((c) => c.step)).toEqual(["build", "publish"]);
  await h.finished;
  expect(readRuns(dir)[0].events.findLast((e) => e.step === "publish")?.event).toBe("done");

  // Run on Commit with Build off: Commit alone
  writeSettings(dir, { "after.commit": false, "after.build": false, "after.publish": true });
  const c = await finishLater(startRun(config, { items: [], afterFrom: "commit", by: "window" }));
  s = await until(config, (s) => !!s.runs[0]?.running.length);
  expect(s.runs[0].chain).toEqual([{ step: "commit", status: "running" }]);
  await c.finished;

  // an items run, before its items are through: predicted from the first end step (Commit on, Build off)
  writeSettings(dir, { "after.commit": true, "after.build": false, "after.publish": true });
  const i = await finishLater(startRun(config, { items: ["x"], by: "window" }));
  s = await until(config, (s) => !!s.runs[0]?.running.length);
  expect(s.runs[0]).toMatchObject({
    kind: "items",
    atEnd: false,
    chain: [{ step: "commit", status: "next" }],
  });
  i.alsoAfter("build"); // Run on Build: the chain goes on from it
  expect(computeState(config).runs[0].chain.map((c) => c.step)).toEqual(["commit", "build", "publish"]);
  await i.finished;
});

async function finishLater(h: ReturnType<typeof startRun>): Promise<RunHandle> {
  if ("busy" in h) throw new Error("busy");
  return h;
}

sh(
  "api: Start during a run of the end steps goes at once, and Stop stops only the run it names",
  async () => {
    const { createRoutes } = await import("../src/routes.ts");
    const { activeRun } = await import("../src/runner.ts");
    const dir = project({
      name: "two-api",
      items: ["out/{id}"],
      steps: [{ id: "slow", run: "sleep 30; mkdir -p out && touch out/{id}", done: "out/{id}" }],
      after: [{ id: "build", run: "sleep 30" }],
    });
    const routes = createRoutes({
      dataDir: join(dir, ".data"),
      version: "0",
      pickFolder: async () => null,
      openPath: async () => false,
    });
    const call = async (path: string, body: unknown) =>
      (await routes(new Request(`http://127.0.0.1${path}`, { method: "POST", body: JSON.stringify(body) })))!;
    const opened = (await (await call("/api/projects/open", { dir })).json()) as { hash: string };
    await call("/api/projects/trust", { dir, hash: opened.hash });
    const end = (await (await call("/api/run", { dir, afterFrom: "build" })).json()) as { runId: string };
    const items = (await (await call("/api/run", { dir, items: ["y"] })).json()) as { runId: string };
    expect(items.runId).toBeTruthy(); // not busy: the build doesn't hold the items lock
    expect((await call("/api/run", { dir, items: ["z"] })).status).toBe(409); // a second items run
    const state = (await (await routes(
      new Request(`http://127.0.0.1/api/state?project=${encodeURIComponent(dir)}`),
    ))!.json()) as {
      here: string[];
      state: { runs: { runId: string; kind: string }[] };
    };
    expect(state.state.runs.map((r) => [r.runId, r.kind])).toEqual([
      [items.runId, "items"],
      [end.runId, "end"],
    ]);
    expect(state.here.sort()).toEqual([items.runId, end.runId].sort());
    const going = activeRun(dir, "end")!;
    await call("/api/stop", { dir, runId: end.runId });
    await going.finished;
    expect(activeRun(dir, "items")?.runId).toBe(items.runId); // still going
    await call("/api/stop", { dir, runId: items.runId });
    await activeRun(dir, "items")?.finished;
    expect(activeRun(dir, "items")).toBeUndefined();
  },
);

test.runIf(process.platform === "win32")(
  "windows: steps run in cmd.exe, 75 waits and other codes fail, and Stop ends a step's whole tree",
  async () => {
    const { stopAll, activeRunDirs } = await import("../src/runner.ts");
    const step = `const id = process.argv[1]; if (id === 'bad') { console.log('step a broke'); process.exit(3) } if (id === 'wait') process.exit(75); require('fs').writeFileSync('out/' + id + '.txt', 'made ' + id)`;
    const dir = project({
      name: "win",
      items: ["out/{id}.txt"],
      steps: [
        // cmd.exe's own syntax (2>nul, & runs the next whatever the first did), then node for the rest
        { id: "a", run: `mkdir out 2>nul & node -e "${step}" {id}`, done: "out/{id}.txt" },
      ],
    });
    const config = loadConfig(dir);
    await finish(startRun(config, { items: ["one", "bad", "wait"], by: "terminal" }));
    const state = computeState(config);
    const of = (id: string) => state.items.find((i) => i.id === id)!.steps.a;
    expect(readFileSync(join(dir, "out", "one.txt"), "utf8")).toBe("made one");
    expect(of("one").status).toBe("done");
    expect(of("bad")).toMatchObject({ status: "failed", error: "step a broke" });
    expect(of("wait").status).toBe("waiting");

    // Stop: taskkill ends cmd.exe and what it started (ping, 30 s)
    const slow = project({
      name: "slow",
      items: ["out/{id}"],
      steps: [{ id: "slow", run: "ping -n 30 127.0.0.1 > nul", done: "out/{id}" }],
    });
    startRun(loadConfig(slow), { items: ["q"], by: "window" });
    await new Promise((r) => setTimeout(r, 500));
    expect(activeRunDirs()).toContain(slow);
    const t0 = Date.now();
    await stopAll();
    expect(Date.now() - t0).toBeLessThan(4000);
    expect(activeRunDirs()).not.toContain(slow);
  },
);
