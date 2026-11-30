// Every string the window shows, in one place (English for now; kept as keys so .po translations can follow,
// node-ts-stack "Translations"). Functions take what varies.

export const S = {
  openProject: "Open folder…",
  openConfig: "Open workflow.json",
  switchProject: "Recent projects, open another",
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
  starting: "Starting…",
  stopping: "Stopping…",
  startHelp:
    "Runs the workflow from the beginning: its first box looks for new items (when it has one), then the new ones and every unfinished one go through the steps, and the steps at the end follow. The same as the evening timer.",
  runSelected: (n: number, noun: string) => `Run the ${n} selected ${noun}`,

  scheduleOff: "⏰ Off",
  scheduleOn: (days: string, time: string, next: string | null) =>
    `⏰ ${days} at ${time}${next ? ` · next: ${next}` : ""}`,
  scheduleNone: "⏰ Not here",
  scheduleHelp: "Start on its own at a set time, even with the window closed. Click to change.",
  scheduleWhy: {
    platform: "Scheduling isn't available here: it uses systemd's timers, on Linux.",
    systemd: "Scheduling isn't available here: systemd's user manager doesn't answer (systemctl --user).",
    node: "Scheduling isn't available here: no node program on Workflow's PATH to run it with.",
    cli: "Scheduling isn't available in this build of Workflow: it runs Workflow's command line from its checkout.",
  } as Record<string, string>,
  scheduleTitle: "Start on a schedule",
  scheduleAbout:
    "Start runs by itself at this time, even with the window closed (a systemd timer). If the computer is off then, it runs at the next start-up. A notification says how it went.",
  timeField: "Time",
  daysField: "Days",
  everyDay: "Every day",
  dayNames: {
    Mon: "Mon",
    Tue: "Tue",
    Wed: "Wed",
    Thu: "Thu",
    Fri: "Fri",
    Sat: "Sat",
    Sun: "Sun",
  } as Record<string, string>,
  turnOn: "Turn on",
  turnOff: "Turn off",
  save: "Save",
  noDays: "Pick at least one day.",
  noTime: "Set a time, like 23:30.",
  scheduleTrustFirst: "Trust this project's workflow.json first: its commands will run with nobody watching.",
  lastScheduled: (when: string) => `Last run from the timer, ${when}:`,
  /** A time near now: "today 23:30", "tomorrow 07:05", "Wed 23:30", "3 Dec 23:30". */
  when: (t: number) => {
    const d = new Date(t);
    const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const days = Math.round((day(d) - day(new Date())) / 86_400_000);
    if (days === 0) return `today ${time}`;
    if (days === 1) return `tomorrow ${time}`;
    if (days === -1) return `yesterday ${time}`;
    if (Math.abs(days) < 7) return `${d.toLocaleDateString([], { weekday: "short" })} ${time}`;
    return `${d.toLocaleDateString([], { day: "numeric", month: "short" })} ${time}`;
  },
  stopHelp: "Stops this run's commands running now. Start picks up where it stopped.",
  stopEndHelp: "Stops this run of the steps at the end. Run on a box starts them again.",
  clearSelection: "Clear",
  stop: "Stop",
  busy: "A run is already going in this project.",

  atATimeField: "At a time",
  nAtATime: (n: number) => `${n} at a time`,
  noLimit: "no limit",
  settingsOf: (box: string) => `${box}: settings`,
  settingsHelp: (summary: string) => `${summary}. Click to change.`,
  settingOn: (label: string) => `${label}: on`,
  settingOff: (label: string) => `${label}: off`,
  waitingTurn: (n: number, noun: string) => `${n} ${noun} of this run waiting their turn`,
  atATimeHelp: "How many may be at this step at once. Empty: no limit. The others wait their turn.",
  find: "Find",
  thenLabel: "once at the end",
  thenAbout: (items: string) =>
    `These run once per run, after the ${items}, not once for each: they act on all of them together (saving, building, publishing).\n\nThey form a chain, like the steps above: each runs if its Auto is on and the one before it ran. So one switched off stops the ones after it (they say so), and a failure does too. Run on a box starts the chain from that box.\n\nOn Auto, they follow a run only when at least one of the ${items} went through the last step, so redoing an earlier step alone doesn't rebuild or publish anything.`,
  aboutOf: "About",
  auto: "Auto",
  autoHelp:
    "On, it runs at the end of every run in which items went through the last step; off, only when you press Run.",
  run: "Run",
  runHelp: "Runs this step now, and the Auto ones after it.",
  runAfterBatchHelp:
    "The run going now does this step, and the Auto ones after it, once its items are through: even if this one isn't on Auto, and even if no item finished.",
  wontRun: (step: string) => `Won't run: ${step} is off`,
  runsAfterBatch: "Runs after this batch",
  nextInRun: "Next in this run",
  nextInRunHelp: "The run going now does this step, once the ones before it in its chain are done.",
  againAfter: "Again after this, for the other run",
  againAfterHelp:
    "Two runs are going: this step runs now for one of them, and again for the other once it is over, so that run's work goes in too.",
  runNextHelp: "The run going now does this step too, after the one it is at, and the Auto ones after it.",
  alreadyAsked: "The run going now does this step once its items are through. Cancel to take it back.",
  cancelHelp: "Take it back: the run going now leaves this step to its Auto switch.",
  otherRun:
    "A run from a terminal or the timer is going: it can't take requests from this window. Run this once it is over.",
  tooLate: "Too late for this run: it is at this step or past it. Run it once the run is over.",
  cancelTooLate: "Too late to take it back: the run has already started this step.",
  settings: "Settings",
  scriptHelp: "Open the script",
  cantOpen: (file: string) => `${file} can't be opened from here: only the Workflow app opens files.`,
  found: (n: number) => (n ? `${n} new` : "nothing new"),
  foundHelp: "What it found the last time it ran: show these in the list",
  foundFilter: (label: string, n: number) => `${label}: ${n} new`,
  stepLog: (label: string) => `${label} log`,

  status: {
    done: "done",
    stale: "out of date",
    running: "running",
    waiting: "waiting",
    failed: "failed",
    todo: "to do",
    aside: "set aside",
  } as Record<string, string>,
  statusHelp: {
    done: "Its file is there.",
    stale: "Done before an earlier step was redone: run it again to bring it up to date.",
    running: "Running now.",
    waiting: "Not ready yet (the command said: try later).",
    failed: "The last attempt failed.",
    todo: "Not done yet.",
    aside: "Set aside: not counted on the boxes, and Start leaves it alone.",
  } as Record<string, string>,

  filters: {
    all: "All",
    unfinished: "Unfinished",
    failed: "Failed",
    waiting: "Waiting",
    running: "Running",
    stale: "Out of date",
    aside: "Set aside",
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
  stepOf: (n: number, m: number) => `step ${n} of ${m}`,
  waitingFor: (step: string) => `Waiting for ${step} to finish before its own end steps`,
  waitingForOther: "Waiting for the other run's end steps to finish before its own",
  nextBuild: (noun: string, step: string) => `These ${noun} go in the next ${step.toLowerCase()}`,
  nextBuildHelp: (step: string) =>
    `${step} is already under way in a run of its own. This run's steps at the end wait for it to finish, then run with what this run did.`,

  runFromHere: "Run from here",
  whatNow: "What now?",
  runAgainFrom: (step: string) => `Run again from ${step}`,
  runAgainFromHelp: (step: string, from: string) =>
    `${step} checks what ${from} made: a retry makes it again, from ${from}.`,
  setAside: "Set aside",
  setAsideHelp:
    "You won't pursue it: it stops counting on the boxes, and Start, Failed and Unfinished runs leave it alone. You can bring it back.",
  setAsideN: (n: number, noun: string) => `Set aside ${n} ${noun}`,
  reason: "Why? (optional)",
  cancel: "Cancel",
  bringBack: "Bring back",
  asideBy: (by: string, when: string) =>
    `Set aside ${by === "you" ? "by you" : `by its ${by} step`}, ${when}`,
  noReason: "No reason given.",
  runOnly: "Only this step",
  attempts: "Attempts",
  log: "Log",
  retryAfter: (t: number) =>
    `try again after ${new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`,
  live: "Live",
  following: "following live",
  wholeLog: "the whole log",
  logOf: (t: number) => `Log of ${new Date(t).toLocaleString()}`,
  noOutput: "(nothing printed yet)",
  outputs: "Output",
  notWritten: "not written yet",
  truncated: (kb: number) => `Only the first ${kb} KB are shown.`,
  close: "Close",
  back: "← Back",
  inspector: "Details",
  noAttempts: "Not run from Workflow yet.",
  /** Who started a run: the window, a terminal, or the schedule ("the evening timer" when it started then). */
  byOf: (by: string, started: number) => {
    if (by === "window") return "from the window";
    if (by === "terminal") return "from a terminal";
    if (by !== "timer") return "";
    const hour = new Date(started).getHours();
    if (hour >= 17) return "from the evening timer";
    if (hour >= 5 && hour < 12) return "from the morning timer";
    return "from the timer";
  },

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
