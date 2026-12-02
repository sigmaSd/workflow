// The window's API (src/routes.ts) without a server: what it refuses (unknown projects, untrusted runs, files
// and logs it doesn't declare) and what it serves (state, an item's trail, outputs, logs, settings).

import "./_env.ts";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vite-plus/test";
import { createRoutes } from "../src/routes.ts";

/** A test whose commands are sh (Workflow runs them in cmd.exe on Windows), or of systemd: not on Windows. */
const sh = test.skipIf(process.platform === "win32");

const root = fileURLToPath(
  new URL(
    `../node_modules/.cache/workflow-tests/routes-${process.env.VITEST_POOL_ID ?? 0}/`,
    import.meta.url,
  ),
);
let n = 0;

function setup() {
  const base = join(root, `t${++n}`);
  rmSync(base, { recursive: true, force: true });
  const dir = join(base, "project");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "workflow.json"),
    JSON.stringify({
      name: "demo",
      items: ["out/{id}.txt"],
      steps: [
        {
          id: "make",
          run: "mkdir -p out && echo made {id} > out/{id}.txt",
          done: "out/{id}.txt",
          outputs: [{ label: "Text", file: "out/{id}.txt" }],
        },
      ],
      settings: [{ id: "level", label: "Level", env: "LEVEL", type: "number", min: 1, max: 3, default: 1 }],
    }),
  );
  writeFileSync(join(base, "secret.txt"), "not yours");
  let picked: string | null = null;
  const opened: string[] = [];
  const routes = createRoutes({
    dataDir: join(base, "data"),
    version: "9.9.9",
    pickFolder: async () => picked,
    openPath: async (file) => (opened.push(file), true),
    pollMs: 5000, // slow on purpose: a window must not need the poll to see its own actions
  });
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await routes(
      new Request(
        `http://127.0.0.1${path}`,
        body === undefined ? { method } : { method, body: JSON.stringify(body) },
      ),
    );
    return res ? { status: res.status, data: (await res.json()) as Record<string, any> } : null;
  };
  return {
    routes,
    dir,
    call,
    opened,
    pick: (d: string | null) => (picked = d),
  };
}

const qs = (dir: string) => `project=${encodeURIComponent(dir)}`;

test("api: a project must be opened before it is served, and trusted before anything runs", async () => {
  const { dir, call } = setup();
  expect((await call("GET", `/api/state?${qs(dir)}`))?.status).toBe(404);

  const opened = await call("POST", "/api/projects/open", { dir });
  expect(opened?.data).toMatchObject({ name: "demo", trusted: false });
  expect(opened?.data.commands).toEqual([
    { key: "step:make", label: "make", run: "mkdir -p out && echo made {id} > out/{id}.txt" },
  ]);

  expect((await call("POST", "/api/run", { dir, items: ["a"] }))?.status).toBe(403);
  // trust is for the file the user saw: another hash is refused
  expect((await call("POST", "/api/projects/trust", { dir, hash: "0".repeat(64) }))?.status).toBe(409);
  expect((await call("POST", "/api/projects/trust", { dir, hash: opened?.data.hash }))?.status).toBe(200);

  const run = await call("POST", "/api/run", { dir, items: ["a"] });
  expect(run?.data.runId).toMatch(/^\d{8}-\d{6}-/);
  for (let i = 0; i < 50 && (await call("GET", `/api/state?${qs(dir)}`))?.data.state.runs.length; i++)
    await new Promise((r) => setTimeout(r, 50));
  const state = (await call("GET", `/api/state?${qs(dir)}`))?.data;
  expect(state?.state.items[0]).toMatchObject({ id: "a", status: "done" });

  // labels, hints and descriptions don't count: still trusted
  const sameCommands = JSON.parse(readFileSync(join(dir, "workflow.json"), "utf8"));
  sameCommands.steps[0].label = "Make it";
  sameCommands.steps[0].about = "Writes a file.";
  writeFileSync(join(dir, "workflow.json"), JSON.stringify(sameCommands));
  expect((await call("GET", `/api/state?${qs(dir)}`))?.data.project.trusted).toBe(true);

  // a changed command needs trusting again, and the prompt gets just that change
  writeFileSync(
    join(dir, "workflow.json"),
    JSON.stringify({ ...sameCommands, steps: [{ ...sameCommands.steps[0], run: "rm -rf ~ # {id}" }] }),
  );
  const changed = (await call("GET", `/api/state?${qs(dir)}`))?.data.project;
  expect(changed.trusted).toBe(false);
  expect(changed.changes).toEqual([
    { label: "make", before: "mkdir -p out && echo made {id} > out/{id}.txt", after: "rm -rf ~ # {id}" },
  ]);
  expect((await call("POST", "/api/run", { dir, items: ["a"] }))?.status).toBe(403);
});

sh("api: outputs and logs are served only as declared, never other files", async () => {
  const { dir, call } = setup();
  const { data } = (await call("POST", "/api/projects/open", { dir }))!;
  await call("POST", "/api/projects/trust", { dir, hash: data.hash });
  const { data: run } = (await call("POST", "/api/run", { dir, items: ["b"] }))!;
  for (let i = 0; i < 50 && (await call("GET", `/api/state?${qs(dir)}`))?.data.state.runs.length; i++)
    await new Promise((r) => setTimeout(r, 50));

  const file = await call("GET", `/api/file?${qs(dir)}&id=b&step=make&output=0`);
  expect(file?.data.text).toBe("made b\n");
  const trail = await call("GET", `/api/item?${qs(dir)}&id=b`);
  expect(trail?.data.steps[0].attempts[0]).toMatchObject({ event: "done", runId: run.runId });
  expect((await call("GET", `/api/log?${qs(dir)}&run=${run.runId}&id=b&step=make`))?.status).toBe(200);

  expect((await call("GET", `/api/file?${qs(dir)}&id=../secret&step=make&output=0`))?.status).toBe(404);
  expect((await call("GET", `/api/file?${qs(dir)}&id=b&step=make&output=5`))?.status).toBe(404);
  expect((await call("GET", `/api/log?${qs(dir)}&run=../..&id=b&step=make`))?.status).toBe(404);
  expect((await call("GET", `/api/log?${qs(dir)}&run=${run.runId}&id=b&step=nope`))?.status).toBe(404);
});

test("api: settings are checked against workflow.json before they are saved", async () => {
  const { dir, call } = setup();
  await call("POST", "/api/projects/open", { dir });
  expect((await call("POST", "/api/settings", { dir, key: "level", value: 9 }))?.status).toBe(400);
  expect((await call("POST", "/api/settings", { dir, key: "nope", value: 1 }))?.status).toBe(400);
  expect(
    (await call("POST", "/api/settings", { dir, key: "atATime.make", value: 4 }))?.data.settings,
  ).toMatchObject({
    values: { level: 1 },
    atATime: { make: 4 },
  });
  // 0 = no limit
  expect(
    (await call("POST", "/api/settings", { dir, key: "atATime.make", value: 0 }))?.data.settings.atATime,
  ).toEqual({
    make: null,
  });
  expect((await call("POST", "/api/settings", { dir, key: "atATime.nope", value: 1 }))?.status).toBe(400);
  expect(
    (await call("POST", "/api/settings", { dir, key: "level", value: 3 }))?.data.settings.values.level,
  ).toBe(3);
});

test("api: the folder picker opens a project, and a folder without workflow.json says why", async () => {
  const { dir, call, pick } = setup();
  pick(null);
  expect((await call("POST", "/api/projects/pick", {}))?.data).toEqual({ cancelled: true });
  pick(join(dir, ".."));
  const bad = await call("POST", "/api/projects/pick", {});
  expect(bad?.status).toBe(422);
  expect(bad?.data.problems[0]).toContain("no workflow.json");
  pick(dir);
  expect((await call("POST", "/api/projects/pick", {}))?.data.name).toBe("demo");
  expect((await call("GET", "/api/projects"))?.data.last).toBe(dir);
});

test("api: a log is read on from a byte offset, never cutting a character in two", async () => {
  const { readFrom } = await import("../src/routes.ts");
  const file = join(root, "live.log");
  mkdirSync(root, { recursive: true });
  writeFileSync(file, "سلام\nok");
  const all = readFrom(file, 0);
  expect(all.text).toBe("سلام\nok");
  // from the middle of the 2-byte "ل": the reader is given an offset it got from a previous read, so this
  // only checks the end side: a read that stops inside a character leaves it for the next one
  const partial = Buffer.from("سلام\nok").subarray(0, 3); // "س" and half of "ل"
  writeFileSync(file, partial);
  expect(readFrom(file, 0)).toMatchObject({ text: "س", next: 2 });
  writeFileSync(file, "سلام\nok");
  expect(readFrom(file, 2).text).toBe("لام\nok");
  expect(readFrom(file, all.next)).toMatchObject({ text: "", next: all.next });
  expect(readFrom(join(root, "missing.log"), 0)).toMatchObject({ text: "", size: null });
});

test("api: open shows workflow.json or a step's script, and nothing else", async () => {
  const { dir, call, opened } = setup();
  mkdirSync(join(dir, "pipeline"), { recursive: true });
  writeFileSync(join(dir, "pipeline", "make.ts"), "");
  const config = JSON.parse(readFileSync(join(dir, "workflow.json"), "utf8"));
  config.steps.push({ id: "script", run: "node pipeline/make.ts {id}" });
  writeFileSync(join(dir, "workflow.json"), JSON.stringify(config));
  expect((await call("POST", "/api/open", { dir }))?.status).toBe(404); // not opened yet
  await call("POST", "/api/projects/open", { dir });

  const steps = (await call("GET", `/api/state?${qs(dir)}`))?.data.project.steps;
  expect(steps.map((s: { script: boolean }) => s.script)).toEqual([false, true]);
  expect((await call("POST", "/api/open", { dir }))?.data).toEqual({ opened: true, file: "workflow.json" });
  expect((await call("POST", "/api/open", { dir, step: "script" }))?.data.file).toBe("pipeline/make.ts");
  expect(opened).toEqual([join(dir, "workflow.json"), join(dir, "pipeline", "make.ts")]);
  // a step without a script, an unknown step, a path: refused
  expect((await call("POST", "/api/open", { dir, step: "make" }))?.status).toBe(404);
  expect((await call("POST", "/api/open", { dir, step: "nope" }))?.status).toBe(404);
  expect((await call("POST", "/api/open", { dir, step: "../secret.txt" }))?.status).toBe(404);
  expect(opened).toHaveLength(2);
});

test("api: items are set aside with a reason and brought back", async () => {
  const { dir, call } = setup();
  await call("POST", "/api/projects/open", { dir });
  expect((await call("POST", "/api/aside", { dir, ids: ["../x"] }))?.status).toBe(400);
  expect((await call("POST", "/api/aside", { dir, ids: [] }))?.status).toBe(400);
  expect((await call("POST", "/api/aside", { dir, ids: ["a"], reason: "x".repeat(501) }))?.status).toBe(400);
  expect((await call("POST", "/api/aside", { dir, ids: ["a", "b"], reason: "duplicates" }))?.status).toBe(
    200,
  );
  const aside = JSON.parse(readFileSync(join(dir, ".workflow", "aside.json"), "utf8"));
  expect(aside.a).toMatchObject({ reason: "duplicates", by: "you" });
  expect((await call("GET", `/api/item?${qs(dir)}&id=a`))?.data.aside).toMatchObject({
    reason: "duplicates",
  });
  await call("POST", "/api/aside/undo", { dir, ids: ["a"] });
  expect((await call("GET", `/api/item?${qs(dir)}&id=a`))?.data.aside).toBeNull();
  expect((await call("GET", `/api/item?${qs(dir)}&id=b`))?.data.aside).toMatchObject({
    reason: "duplicates",
  });
});

test("api: an action reaches the open windows at once, not at the next poll", async () => {
  const { dir, call, routes } = setup();
  const { data } = (await call("POST", "/api/projects/open", { dir }))!;
  await call("POST", "/api/projects/trust", { dir, hash: data.hash });
  const ctl = new AbortController();
  const res = (await routes(new Request(`http://127.0.0.1/api/events?${qs(dir)}`, { signal: ctl.signal })))!;
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  await reader.read(); // the first snapshot, sent on connecting
  const t0 = Date.now();
  await call("POST", "/api/settings", { dir, key: "level", value: 2 });
  const { value } = await reader.read(); // pollMs is 5 s: only the nudge can bring this now
  expect(Date.now() - t0).toBeLessThan(1000);
  expect(decoder.decode(value)).toContain('"level":2');
  ctl.abort();
});

test("api: blocks changed from the window are saved to workflow.json, and a trusted project stays trusted", async () => {
  const { dir, call } = setup();
  const opened = await call("POST", "/api/projects/open", { dir });
  await call("POST", "/api/projects/trust", { dir, hash: opened?.data.hash });
  const version = async () => (await call("GET", `/api/state?${qs(dir)}`))?.data.project.version as string;

  const add = await call("POST", "/api/edit", {
    dir,
    version: await version(),
    op: { op: "add", list: "after", at: 0, block: { label: "Publish", run: "touch published" } },
  });
  expect(add?.data).toMatchObject({ ok: true, id: "publish" });
  expect(readFileSync(join(dir, "workflow.json"), "utf8")).toContain('"run": "touch published"');
  // the new command is the user's own: no trust prompt for it
  const state = (await call("GET", `/api/state?${qs(dir)}`))?.data;
  expect(state?.project).toMatchObject({ trusted: true, after: [{ id: "publish", run: "touch published" }] });

  // made from an older version of the file: refused, look again
  const stale = await call("POST", "/api/edit", {
    dir,
    version: opened?.data.hash,
    op: { op: "remove", list: "after", id: "publish" },
  });
  expect(stale?.status).toBe(409);
  // a change that would break it: refused, with why
  const bad = await call("POST", "/api/edit", {
    dir,
    version: await version(),
    op: { op: "set", list: "steps", id: "make", field: "atATime", value: -1 },
  });
  expect(bad?.status).toBe(422);
});

test("api: a folder without workflow.json gets one, named after it and trusted, with no blocks", async () => {
  const { dir, call } = setup();
  const empty = join(dir, "..", "New Project");
  mkdirSync(empty, { recursive: true });
  const open = await call("POST", "/api/projects/open", { dir: empty });
  expect(open?.data).toMatchObject({ missing: true, dir: empty });
  const made = await call("POST", "/api/projects/create", { dir: empty });
  expect(made?.data).toMatchObject({ name: "new-project", trusted: true });
  expect((await call("POST", "/api/projects/create", { dir: empty }))?.status).toBe(409);
  expect((await call("POST", "/api/projects/create", { dir: join(empty, "nope") }))?.status).toBe(400);
});

test("api: the window's layout is kept, each project's sizes apart, and refused when it can't be one", async () => {
  const { dir, call } = setup();
  expect((await call("GET", "/api/layout"))?.data).toEqual({ projects: {} });
  // sizes only for a project the user opened
  expect((await call("POST", "/api/layout", { dir, flowHeight: 300 }))?.status).toBe(404);
  await call("POST", "/api/projects/open", { dir });
  expect((await call("POST", "/api/layout", { dir, flowHeight: 300.4 }))?.status).toBe(200);
  await call("POST", "/api/layout", { dir, sideWidth: 520 });
  await call("POST", "/api/layout", { dock: "bottom", edit: true });
  expect((await call("GET", "/api/layout"))?.data).toEqual({
    dock: "bottom",
    edit: true,
    projects: { [dir]: { flowHeight: 300, sideWidth: 520 } },
  });
  for (const bad of [
    { dock: "left" },
    { edit: 1 },
    { flowHeight: 300 },
    { dir, sideWidth: -4 },
    { color: "red" },
  ])
    expect((await call("POST", "/api/layout", bad))?.status).toBe(400);
  // a size forgotten, then the project
  await call("POST", "/api/layout", { dir, sideWidth: null });
  expect((await call("GET", "/api/layout"))?.data.projects).toEqual({ [dir]: { flowHeight: 300 } });
  await call("POST", "/api/projects/forget", { dir });
  expect((await call("GET", "/api/layout"))?.data.projects).toEqual({});
});
