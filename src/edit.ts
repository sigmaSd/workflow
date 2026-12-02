// Changes to a workflow.json made in the window (docs/design.md, "Editing in the window"): add a block, change
// one of its fields, move it, remove it. Each is applied to the file's text with jsonc-parser, so the rest of
// the file stays as it was written: its comments, its order, its spacing. The result is checked like any
// workflow.json (config.ts) before it is saved: a change that would leave it broken is refused, with why.
//
// The blocks are in three lists: "before" (run once, before the items), "steps" (for each item) and "after"
// (run once, at the end). A workflow.json from before 1 Dec 2026 has its source as "find": the first change
// to the blocks before the items turns it into the first of "before" (same id, so its history stays).

import { applyEdits, type FormattingOptions, modify, type ModificationOptions } from "jsonc-parser";
import { problemsOf, readJsonc } from "./config.ts";

export type List = "before" | "steps" | "after";
export const LISTS: List[] = ["before", "steps", "after"];

export type EditOp =
  /** A new block at `at` in `list`: `block` holds its fields (at least a label and a command). */
  | { op: "add"; list: List; at: number; block: Record<string, unknown> }
  /** One field of a block: null, "" or an empty list removes it (the default applies). */
  | { op: "set"; list: List; id: string; field: string; value: unknown }
  /**
   * Moves a block to `at` in `to` (the same list or another: its fields that don't apply there go). `at`
   * counts the blocks of `to` without the one moved.
   */
  | { op: "move"; list: List; id: string; to: List; at: number }
  | { op: "remove"; list: List; id: string };

/** The fields the window may set on a block of each list (the rest is edited in the file). */
const FIELDS: Record<List, string[]> = {
  before: ["label", "run", "hint", "about", "newItems", "script"],
  steps: [
    "label",
    "run",
    "hint",
    "about",
    "done",
    "atATime",
    "pauseBetween",
    "retryFrom",
    "outputs",
    "script",
  ],
  after: ["label", "run", "hint", "about", "on", "script"],
};

export class EditError extends Error {
  problems: string[];
  constructor(message: string, problems: string[] = []) {
    super(message);
    this.problems = problems;
  }
}

const FORMAT: FormattingOptions = { insertSpaces: true, tabSize: 2, eol: "\n" };
const OPTS: ModificationOptions = { formattingOptions: FORMAT };

type Raw = Record<string, unknown>;
const isObj = (v: unknown): v is Raw => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Applies one change to a workflow.json's text. Returns the new text (checked: it reads as a valid workflow)
 * and, for a removal, the block as it was (to put it back: an "add" with it). Throws EditError.
 */
export function applyEdit(text: string, op: EditOp): { text: string; removed?: Raw; id?: string } {
  if (!LISTS.includes(op.list) || (op.op === "move" && !LISTS.includes(op.to)))
    throw new EditError("no such list of blocks");
  const touchesBefore = op.list === "before" || (op.op === "move" && op.to === "before");
  if (touchesBefore) text = moveFindIntoBefore(text);
  let raw = readRaw(text);
  let result: { removed?: Raw; id?: string } = {};

  switch (op.op) {
    case "add": {
      if (!isObj(op.block)) throw new EditError("a block needs its fields");
      const list = arrayOf(raw, op.list);
      const at = clamp(op.at, list.length);
      const asked = op.block.id;
      if (typeof asked === "string" && !allIds(raw).has(asked)) {
        // one put back (Undo after removing it): as it was, every field (the file's check says if it fits)
        text = insert(text, op.list, list.length, at, op.block);
        result = { id: asked };
        break;
      }
      const block = keep(op.list, op.block);
      if (typeof block.label !== "string" || !block.label.trim()) throw new EditError("give it a name");
      if (typeof block.run !== "string" || !block.run.trim()) throw new EditError("add the command it runs");
      block.label = block.label.trim();
      block.run = block.run.trim();
      // the id stays as it is when the name changes later: the run log and the settings refer to it
      const id = newId(raw, block.label as string);
      text = insert(text, op.list, list.length, at, { id, ...block });
      result = { id };
      break;
    }
    case "set": {
      const i = indexOf(raw, op.list, op.id);
      if (!FIELDS[op.list].includes(op.field)) throw new EditError(`"${op.field}" can't be changed here`);
      let value = op.value;
      if (typeof value === "string") value = value.trim();
      if (op.field === "label" && !value) throw new EditError("give it a name");
      if (op.field === "run" && !value) throw new EditError("a block needs a command");
      const empty = value === null || value === "" || (Array.isArray(value) && !value.length);
      // a field back to its default goes, rather than staying with the default spelled out
      const isDefault =
        empty || (op.field === "newItems" && value === false) || (op.field === "on" && value === true);
      text = apply(text, [op.list, i, op.field], isDefault ? undefined : value);
      break;
    }
    case "move": {
      const i = indexOf(raw, op.list, op.id);
      const block = (raw[op.list] as Raw[])[i];
      text = apply(text, [op.list, i], undefined);
      raw = readRaw(text);
      const moved = op.to === op.list ? block : keep(op.to, block, true);
      const list = arrayOf(raw, op.to);
      text = insert(text, op.to, list.length, clamp(op.at, list.length), moved);
      break;
    }
    case "remove": {
      const i = indexOf(raw, op.list, op.id);
      result = { removed: (raw[op.list] as Raw[])[i] };
      text = apply(text, [op.list, i], undefined);
      break;
    }
    default:
      throw new EditError("unknown change");
  }

  text = tidy(text);
  const problems = problemsOf(text);
  if (problems.length) throw new EditError("that would leave workflow.json with problems", problems);
  return { text, ...result };
}

/** A new workflow.json for a folder that has none: a name, and no blocks yet. */
export function newWorkflow(name: string): string {
  return `{
  // This project's workflow: the blocks are added and changed in Workflow's window, or here by hand.
  "name": ${JSON.stringify(name)},
  "steps": []
}
`;
}

/**
 * What still refers to blocks that moved or went: a retry from a step that is no longer before it, a setting
 * shown on a block that is gone. Those references are dropped (the retry is then from the step itself, the
 * setting shows on the toolbar) rather than refusing the change.
 */
function tidy(text: string): string {
  let raw = readRaw(text);
  const steps = Array.isArray(raw.steps) ? (raw.steps as unknown[]) : [];
  steps.forEach((s, i) => {
    if (!isObj(s) || typeof s.retryFrom !== "string") return;
    const at = steps.findIndex((x) => isObj(x) && x.id === s.retryFrom);
    if (at < 0 || at >= i) text = apply(text, ["steps", i, "retryFrom"], undefined);
  });
  raw = readRaw(text);
  const ids = allIds(raw);
  const settings = Array.isArray(raw.settings) ? (raw.settings as unknown[]) : [];
  settings.forEach((s, i) => {
    if (isObj(s) && typeof s.step === "string" && !ids.has(s.step))
      text = apply(text, ["settings", i, "step"], undefined);
  });
  return text;
}

/**
 * A workflow.json from before 1 Dec 2026 has its source as "find": it becomes the first block of "before",
 * with the id "find" (its history in the run log, and the trust given to its command, stay with it).
 */
function moveFindIntoBefore(text: string): string {
  const raw = readRaw(text);
  if (!isObj(raw.find)) return text;
  const block = { id: "find", label: "Find", ...raw.find, newItems: true };
  text = apply(text, ["find"], undefined);
  const list = arrayOf(readRaw(text), "before");
  return insert(text, "before", list.length, 0, block);
}

/** Puts a block at `at` in a list (making the list when the file has none). */
function insert(text: string, list: List, length: number, at: number, block: Raw): string {
  if (!Array.isArray(readRaw(text)[list])) return apply(text, [list], [block]);
  if (at >= length) return apply(text, [list, -1], block); // jsonc-parser: -1 appends
  return applyEdits(text, modify(text, [list, at], block, { ...OPTS, isArrayInsertion: true }));
}

function apply(text: string, path: (string | number)[], value: unknown): string {
  return applyEdits(text, modify(text, path, value, OPTS));
}

/** A block's fields that apply in a list (and, moved from another, without those that don't). */
function keep(list: List, block: Raw, moving = false): Raw {
  const out: Raw = {};
  if (moving && typeof block.id === "string") out.id = block.id;
  for (const [k, v] of Object.entries(block)) if (FIELDS[list].includes(k) && v !== undefined) out[k] = v;
  if (list !== "before") delete out.newItems;
  return out;
}

function readRaw(text: string): Raw {
  const problems: string[] = [];
  const raw = readJsonc(text, problems);
  if (problems.length || !isObj(raw)) throw new EditError("workflow.json isn't valid JSON now", problems);
  return raw;
}

function arrayOf(raw: Raw, list: List): unknown[] {
  const v = raw[list];
  return Array.isArray(v) ? v : [];
}

function indexOf(raw: Raw, list: List, id: string): number {
  const i = arrayOf(raw, list).findIndex((b) => isObj(b) && b.id === id);
  if (i < 0) throw new EditError("that block isn't in workflow.json any more");
  return i;
}

function allIds(raw: Raw): Set<string> {
  const ids = new Set<string>();
  if (isObj(raw.find)) ids.add("find");
  for (const list of LISTS)
    for (const b of arrayOf(raw, list)) if (isObj(b) && typeof b.id === "string") ids.add(b.id);
  return ids;
}

/** An id from the name: lowercase words joined by "-" ("Build site" → "build-site"), unique in the file. */
function newId(raw: Raw, label: string): string {
  const slug = label
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  // an id starts with a letter (config.ts): "2nd pass" → "step-2nd-pass", a name in another script → "step"
  const base = !slug ? "step" : /^[a-z]/.test(slug) ? slug : `step-${slug}`;
  const taken = allIds(raw);
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  return id;
}

const clamp = (at: unknown, length: number) =>
  typeof at === "number" && Number.isInteger(at) ? Math.max(0, Math.min(at, length)) : length;
