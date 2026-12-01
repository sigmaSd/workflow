// How the window is laid out, kept in the app's data folder (layout.json) so it survives a restart: the
// window's address changes at each launch (a free port), and the browser's own storage goes with it. The
// dock and Edit/Locked are the window's; the flow's height and the side pane's width are each workflow's
// (the user, 1 Dec 2026: "a size saved for each workflow").

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type Sizes = { flowHeight?: number; sideWidth?: number };
export type Layout = { dock?: "bottom" | "right"; edit?: boolean; projects: Record<string, Sizes> };

const FILE = "layout.json";
/** A size outside this range (in CSS pixels) is not one a window could have: refused. */
const MAX_PX = 20_000;

export function readLayout(dataDir: string): Layout {
  try {
    const l = JSON.parse(readFileSync(join(dataDir, FILE), "utf8")) as Partial<Layout>;
    return { ...l, projects: l.projects && typeof l.projects === "object" ? l.projects : {} };
  } catch {
    return { projects: {} }; // first launch
  }
}

function writeLayout(dataDir: string, l: Layout): void {
  mkdirSync(dataDir, { recursive: true });
  const file = join(dataDir, FILE);
  writeFileSync(`${file}.tmp`, `${JSON.stringify(l, null, 2)}\n`);
  renameSync(`${file}.tmp`, file);
}

const size = (v: unknown) =>
  v === null
    ? null
    : typeof v === "number" && Number.isFinite(v) && v > 0 && v <= MAX_PX
      ? Math.round(v)
      : undefined;

/**
 * Merges what the window sent: `dock`, `edit`, and for `dir` (a project already opened) `flowHeight` and
 * `sideWidth` (null forgets one). Anything else, or a value that can't be one, is an error.
 */
export function updateLayout(dataDir: string, body: Record<string, unknown>, dir: string | null): Layout {
  const l = readLayout(dataDir);
  for (const [k, v] of Object.entries(body)) {
    if (k === "dir") continue;
    if (k === "dock") {
      if (v !== "bottom" && v !== "right") throw new Error("dock is bottom or right");
      l.dock = v;
    } else if (k === "edit") {
      if (typeof v !== "boolean") throw new Error("edit is true or false");
      l.edit = v;
    } else if (k === "flowHeight" || k === "sideWidth") {
      if (!dir) throw new Error(`${k} needs a project`);
      const px = size(v);
      if (px === undefined) throw new Error(`${k} is a size in pixels`);
      const sizes = (l.projects[dir] ??= {});
      if (px === null) delete sizes[k];
      else sizes[k] = px;
    } else throw new Error(`unknown layout key: ${k}`);
  }
  writeLayout(dataDir, l);
  return l;
}

/** A project forgotten: its sizes go too. */
export function forgetLayout(dataDir: string, dir: string): void {
  const l = readLayout(dataDir);
  if (!(dir in l.projects)) return;
  delete l.projects[dir];
  writeLayout(dataDir, l);
}
