// Workflow from a terminal or a timer, without the window: the same runner and the same run log, so the
// window shows these runs too (and can stop them: it sends SIGTERM, which stops the commands here).
//
//   node app/cli.ts run <folder>                       start: the source's new items and every unfinished one,
//                                                      through the steps, then the steps at the end
//   node app/cli.ts run <folder> --failed              retry what failed or waited
//   node app/cli.ts run <folder> --items a,b [--from step | --only step]
//   node app/cli.ts status <folder>                    where every item stands
//
// The terminal is the user: no trust prompt here (that protects the window from a workflow.json it never saw).
// The same locks as the window's (src/runner.ts): a run here can go while the window builds (Run on an end
// box); its own end steps then wait for that build to end.

import { resolve } from "node:path";
import { ConfigError, loadConfig } from "../src/config.ts";
import { startRun, type RunRequest } from "../src/runner.ts";
import { computeState } from "../src/state.ts";

const USAGE = `usage:
  node app/cli.ts run <folder> [--failed | --unfinished | --items a,b,… [--from <step> | --only <step>]]
  node app/cli.ts status <folder>`;

function arg(name: string): string | null {
  const i = process.argv.indexOf(name);
  return i > 0 ? (process.argv[i + 1] ?? null) : null;
}

async function main(): Promise<number> {
  const [command, folder] = process.argv.slice(2);
  if (!command || !folder || !["run", "status"].includes(command)) {
    console.error(USAGE);
    return 2;
  }
  const config = loadConfig(resolve(folder));

  if (command === "status") {
    const state = computeState(config);
    const width = Math.max(...config.steps.map((s) => s.id.length), 6);
    for (const s of config.steps) {
      const c = state.counts[s.id];
      const parts = Object.entries(c)
        .filter(([, n]) => n > 0)
        .map(([k, n]) => `${n} ${k}`);
      console.log(`${s.id.padEnd(width)}  ${parts.join(", ")}`);
    }
    for (const i of state.items.filter((i) => i.status === "failed" || i.status === "waiting"))
      console.log(
        `${i.status.padEnd(7)} ${i.id} at ${i.at}: ${(i.at && i.steps[i.at].error?.split("\n").pop()) ?? ""}`,
      );
    for (const r of state.runs)
      console.log(
        r.kind === "end"
          ? `running: ${r.runId} (end steps: ${r.chain.map((c) => c.step).join(" → ")})`
          : `running: ${r.runId} (${r.finished}/${r.total})`,
      );
    return 0;
  }

  let items: RunRequest["items"];
  if (process.argv.includes("--failed")) items = "failed";
  else if (process.argv.includes("--unfinished")) items = "unfinished";
  else if (arg("--items")) items = arg("--items")!.split(",").filter(Boolean);
  else items = "start"; // the workflow from the beginning, as the window's Start (--new: its old name)
  const h = startRun(config, { items, from: arg("--from"), only: arg("--only"), by: "terminal" });
  if ("busy" in h) {
    console.error(
      `a run taking items is already going in ${config.dir} (${h.busy.runId}, pid ${h.busy.pid})`,
    );
    return 3;
  }
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => h.stop());
  console.log(`run ${h.runId}: logs in ${config.dir}/.workflow/`);
  await h.finished;

  const state = computeState(config);
  const runIds = new Set([h.runId]);
  const mine = state.items.filter((i) => Object.values(i.steps).some((s) => s.runId && runIds.has(s.runId)));
  const failed = mine.filter((i) => i.status === "failed");
  for (const i of mine) console.log(`${i.status.padEnd(7)} ${i.id}${i.at ? ` (at ${i.at})` : ""}`);
  for (const [id, a] of Object.entries(state.after))
    if (a.runId === h.runId) console.log(`${a.status.padEnd(7)} ${id}`);
  return failed.length || Object.values(state.after).some((a) => a.runId === h.runId && a.status === "failed")
    ? 1
    : 0;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(err instanceof ConfigError ? err.message : err);
    process.exit(2);
  },
);
