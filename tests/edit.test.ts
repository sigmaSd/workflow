// Building a workflow from the window (src/edit.ts): blocks added, changed, moved and removed in the file's
// text, its comments kept; and the blocks before the items as the runner runs them.

import "./_env.ts";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vite-plus/test";
import { loadConfig } from "../src/config.ts";
import { applyEdit, EditError, newWorkflow } from "../src/edit.ts";
import { readRuns } from "../src/runlog.ts";
import { startRun } from "../src/runner.ts";
import { computeState } from "../src/state.ts";

/** A test whose commands are sh (Workflow runs them in cmd.exe on Windows), or of systemd: not on Windows. */
const sh = test.skipIf(process.platform === "win32");

const root = fileURLToPath(
  new URL(`../node_modules/.cache/workflow-tests/edit-${process.env.VITEST_POOL_ID ?? 0}/`, import.meta.url),
);
let n = 0;

function folder(text: string): string {
  const dir = join(root, `p${++n}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "workflow.json"), text);
  return dir;
}

/** A run to its end (it must have started). */
async function run(h: ReturnType<typeof startRun>): Promise<void> {
  if ("busy" in h) throw new Error("busy");
  await h.finished;
}

/** Applies changes one after the other, as the window sends them. */
function edits(text: string, ...ops: Parameters<typeof applyEdit>[1][]): string {
  for (const op of ops) text = applyEdit(text, op).text;
  return text;
}

test("edit: a new workflow gets its blocks one by one, with ids from their names", () => {
  const text = edits(
    newWorkflow("podcast"),
    { op: "add", list: "steps", at: 0, block: { label: "Transcribe", run: "whisper {id}.mp3" } },
    { op: "add", list: "steps", at: 0, block: { label: "Download", run: "yt-dlp {id}", done: "a/{id}.mp3" } },
    {
      op: "add",
      list: "before",
      at: 0,
      block: { label: "New episodes", run: "node find.ts", newItems: true },
    },
    { op: "add", list: "after", at: 0, block: { label: "Build site", run: "pnpm build" } },
    { op: "add", list: "steps", at: 9, block: { label: "Transcribe", run: "check {id}" } },
  );
  expect(text).toContain("// This project's workflow"); // the comment stays
  const dir = folder(text);
  const c = loadConfig(dir);
  expect(c.steps.map((s) => s.id)).toEqual(["download", "transcribe", "transcribe-2"]);
  expect(c.before).toMatchObject([{ id: "new-episodes", label: "New episodes", newItems: true }]);
  expect(c.after.map((s) => s.id)).toEqual(["build-site"]);
  expect(c.items).toEqual(["a/{id}.mp3"]); // no "items": where the done files are
});

test("edit: fields change, and one back to its default goes from the file", () => {
  let text = edits(newWorkflow("x"), {
    op: "add",
    list: "steps",
    at: 0,
    block: { label: "Make", run: "make {id}", atATime: 2 },
  });
  text = edits(
    text,
    { op: "set", list: "steps", id: "make", field: "label", value: "  Make it  " },
    { op: "set", list: "steps", id: "make", field: "done", value: "out/{id}" },
    { op: "set", list: "steps", id: "make", field: "atATime", value: null },
  );
  const c = loadConfig(folder(text));
  expect(c.steps[0]).toMatchObject({ id: "make", label: "Make it", done: "out/{id}", atATime: null });
  expect(text).not.toContain("atATime");
  expect(() => edits(text, { op: "set", list: "steps", id: "make", field: "run", value: " " })).toThrow(
    EditError,
  );
  expect(() => edits(text, { op: "set", list: "steps", id: "make", field: "id", value: "x" })).toThrow(
    /can't be changed/,
  );
  // a change that would break the file is refused, with why
  try {
    edits(text, { op: "set", list: "steps", id: "make", field: "atATime", value: -1 });
    expect.unreachable();
  } catch (err) {
    expect((err as EditError).problems.join()).toContain("atATime");
  }
});

test("edit: moving a block to the other side keeps only what applies there, and what referred to it", () => {
  const text = edits(
    `{
  "name": "m",
  "steps": [
    { "id": "a", "run": "a {id}", "done": "a/{id}" },
    { "id": "b", "run": "b {id}", "retryFrom": "a", "atATime": 1 }
  ],
  "settings": [{ "id": "speed", "label": "Speed", "step": "b", "env": "SPEED", "type": "number" }]
}`,
    { op: "move", list: "steps", id: "b", to: "after", at: 0 },
    { op: "move", list: "steps", id: "a", to: "before", at: 0 },
  );
  const c = loadConfig(folder(text));
  expect(c.steps).toEqual([]);
  expect(c.before).toMatchObject([{ id: "a", run: "a {id}", newItems: false }]);
  expect(c.after).toMatchObject([{ id: "b", run: "b {id}", on: true }]);
  expect(c.settings[0].step).toBe("b"); // still a block: the setting stays on it
  expect(text).not.toContain("retryFrom");
  expect(text).not.toContain('"done"');

  // a step moved before the one it retries from loses that retry; a setting on a removed block goes to the toolbar
  const again = edits(
    `{ "name": "m", "steps": [ { "id": "a", "run": "a" }, { "id": "b", "run": "b", "retryFrom": "a" } ],
      "settings": [{ "id": "s", "label": "S", "step": "a", "env": "S", "type": "text" }] }`,
    { op: "move", list: "steps", id: "b", to: "steps", at: 0 },
    { op: "remove", list: "steps", id: "a" },
  );
  const d = loadConfig(folder(again));
  expect(d.steps.map((s) => [s.id, s.retryFrom])).toEqual([["b", null]]);
  expect(d.settings[0].step).toBeNull();
});

test("edit: removing gives the block back (for undo), and the old source moves into the blocks before", () => {
  const old = `{
  // the older way of writing it
  "name": "old",
  "items": ["data/{id}.json"],
  "find": { "label": "New lives", "run": "node find.ts" }, // its source
  "steps": [{ "id": "fetch", "run": "fetch {id}" }]
}`;
  const before = loadConfig(folder(old));
  const r = applyEdit(old, { op: "remove", list: "steps", id: "fetch" });
  expect(r.removed).toEqual({ id: "fetch", run: "fetch {id}" });
  const back = applyEdit(r.text, { op: "add", list: "steps", at: 0, block: r.removed! }).text;
  expect(loadConfig(folder(back)).steps[0].id).toBe("fetch");

  // changing the blocks before the items turns "find" into the first of them, with the same id and trust
  const text = edits(old, {
    op: "add",
    list: "before",
    at: 1,
    block: { label: "Update yt-dlp", run: "uv tool upgrade yt-dlp" },
  });
  expect(text).toContain("// the older way of writing it");
  expect(text).not.toContain('"find":');
  const c = loadConfig(folder(text));
  expect(c.before.map((b) => [b.id, b.label, b.newItems])).toEqual([
    ["find", "New lives", true],
    ["update-yt-dlp", "Update yt-dlp", false],
  ]);
  // what the user trusted is the same for the source (only the new block is new)
  expect(c.before[0].run).toBe(before.before[0].run);
});

sh(
  "runner: the blocks before run in order, a failure skips the rest, and the sources' ids are the items",
  async () => {
    const dir = folder(
      JSON.stringify({
        name: "b",
        before: [
          { id: "tool", run: "touch tool-updated" },
          { id: "one", run: "printf 'x1\\nx2\\n'", newItems: true },
          { id: "two", run: "printf 'x2\\nx3\\n'", newItems: true },
        ],
        steps: [{ id: "make", run: "mkdir -p out && touch out/{id}", done: "out/{id}" }],
        after: [{ id: "end", run: "touch ended" }],
      }),
    );
    const config = loadConfig(dir);
    await run(startRun(config, { items: "start", by: "terminal" }));
    expect(existsSync(join(dir, "tool-updated"))).toBe(true);
    const state = computeState(config);
    expect(state.items.map((i) => `${i.id}:${i.status}`).sort()).toEqual(["x1:done", "x2:done", "x3:done"]);
    expect(state.found.sort()).toEqual(["x1", "x2", "x3"]);
    expect(state.before.one.status).toBe("done");
    expect(existsSync(join(dir, "ended"))).toBe(true);

    // one alone (Run on its box): what it finds is recorded, not run
    await run(startRun(config, { items: [], onlyBefore: "two", by: "window" }));
    const events = readRuns(dir)[0].events;
    expect(events.filter((e) => !e.step.startsWith("_")).map((e) => `${e.step}:${e.event}`)).toEqual([
      "two:start",
      "two:done",
    ]);

    // a failing block before: the ones after it are skipped, the end steps too when there is no step per item
    const dir2 = folder(
      JSON.stringify({
        name: "c",
        before: [
          { id: "pull", run: "exit 1" },
          { id: "list", run: "echo y1", newItems: true },
        ],
        after: [{ id: "deploy", run: "touch deployed" }],
      }),
    );
    const c2 = loadConfig(dir2);
    await run(startRun(c2, { items: "start", by: "terminal" }));
    const e2 = readRuns(dir2)[0].events.filter((e) => !e.step.startsWith("_"));
    expect(e2.map((e) => `${e.step}:${e.event}`)).toEqual([
      "pull:start",
      "pull:failed",
      "list:skipped",
      "deploy:skipped",
    ]);
    // no step per item, nothing failed: Start is the blocks before, then the ones at the end
    writeFileSync(
      join(dir2, "workflow.json"),
      JSON.stringify({ name: "c", after: [{ id: "deploy", run: "touch deployed" }] }),
    );
    await run(startRun(loadConfig(dir2), { items: "start", by: "terminal" }));
    expect(existsSync(join(dir2, "deployed"))).toBe(true);
  },
);
