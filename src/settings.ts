// The settings in effect for a project: workflow.json's defaults, overridden by what was chosen in the window
// (.workflow/settings.json, runlog.ts), turned into the environment variables every command gets.

import type { Config } from "./config.ts";
import type { SavedSettings } from "./runlog.ts";

/** How many items go through the steps at the same time, unless the project's settings say otherwise. */
export const DEFAULT_CONCURRENCY = 2;
export const MAX_CONCURRENCY = 16;

export type Effective = {
  /** Setting id → its value now (a choice's label, a number, a boolean, a text). */
  values: Record<string, string | number | boolean>;
  concurrency: number;
  /** Optional after step id → on. Required after steps are always on. */
  after: Record<string, boolean>;
};

export function effective(config: Config, saved: SavedSettings): Effective {
  const values: Effective["values"] = {};
  for (const s of config.settings) {
    const v = saved[s.id];
    if (s.kind === "choice")
      values[s.id] = typeof v === "string" && s.choices.some((c) => c.label === v) ? v : s.default;
    else if (s.kind === "number")
      values[s.id] =
        typeof v === "number" && Number.isFinite(v) ? Math.min(s.max, Math.max(s.min, v)) : s.default;
    else if (s.kind === "toggle") values[s.id] = typeof v === "boolean" ? v : s.default;
    else values[s.id] = typeof v === "string" ? v : s.default;
  }
  const c = saved.concurrency;
  const concurrency =
    typeof c === "number" && Number.isInteger(c)
      ? Math.min(MAX_CONCURRENCY, Math.max(1, c))
      : DEFAULT_CONCURRENCY;
  const after: Effective["after"] = {};
  for (const a of config.after) after[a.id] = a.optional ? saved[`after.${a.id}`] !== false : true;
  return { values, concurrency, after };
}

/** The environment variables the settings add to every command. */
export function settingsEnv(config: Config, eff: Effective): Record<string, string> {
  const env: Record<string, string> = {};
  for (const s of config.settings) {
    const v = eff.values[s.id];
    if (s.kind === "choice") Object.assign(env, s.choices.find((c) => c.label === v)?.env ?? {});
    else if (s.kind === "toggle") env[s.env] = v ? "1" : "0";
    else env[s.env] = String(v);
  }
  return env;
}

/** Checks a value sent by the window before it is saved. Returns the cleaned value, or null if refused. */
export function cleanValue(config: Config, key: string, value: unknown): string | number | boolean | null {
  if (key === "concurrency")
    return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_CONCURRENCY
      ? value
      : null;
  if (key.startsWith("after.")) {
    const a = config.after.find((x) => `after.${x.id}` === key);
    return a?.optional && typeof value === "boolean" ? value : null;
  }
  const s = config.settings.find((x) => x.id === key);
  if (!s) return null;
  if (s.kind === "choice")
    return typeof value === "string" && s.choices.some((c) => c.label === value) ? value : null;
  if (s.kind === "number")
    return typeof value === "number" && Number.isFinite(value) && value >= s.min && value <= s.max
      ? value
      : null;
  if (s.kind === "toggle") return typeof value === "boolean" ? value : null;
  return typeof value === "string" && value.length <= 2000 ? value : null;
}
