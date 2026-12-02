// What a run did, in plain words: the line the command line prints at the end of a run (in the timer's
// journal) and, with --notify (the schedule's runs, src/schedule.ts), a desktop notification through
// notify-send. Worked out from the run's log (runlog.ts), like everything the window shows; the window shows
// the last scheduled run's summary in its schedule popover.
//
// English for now, the words kept together below (T) for a translation later, like the page's strings.ts.

import { join } from "node:path";
import type { Config } from "./config.ts";
import { APP_DIR } from "./paths.ts";
import { ITEM_END, PLAN, type Run, type RunEvent } from "./runlog.ts";
import { run, type Result } from "./schedule.ts";

/** What a run did, from its log. */
export type RunSummary = {
  runId: string;
  by: string;
  started: number;
  ended: number | null;
  /** The new items the source found, that weren't items before (null: the source didn't run, a list of ids did). */
  found: string[] | null;
  /** A source failed: its error. */
  findError: string | null;
  /** Another block run before the items failed (updating a tool…): which, and its error. */
  beforeError: { step: string; error: string } | null;
  /** Items that went through their steps. */
  done: string[];
  failed: { item: string; step: string; error: string | null }[];
  waiting: { item: string; step: string; reason: string | null }[];
  /** Items the run didn't finish because it was stopped. */
  stopped: string[];
  /** The end steps that ran, in order, and how each ended. */
  end: { step: string; status: "done" | "failed" | "waiting"; error: string | null }[];
  /** The run itself broke (not a step): its error. */
  crashed: string | null;
};

/** How a notification asks for attention: a run that failed somewhere is critical (it stays on screen). */
export type Urgency = "low" | "normal" | "critical";

/** A summary in words: the notification's title and lines, its urgency, and one line for a log. */
export type Told = { title: string; body: string[]; urgency: Urgency; line: string };

const T = {
  nothingNew: "nothing new",
  done: (n: string) => `${n} done`,
  failed: (n: string) => `${n} failed`,
  waiting: (n: string) => `${n} waiting`,
  stepFailed: (step: string) => `${step} failed`,
  found: (k: number, noun: string) => `Found ${k} new ${noun}.`,
  foundNone: "Found nothing new.",
  findFailed: (plural: string, error: string) => `Couldn't look for new ${plural}: ${error}`,
  beforeFailed: (step: string, error: string) => `${step} failed: ${error}`,
  doneList: (list: string) => `Done: ${list}.`,
  failedAt: (item: string, step: string, error: string | null) =>
    `Failed: ${item} at ${step}${error ? ` (${error})` : ""}.`,
  waitingAt: (item: string, step: string, reason: string | null) =>
    `Waiting: ${item} at ${step}${reason ? ` (${reason})` : ""}.`,
  stopped: (n: string) => `Stopped before the end: ${n} not finished.`,
  more: (n: number) => `…and ${n} more.`,
  andMore: (n: number) => `and ${n} more`,
  endDone: (steps: string) => `Then: ${steps} done.`,
  endPart: (step: string, status: string, error: string | null) =>
    `${step} ${status}${error ? ` (${error})` : ""}`,
  endSome: (parts: string) => `Then: ${parts}.`,
  endNone: (steps: string) => `${steps}: not run this time.`,
  crashed: (error: string) => `The run stopped on an error: ${error}`,
  skippedTitle: (name: string) => `${name}: skipped`,
  skipped: "skipped: a run was already going",
  notRunTitle: (name: string) => `${name}: not run`,
  notTrusted:
    "Its workflow.json changed since you trusted it (or was never trusted): open the project in Workflow and look at its commands.",
  and: " and ",
};

/** The summary of one run, from its log. */
export function summarize(config: Config, r: Run): RunSummary {
  const { events, info } = r;
  const planned = events.find((e) => e.step === PLAN && e.plan);
  const plan = new Set(planned?.plan ?? []);
  // the blocks before the items, and among them the sources: what they found, whether one failed
  const once = (ids: Set<string>) =>
    events.filter((e) => ids.has(e.step) && !e.item && e.event !== "start" && e.event !== "skipped");
  const sources = once(new Set(config.before.filter((b) => b.newItems).map((b) => b.id)));
  const others = once(new Set(config.before.filter((b) => !b.newItems).map((b) => b.id)));
  const sourceFailed = sources.find((e) => e.event === "failed");
  const otherFailed = others.find((e) => e.event === "failed");
  // the last attempt of an item, at the step where it stopped
  const lastOf = (item: string, event: RunEvent["event"]) =>
    events.findLast((e) => e.item === item && !e.step.startsWith("_") && e.event === event);
  const s: RunSummary = {
    runId: info.runId,
    by: info.by,
    started: info.started,
    ended: r.ended,
    // new: not an item before this run (recorded since 30 Nov 2026; before, what it found and took)
    found: sources.length
      ? (planned?.fresh ??
        sources.flatMap((e) => (e.found ?? []).map((f) => f.id)).filter((id) => plan.has(id)))
      : null,
    findError: sourceFailed ? (sourceFailed.error ?? "failed") : null,
    beforeError: otherFailed ? { step: otherFailed.step, error: otherFailed.error ?? "failed" } : null,
    done: [],
    failed: [],
    waiting: [],
    stopped: [],
    end: [],
    crashed: events.find((e) => e.step === PLAN && e.event === "failed")?.error ?? null,
  };
  for (const e of events) {
    if (e.step !== ITEM_END || !e.item) continue;
    const item = e.item;
    if (e.event === "done") s.done.push(item);
    else if (e.event === "waiting") {
      const w = lastOf(item, "waiting");
      // the exit code alone says nothing the word "waiting" doesn't
      const reason = w?.error && !/^exited with code \d+$/.test(w.error) ? w.error : null;
      s.waiting.push({ item, step: w?.step ?? "?", reason });
    } else if (e.event === "failed") {
      const f = lastOf(item, "failed");
      // Stop shows as a failure "stopped" on the command it ended: not the item's fault
      if (f?.error === "stopped") s.stopped.push(item);
      else s.failed.push({ item, step: f?.step ?? "?", error: f?.error ?? null });
    } else if (e.event === "skipped" && plan.has(item)) s.stopped.push(item);
  }
  for (const a of config.after) {
    const e = events.findLast((x) => !x.item && x.step === a.id);
    if (!e || e.event === "skipped") continue;
    // started and never ended: the run was cut off there
    const status = e.event === "start" ? "failed" : e.event;
    s.end.push({ step: a.id, status, error: e.event === "start" ? "stopped" : (e.error ?? null) });
  }
  return s;
}

/** Whether the run went wrong somewhere: an item or an end step failed, the source failed, or the run broke. */
export function hadFailures(s: RunSummary): boolean {
  return !!(
    s.failed.length ||
    s.findError ||
    s.beforeError ||
    s.crashed ||
    s.end.some((e) => e.status === "failed")
  );
}

/** A summary in words, with the project's names for its items and steps. */
export function describe(config: Config, s: RunSummary): Told {
  const [one, many] = config.item.noun;
  const n = (k: number) => `${k} ${k === 1 ? one : many}`;
  const label = (id: string) =>
    [...config.before, ...config.steps, ...config.after].find((x) => x.id === id)?.label ?? id;
  const capped = <X>(list: X[], line: (x: X) => string) =>
    list.length > MAX_LINES
      ? [...list.slice(0, MAX_LINES).map(line), T.more(list.length - MAX_LINES)]
      : list.map(line);

  const head: string[] = [];
  // the noun once: "2 episodes done, 1 failed"
  const count = (k: number) => (head.length ? String(k) : n(k));
  if (s.done.length) head.push(T.done(count(s.done.length)));
  if (s.failed.length) head.push(T.failed(count(s.failed.length)));
  if (s.waiting.length && !s.done.length && !s.failed.length) head.push(T.waiting(n(s.waiting.length)));
  if (s.beforeError) head.push(T.stepFailed(label(s.beforeError.step)));
  for (const e of s.end) if (e.status === "failed") head.push(T.stepFailed(label(e.step)));
  if (!head.length) head.push(T.nothingNew);

  const body: string[] = [];
  if (s.crashed) body.push(T.crashed(lastLine(s.crashed)));
  if (s.beforeError) body.push(T.beforeFailed(label(s.beforeError.step), lastLine(s.beforeError.error)));
  if (s.findError) body.push(T.findFailed(many, lastLine(s.findError)));
  else if (s.found)
    body.push(s.found.length ? T.found(s.found.length, s.found.length === 1 ? one : many) : T.foundNone);
  if (s.done.length) body.push(T.doneList(listed(s.done)));
  body.push(...capped(s.failed, (f) => T.failedAt(f.item, label(f.step), f.error && lastLine(f.error))));
  body.push(...capped(s.waiting, (w) => T.waitingAt(w.item, label(w.step), w.reason && lastLine(w.reason))));
  if (s.stopped.length) body.push(T.stopped(n(s.stopped.length)));
  if (s.end.length && s.end.every((e) => e.status === "done"))
    body.push(T.endDone(joined(s.end.map((e) => label(e.step)))));
  else if (s.end.length)
    body.push(
      T.endSome(
        s.end
          .map((e) =>
            T.endPart(label(e.step), e.status, e.status === "done" ? null : lastLine(e.error ?? "")),
          )
          .join(", "),
      ),
    );
  else if (config.after.length) body.push(T.endNone(joined(config.after.map((a) => a.label))));

  const full = `${config.name}: ${head.join(", ")}`;
  return {
    title: full,
    body,
    urgency: hadFailures(s) ? "critical" : "normal",
    line: `${full}. ${body.join(" ")}`,
  };
}

/** What --notify says when the run didn't start because another was going (low: nothing went wrong). */
export function skippedNotice(config: Config): Told {
  return { title: T.skippedTitle(config.name), body: [T.skipped], urgency: "low", line: T.skipped };
}

/** What a scheduled run says when the project isn't trusted (any more): nothing ran. */
export function notTrustedNotice(config: Config): Told {
  return {
    title: T.notRunTitle(config.name),
    body: [T.notTrusted],
    urgency: "critical",
    line: `${T.notRunTitle(config.name)}: ${T.notTrusted}`,
  };
}

/** How many failures or waiting items a notification lists by name. */
const MAX_LINES = 5;

/**
 * Shows a desktop notification (notify-send, as "Workflow", with its icon). `send` runs the program: tests
 * pass a fake. False when it couldn't (no notify-send, no desktop session): the summary is in the log anyway.
 */
export async function notify(
  told: Told,
  send: (cmd: string, args: string[]) => Promise<Result> = run,
): Promise<boolean> {
  const r = await send("notify-send", [
    "--app-name=Workflow",
    `--urgency=${told.urgency}`,
    // a package's launcher gives a copy (src/cli-launcher.ts): notify-send can't read inside app.asar
    `--icon=${process.env.WORKFLOW_ICON || join(APP_DIR, "app", "icon.png")}`,
    told.title,
    // GNOME reads a little markup in the body: an id or an error with < or & must show as written
    told.body.join("\n").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"),
  ]);
  return r.code === 0;
}

/** The last line of an error: the one that says what went wrong, usually. */
function lastLine(text: string): string {
  const line =
    text
      .split("\n")
      .map((l) => l.trim())
      .findLast(Boolean) ?? "";
  return line.length > 140 ? `${line.slice(0, 139)}…` : line;
}

/** "a, b, c, d, e and 3 more": ids in a line (the item's id says which; titles would make it long). */
function listed(ids: string[]): string {
  return ids.length > MAX_LINES
    ? `${ids.slice(0, MAX_LINES).join(", ")} ${T.andMore(ids.length - MAX_LINES)}`
    : joined(ids);
}

/** "a, b and c". */
function joined(list: string[]): string {
  return list.length > 1 ? `${list.slice(0, -1).join(", ")}${T.and}${list.at(-1)}` : (list[0] ?? "");
}
