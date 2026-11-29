// Every string the window shows, in one place (English for now; kept as keys so .po translations can follow,
// node-ts-stack "Translations"). Functions take what varies.

export const S = {
  openProject: "Open folder…",
  recent: "Recent",
  forget: "Forget",
  noProject: "Open a project folder that has a workflow.json to see its pipeline.",
  configProblems: "This project's workflow.json has problems:",

  trustTitle: "Run this project's commands?",
  trustText:
    "Workflow runs the commands in this workflow.json as you, in the project folder, like an npm script. Look at them before you go on.",
  trustChangedTitle: "Some commands changed",
  trustChanged:
    "Since you last trusted this project, these commands in its workflow.json changed (labels and descriptions don't count). Look at them before you go on.",
  added: "(new)",
  removed: "(removed)",
  trust: "Trust and continue",

  start: "▶ Start",
  startHelp:
    "Runs the workflow from the beginning: its first box looks for new items (when it has one), then the new ones and every unfinished one go through the steps, and the steps at the end follow. The same as the evening timer.",
  runSelected: (n: number, noun: string) => `Run the ${n} selected ${noun}`,
  clearSelection: "Clear",
  stop: "Stop",
  busy: "A run is already going in this project.",

  atATime: "at a time",
  waitingTurn: (n: number, noun: string) => `${n} ${noun} of this run waiting their turn`,
  atATimeHelp: "How many may be at this step at once. Empty: no limit. The others wait their turn.",
  find: "Find",
  thenLabel: "Once at the end",
  thenAbout: (items: string) =>
    `These run once per run, after the ${items}, not once for each: they act on all of them together (saving, building, publishing).\n\nThey run only when at least one of the ${items} went through the last step in that run, so redoing an earlier step alone doesn't rebuild or publish anything. If one fails, the ones after it are skipped.`,
  aboutOf: "About",
  afterOn: "after runs",
  afterOff: "only when asked",
  afterSwitchHelp:
    "Ticked: this runs at the end of a run in which items went through the last step. Not ticked: only when you press Run now (say, once a long batch is over).",
  runNow: "Run now",
  runNowHelp: "Runs this step now, and the ones after it that are ticked.",
  settings: "Settings",

  status: {
    done: "done",
    stale: "out of date",
    running: "running",
    waiting: "waiting",
    failed: "failed",
    todo: "to do",
  } as Record<string, string>,
  statusHelp: {
    done: "Its file is there.",
    stale: "Done before an earlier step was redone: run it again to bring it up to date.",
    running: "Running now.",
    waiting: "Not ready yet (the command said: try later).",
    failed: "The last attempt failed.",
    todo: "Not done yet.",
  } as Record<string, string>,

  filters: {
    all: "All",
    unfinished: "Unfinished",
    failed: "Failed",
    waiting: "Waiting",
    running: "Running",
    stale: "Out of date",
  } as Record<string, string>,
  search: "Search",
  none: "Nothing here.",
  selectAll: "Select all shown",
  runShown: (n: number, noun: string, step: string | null) =>
    step ? `Run these ${n} ${noun} from ${step}` : `Run these ${n} ${noun}`,
  runShownHelp: (noun: string) =>
    `Each of these ${noun} goes through the following steps in order; each step takes as many at once as its "at a time" says.`,
  runShownConfirm: (n: number, noun: string, step: string | null) =>
    `Run ${n} ${noun}${step ? ` from ${step}` : ""}?`,
  trustFirst: "Trust this project's workflow.json first.",

  runningNow: "Running",
  progress: (done: number, total: number, noun: string) => `${done} of ${total} ${noun}`,
  findingItems: "Finding new items…",

  runFromHere: "Run from here",
  runOnly: "Only this step",
  attempts: "Attempts",
  log: "Log",
  retryAfter: (t: number) =>
    `try again after ${new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`,
  live: "Live",
  following: "following live",
  wholeLog: "the whole log",
  noOutput: "(nothing printed yet)",
  outputs: "Output",
  notWritten: "not written yet",
  truncated: (kb: number) => `Only the first ${kb} KB are shown.`,
  close: "Close",
  noAttempts: "Not run from Workflow yet.",
  by: { window: "from the window", terminal: "from a terminal" } as Record<string, string>,

  ago: (ms: number) => {
    const s = Math.round(ms / 1000);
    if (s < 60) return "just now";
    const m = Math.round(s / 60);
    if (m < 60) return `${m} min ago`;
    const h = Math.round(m / 60);
    if (h < 48) return `${h} h ago`;
    return `${Math.round(h / 24)} days ago`;
  },
  took: (ms: number) => {
    const s = Math.round(ms / 1000);
    if (s < 60) return `${s} s`;
    const m = Math.floor(s / 60);
    return m < 60 ? `${m} min ${s % 60} s` : `${Math.floor(m / 60)} h ${m % 60} min`;
  },
};
