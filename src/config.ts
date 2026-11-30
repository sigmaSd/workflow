// A project's pipeline, as its workflow.json describes it: read, checked and given defaults here, so the rest
// of the app (state.ts, runner.ts, the window) can trust its shape. docs/design.md explains every field.

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, normalize, sep } from "node:path";
import { type ParseError, parse as parseJsonc, printParseErrorCode } from "jsonc-parser";
import { insideProject } from "./events.ts";

/** One file a step writes, shown in the item's trail. */
export type Output = { label: string; file: string };

/** A command run once per item, in order. */
export type Step = {
  id: string;
  label: string;
  hint: string;
  /** A longer explanation, shown on request (the ⓘ on its box): what it does, why, what can go wrong. */
  about: string;
  run: string;
  done: string | null;
  outputs: Output[];
  /** How many items may be at this step at once (null: no limit); the window can change it. */
  atATime: number | null;
  /** Seconds to wait between two starts of this step (to be gentle with a website, say). */
  pauseBetween: number;
  /**
   * Where to start again when this step failed: an earlier step whose output this one only checks (a check
   * of a model's reply fails the same way until the reply is made again). Null: this step itself.
   */
  retryFrom: string | null;
  /** The file to open from its box ("Script"): workflow.json's `script`, else found in `run` (scriptIn). */
  script: string | null;
};

/**
 * A command run once per run, before the items (update a tool, pull, look for new items). One that gives new
 * items (`newItems`) is a source: each line it prints, "id" or "id<TAB>title", is an item. `"find"` in a
 * workflow.json written before 1 Dec 2026 is one of these, first, with the id "find".
 */
export type BeforeStep = {
  id: string;
  label: string;
  hint: string;
  about: string;
  run: string;
  newItems: boolean;
  script: string | null;
};

/**
 * A command run once per run, after the items (commit, build, publish). Each has an on/off switch in the
 * window; `on` is its default ("optional": true, the older spelling, meant on as well).
 */
export type AfterStep = {
  id: string;
  label: string;
  hint: string;
  about: string;
  run: string;
  on: boolean;
  script: string | null;
};

/** One choice of a "choice" setting: picking it sets these environment variables for every command. */
export type Choice = { label: string; env: Record<string, string> };

/** A setting shown on the diagram (on its step's box, or on the toolbar when it has no step). */
export type Setting =
  | {
      id: string;
      label: string;
      about: string;
      step: string | null;
      kind: "choice";
      choices: Choice[];
      default: string;
    }
  | {
      id: string;
      label: string;
      about: string;
      step: string | null;
      kind: "number";
      env: string;
      min: number;
      max: number;
      default: number;
    }
  | {
      id: string;
      label: string;
      about: string;
      step: string | null;
      kind: "toggle";
      env: string;
      default: boolean;
    }
  | {
      id: string;
      label: string;
      about: string;
      step: string | null;
      kind: "text";
      env: string;
      default: string;
    };

export type Config = {
  /** The project folder (absolute). */
  dir: string;
  name: string;
  item: { noun: [string, string]; title: { file: string; field: string }[] };
  /**
   * Path templates where existing items are found ({id} = one path segment): workflow.json's `items`, or
   * without it the steps' done files that name the item.
   */
  items: string[];
  /** The blocks run once before the items, in order; those with newItems find the items. */
  before: BeforeStep[];
  steps: Step[];
  after: AfterStep[];
  settings: Setting[];
  /**
   * SHA-256 of what can run (commandsOf): trust is given to these exact commands, so editing a label, a
   * hint or a description doesn't ask again, while any changed command does.
   */
  hash: string;
  /** SHA-1 of workflow.json's text: an edit from the window applies to the file it was made from (edit.ts). */
  version: string;
};

export const CONFIG_FILE = "workflow.json";

/** Item ids end up in file names and shell commands: only these characters. */
export const ID_RE = /^[A-Za-z0-9_-]+$/;
const NAME_RE = /^[a-z][a-z0-9_-]*$/;

export class ConfigError extends Error {
  problems: string[];
  constructor(file: string, problems: string[]) {
    super(`${file}:\n  ${problems.join("\n  ")}`);
    this.problems = problems;
  }
}

/** Fills a path or command template with an item id (already checked against ID_RE, so no quoting needed). */
export function fill(template: string, id: string): string {
  return template.replaceAll("{id}", id);
}

/** Reads and checks `<dir>/workflow.json`. Throws ConfigError listing every problem at once. */
export function loadConfig(dir: string): Config {
  const file = join(dir, CONFIG_FILE);
  if (!existsSync(file)) throw new ConfigError(file, [`no ${CONFIG_FILE} in this folder`]);
  const text = readFileSync(file, "utf8");
  const problems: string[] = [];
  const config = parse(readJsonc(text, problems), problems);
  if (problems.length || !config) throw new ConfigError(file, problems);
  // each step's script, as a file that exists now (a declared one that doesn't: none, rather than a dead link)
  for (const s of [...config.before, ...config.steps, ...config.after])
    s.script = s.script !== null ? existingFile(dir, s.script) : scriptIn(dir, s.run);
  return {
    ...config,
    dir,
    hash: createHash("sha256")
      .update(JSON.stringify(commandsOf(config)))
      .digest("hex"),
    version: createHash("sha1").update(text).digest("hex"),
  };
}

/** What would be wrong with this text as a workflow.json (empty: nothing). For edits before they are saved. */
export function problemsOf(text: string): string[] {
  const problems: string[] = [];
  parse(readJsonc(text, problems), problems);
  return problems;
}

/**
 * JSON with comments (// and /* *\/) and trailing commas, as people write it by hand: the edits from the
 * window keep them (edit.ts). Syntax errors are listed with their line.
 */
export function readJsonc(text: string, problems: string[]): unknown {
  const errors: ParseError[] = [];
  const raw: unknown = parseJsonc(text, errors, { allowTrailingComma: true, disallowComments: false });
  for (const e of errors.slice(0, 5)) {
    const line = text.slice(0, e.offset).split("\n").length;
    problems.push(`not valid JSON: ${printParseErrorCode(e.error)} at line ${line}`);
  }
  return raw;
}

/** One thing that can run: a command, or the environment a setting's choice gives every command. */
export type Command = { key: string; label: string; run: string };

/**
 * Everything in a workflow.json that decides what runs, in a stable order: what the user trusts (and what a
 * new trust prompt compares, to show only what changed).
 */
export function commandsOf(config: Pick<Config, "before" | "steps" | "after" | "settings">): Command[] {
  const list: Command[] = [];
  // the source of a workflow.json from before 1 Dec 2026 keeps its key: trusting it again isn't needed
  for (const s of config.before)
    list.push({ key: s.id === "find" && s.newItems ? "find" : `before:${s.id}`, label: s.id, run: s.run });
  for (const s of config.steps) list.push({ key: `step:${s.id}`, label: s.id, run: s.run });
  for (const s of config.after) list.push({ key: `after:${s.id}`, label: s.id, run: s.run });
  for (const s of config.settings)
    if (s.kind === "choice")
      for (const c of s.choices)
        list.push({
          key: `setting:${s.id}:${c.label}`,
          label: `${s.label}: ${c.label}`,
          run: Object.entries(c.env)
            .map(([k, v]) => `${k}=${v}`)
            .join("  "),
        });
  return list;
}

/** Every id found under one path template, e.g. "work/{id}/meta.json" → the folders in work/ holding a meta.json. */
export function listIds(dir: string, template: string): string[] {
  const parts = template.split("/");
  const at = parts.findIndex((p) => p.includes("{id}"));
  if (at < 0) return [];
  const [before, after] = parts[at].split("{id}");
  const parent = join(dir, ...parts.slice(0, at));
  let names: string[];
  try {
    names = readdirSync(parent);
  } catch {
    return []; // the folder doesn't exist yet: no items there
  }
  const ids: string[] = [];
  for (const name of names) {
    if (!name.startsWith(before) || !name.endsWith(after) || name.length <= before.length + after.length)
      continue;
    const id = name.slice(before.length, name.length - after.length);
    if (ID_RE.test(id) && existsSync(join(dir, fill(template, id)))) ids.push(id);
  }
  return ids;
}

type Raw = Record<string, unknown>;
const isObj = (v: unknown): v is Raw => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

function parse(raw: unknown, problems: string[]): Omit<Config, "dir" | "hash" | "version"> | null {
  if (!isObj(raw)) {
    if (!problems.length) problems.push("the file must hold one JSON object");
    return null;
  }
  const name = str(raw.name) ? raw.name : (problems.push(`"name" is required`), "");

  const rawItem = isObj(raw.item) ? raw.item : {};
  const noun: [string, string] =
    Array.isArray(rawItem.noun) && rawItem.noun.length === 2 && rawItem.noun.every(str)
      ? [rawItem.noun[0], rawItem.noun[1]]
      : ["item", "items"];
  // one place to read the title from, or several tried in order (an item's files change as it moves along)
  const title: Config["item"]["title"] = [];
  const rawTitles =
    rawItem.title === undefined ? [] : Array.isArray(rawItem.title) ? rawItem.title : [rawItem.title];
  for (const [i, t] of rawTitles.entries()) {
    if (isObj(t) && str(t.file) && str(t.field)) {
      if (checkPath(t.file, `item.title[${i}].file`, problems)) title.push({ file: t.file, field: t.field });
    } else problems.push(`"item.title" needs "file" and "field" (or a list of them)`);
  }

  // without "items": where the steps' done files are (a workflow made in the window has none at first)
  const items: string[] = [];
  if (raw.items !== undefined && (!Array.isArray(raw.items) || !raw.items.length))
    problems.push(`"items" needs at least one path with {id}`);
  else
    for (const [i, p] of ((raw.items as unknown[]) ?? []).entries()) {
      if (!str(p) || !p.includes("{id}")) problems.push(`items[${i}] must be a path containing {id}`);
      else if (checkPath(p, `items[${i}]`, problems)) items.push(p);
    }

  const ids = new Set<string>();
  const checkId = (id: unknown, where: string): id is string => {
    if (!str(id) || !NAME_RE.test(id)) {
      problems.push(`${where}: "id" must be lowercase letters, digits, - or _`);
      return false;
    }
    if (ids.has(id)) problems.push(`${where}: id "${id}" is used twice`);
    ids.add(id);
    return true;
  };

  const before: BeforeStep[] = [];
  const onceBlock = (s: Raw, where: string, newItems: boolean): BeforeStep => {
    if (!str(s.run)) problems.push(`${where}: "run" is required`);
    return {
      id: String(s.id),
      label: str(s.label) ? s.label : String(s.id),
      hint: str(s.hint) ? s.hint : "",
      about: str(s.about) ? s.about : "",
      run: String(s.run ?? ""),
      newItems,
      script: scriptField(s.script, `${where}.script`, problems),
    };
  };
  // the older spelling: one source, before everything else
  if (raw.find !== undefined) {
    if (isObj(raw.find) && str(raw.find.run)) {
      checkId("find", "find");
      before.push(onceBlock({ label: "Find", ...raw.find, id: "find" }, "find", true));
    } else problems.push(`"find" needs "run"`);
  }
  if (raw.before !== undefined && !Array.isArray(raw.before)) problems.push(`"before" must be a list`);
  else
    for (const [i, s] of ((raw.before as unknown[]) ?? []).entries()) {
      const where = `before[${i}]`;
      if (!isObj(s)) {
        problems.push(`${where} must be an object`);
        continue;
      }
      if (!checkId(s.id, where)) continue;
      if (s.newItems !== undefined && typeof s.newItems !== "boolean")
        problems.push(`${where}: "newItems" must be true or false`);
      before.push(onceBlock(s, where, s.newItems === true));
    }

  const steps: Step[] = [];
  if (raw.steps !== undefined && !Array.isArray(raw.steps)) problems.push(`"steps" must be a list`);
  else
    for (const [i, s] of ((raw.steps as unknown[]) ?? []).entries()) {
      const where = `steps[${i}]`;
      if (!isObj(s)) {
        problems.push(`${where} must be an object`);
        continue;
      }
      if (!checkId(s.id, where)) continue;
      if (!str(s.run)) problems.push(`${where}: "run" is required`);
      // no {id} needed: a script can read its item from WORKFLOW_ITEM (docs/protocol.md)
      const done =
        s.done === undefined
          ? null
          : str(s.done) && checkPath(s.done, `${where}.done`, problems)
            ? s.done
            : null;
      if (s.done !== undefined && done === null && !str(s.done))
        problems.push(`${where}: "done" must be a path`);
      const outputs: Output[] = [];
      if (Array.isArray(s.outputs))
        for (const [j, o] of s.outputs.entries()) {
          if (
            isObj(o) &&
            str(o.label) &&
            str(o.file) &&
            checkPath(o.file, `${where}.outputs[${j}]`, problems)
          )
            outputs.push({ label: o.label, file: o.file });
          else if (!isObj(o) || !str(o.label) || !str(o.file))
            problems.push(`${where}.outputs[${j}] needs "label" and "file"`);
        }
      const atATime =
        s.atATime === undefined || s.atATime === null
          ? null
          : Number.isInteger(s.atATime) && (s.atATime as number) >= 1
            ? (s.atATime as number)
            : (problems.push(`${where}: "atATime" must be a whole number from 1, or null for no limit`),
              null);
      const pauseBetween =
        s.pauseBetween === undefined
          ? 0
          : typeof s.pauseBetween === "number" && s.pauseBetween >= 0 && s.pauseBetween <= 3600
            ? s.pauseBetween
            : (problems.push(`${where}: "pauseBetween" must be seconds, from 0 to 3600`), 0);
      steps.push({
        id: s.id,
        retryFrom: str(s.retryFrom) ? s.retryFrom : null,
        atATime,
        pauseBetween,
        label: str(s.label) ? s.label : s.id,
        hint: str(s.hint) ? s.hint : "",
        about: str(s.about) ? s.about : "",
        run: String(s.run ?? ""),
        done,
        outputs,
        script: scriptField(s.script, `${where}.script`, problems),
      });
    }

  // retryFrom must name an earlier step: a retry goes back, never forward
  steps.forEach((s, i) => {
    if (s.retryFrom === null) return;
    const at = steps.findIndex((x) => x.id === s.retryFrom);
    if (at < 0 || at >= i) {
      problems.push(`steps[${i}]: "retryFrom" must name an earlier step`);
      s.retryFrom = null;
    }
  });

  const after: AfterStep[] = [];
  if (raw.after !== undefined && !Array.isArray(raw.after)) problems.push(`"after" must be a list`);
  else
    for (const [i, s] of ((raw.after as unknown[]) ?? []).entries()) {
      const where = `after[${i}]`;
      if (!isObj(s)) {
        problems.push(`${where} must be an object`);
        continue;
      }
      if (!checkId(s.id, where)) continue;
      if (!str(s.run)) problems.push(`${where}: "run" is required`);
      after.push({
        id: s.id,
        label: str(s.label) ? s.label : s.id,
        hint: str(s.hint) ? s.hint : "",
        about: str(s.about) ? s.about : "",
        run: String(s.run ?? ""),
        on: s.on !== false,
        script: scriptField(s.script, `${where}.script`, problems),
      });
    }

  if (raw.items === undefined)
    for (const s of steps) if (s.done?.includes("{id}") && !items.includes(s.done)) items.push(s.done);

  const stepIds = new Set([...before, ...steps, ...after].map((s) => s.id));
  const settings: Setting[] = [];
  const settingIds = new Set<string>();
  if (raw.settings !== undefined && !Array.isArray(raw.settings)) problems.push(`"settings" must be a list`);
  else
    for (const [i, s] of ((raw.settings as unknown[]) ?? []).entries()) {
      const where = `settings[${i}]`;
      if (!isObj(s) || !str(s.id) || !NAME_RE.test(s.id) || !str(s.label)) {
        problems.push(`${where} needs "id" (lowercase) and "label"`);
        continue;
      }
      if (settingIds.has(s.id) || s.id.startsWith("atATime"))
        problems.push(`${where}: id "${s.id}" is taken`);
      settingIds.add(s.id);
      const step = s.step === undefined ? null : str(s.step) && stepIds.has(s.step) ? s.step : null;
      if (s.step !== undefined && step === null) problems.push(`${where}: "step" names no step`);
      const base = { id: s.id, label: s.label, about: str(s.about) ? s.about : "", step };
      if (Array.isArray(s.choices)) {
        const choices: Choice[] = [];
        for (const [j, c] of s.choices.entries()) {
          const env = isObj(c) && isObj(c.env) ? c.env : null;
          if (!isObj(c) || !str(c.label) || !env || !Object.values(env).every((v) => typeof v === "string"))
            problems.push(`${where}.choices[${j}] needs "label" and "env" (names → text)`);
          else choices.push({ label: c.label, env: env as Record<string, string> });
        }
        if (!choices.length) problems.push(`${where}: "choices" is empty`);
        const def =
          str(s.default) && choices.some((c) => c.label === s.default)
            ? s.default
            : (choices[0]?.label ?? "");
        settings.push({ ...base, kind: "choice", choices, default: def });
      } else if (str(s.env) && /^[A-Z_][A-Z0-9_]*$/.test(s.env)) {
        const type = s.type ?? "text";
        if (type === "number") {
          const min = typeof s.min === "number" ? s.min : 0;
          const max = typeof s.max === "number" ? s.max : 1e9;
          const def = typeof s.default === "number" ? s.default : min;
          settings.push({ ...base, kind: "number", env: s.env, min, max, default: def });
        } else if (type === "toggle") {
          settings.push({ ...base, kind: "toggle", env: s.env, default: s.default === true });
        } else if (type === "text") {
          settings.push({
            ...base,
            kind: "text",
            env: s.env,
            default: typeof s.default === "string" ? s.default : "",
          });
        } else problems.push(`${where}: "type" must be number, toggle or text`);
      } else problems.push(`${where} needs "choices", or "env" (an UPPER_CASE variable name) and "type"`);
    }

  return { name, item: { noun, title }, items, before, steps, after, settings };
}

/** `"script": "pipeline/fetch.ts"` on a step: a path inside the project, or absent. */
function scriptField(v: unknown, where: string, problems: string[]): string | null {
  if (v === undefined) return null;
  if (!str(v)) {
    problems.push(`${where} must be a path`);
    return null;
  }
  return checkPath(v, where, problems) ? v : null;
}

/** Programs that run the file named after them (`node pipeline/fetch.ts`): their argument is the script. */
const RUNNERS = new Set(
  "node bun deno tsx ts-node python python3 uv uvx ruby perl php sh bash zsh fish npx pnpx bunx pnpm npm yarn exec env time nice nohup run".split(
    " ",
  ),
);

/**
 * The script a step's command runs, when it names one in the project: in each simple command (split at `;`,
 * `&&`, `||`, `|`), the command itself if it is a file (`scripts/extract.sh {id}`), or the first file given
 * to a program that runs files (`node pipeline/fetch.ts {id}`, `uv run tools/x.py`). Another program ends the
 * search in that command: `touch built` or `git add data` name files that aren't scripts; `pnpm -s build`
 * names none.
 */
export function scriptIn(dir: string, run: string): string | null {
  for (const part of run.split(/;|&&|\|\||\||\n|\(|\)/)) {
    for (const raw of part.trim().split(/\s+/)) {
      const word = raw.replace(/^["']|["']$/g, "");
      if (!word || word.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) continue; // options, VAR=x
      if (/[{}$`*?<>]/.test(word)) break; // a placeholder, a variable, a redirection: not a file name here
      const file = existingFile(dir, word);
      if (file) return file;
      if (!RUNNERS.has(word.split("/").pop()!)) break;
    }
  }
  return null;
}

/** A regular file inside the project, as a path relative to it, or null. */
function existingFile(dir: string, path: string): string | null {
  const rel = insideProject(dir, path);
  if (!rel) return null;
  try {
    return statSync(join(dir, rel)).isFile() ? rel : null;
  } catch {
    return null;
  }
}

/** Paths stay inside the project: relative, no "..". */
function checkPath(p: string, where: string, problems: string[]): boolean {
  const n = normalize(p);
  if (isAbsolute(p) || n.startsWith("..") || n.split(sep).includes("..")) {
    problems.push(`${where}: "${p}" must be a path inside the project`);
    return false;
  }
  return true;
}
