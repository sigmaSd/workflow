// The window: a project's pipeline as a live flow of blocks, one under the other (counts per step, each box
// tinted by how it stands; in Edit, blocks added, changed, moved and deleted right there), its
// items with a dot per step, and the inspector on the right (an item's trail: each step's status, attempts,
// outputs, and its log inline under it; or a step's own log), plus the actions (start, run, retry, set aside,
// stop) and the settings shown on the boxes. Data comes from the server's API (src/routes.ts); live updates
// arrive as Server-Sent Events, and every part is redrawn from the latest snapshot. The top bar is the
// window's title bar: only the app's name lives there.

import { icon } from "./icons.ts";
import { animateChanges, landFlyers } from "./motion.ts";
import { S } from "./strings.ts";

type StepStatus = "done" | "stale" | "running" | "waiting" | "failed" | "todo";
/** An item as a whole may also be set aside (src/aside.ts). */
type Status = StepStatus | "aside";
type Aside = { reason: string; t: number; by: string };
type StepState = {
  status: StepStatus;
  at: number | null;
  ms: number | null;
  error: string | null;
  runId: string | null;
  note: string | null;
  retryAfter: number | null;
};
type Item = {
  id: string;
  title: string;
  status: Status;
  at: string | null;
  steps: Record<string, StepState>;
  note: string | null;
  touched: number;
  aside: Aside | null;
};
type Setting =
  | {
      id: string;
      label: string;
      step: string | null;
      kind: "choice";
      choices: { label: string }[];
      default: string;
    }
  | {
      id: string;
      label: string;
      step: string | null;
      kind: "number";
      min: number;
      max: number;
      default: number;
    }
  | { id: string; label: string; step: string | null; kind: "toggle"; default: boolean }
  | { id: string; label: string; step: string | null; kind: "text"; default: string };
type Snapshot = {
  project: {
    dir: string;
    name: string;
    noun: [string, string];
    /** Which version of workflow.json this is: a change from the window applies to it (POST /api/edit). */
    version: string;
    /** The blocks run once before the items; those with newItems (the sources) find the items. */
    before: {
      id: string;
      label: string;
      hint: string;
      about: string;
      run: string;
      newItems: boolean;
      script: boolean;
    }[];
    steps: {
      id: string;
      label: string;
      hint: string;
      about: string;
      run: string;
      done: string | null;
      outputs: string[];
      retryFrom: string | null;
      atATime: number | null;
      pauseBetween: number;
      /** It has a script the box can open (its script button). */
      script: boolean;
    }[];
    after: {
      id: string;
      label: string;
      hint: string;
      about: string;
      run: string;
      on: boolean;
      script: boolean;
    }[];
    settings: Setting[];
    trusted: boolean;
    hash: string;
    commands: { key: string; label: string; run: string }[] | null;
    /** What changed since the user last trusted the project (null: never trusted, all commands are listed). */
    changes: { label: string; before: string | null; after: string | null }[] | null;
  };
  /** The runs going that are this app's own (an end step can be added to them, and taken back). */
  here: string[];
  /** Start on its own at a time (src/schedule.ts: a systemd user timer), and how its last such run went. */
  schedule: {
    available: boolean;
    why: "platform" | "systemd" | "node" | "cli" | null;
    on: boolean;
    time: string;
    days: string[];
    next: number | null;
    last: {
      runId: string;
      started: number;
      ended: number | null;
      title: string;
      body: string[];
      ok: boolean;
    } | null;
  };
  settings: {
    values: Record<string, string | number | boolean>;
    atATime: Record<string, number | null>;
    after: Record<string, boolean>;
  };
  state: {
    items: Item[];
    counts: Record<string, Record<StepStatus, number>>;
    after: Record<string, StepState>;
    /** The blocks run once before the items: each one's last attempt. */
    before: Record<string, StepState>;
    /** The ids the sources found the last time each ran (minus those set aside): their "N new". */
    found: string[];
    /** The runs going: none, one, or an items run and an end run (src/state.ts currentRuns). */
    runs: {
      runId: string;
      /** "end": the end steps alone (Run on an end box); "items": any other. */
      kind: "items" | "end";
      by: string;
      started: number;
      total: number;
      finished: number;
      queued: Record<string, number>;
      /** End steps asked for during this run (Run) and not taken back: done at its end. */
      alsoAfter: string[];
      /** The end steps it does or will do, in order: still to come ("next"), running, or how they ended. */
      chain: { step: string; status: "next" | "running" | "done" | "failed" | "waiting" }[];
      /** It reached its end steps. */
      atEnd: boolean;
      /** At its end steps, waiting for the other run's (at `step`, null between two) to finish. */
      waitingFor: { runId: string; step: string | null } | null;
      running: {
        item: string | null;
        step: string;
        line: string;
        progress: { done: number; total: number; label?: string } | null;
        note: string | null;
      }[];
    }[];
  };
};
type Trail = {
  id: string;
  title: string;
  status: Status;
  aside: Aside | null;
  steps: {
    id: string;
    state: StepState | null;
    attempts: {
      runId: string;
      /** Who started that run: "window", "terminal" or "timer". */
      by: string;
      event: string;
      t: number;
      ms: number | null;
      error: string | null;
      note: string | null;
    }[];
    outputs: {
      index: number;
      extra: boolean;
      label: string;
      file: string;
      size: number | null;
      mtime: number | null;
    }[];
  }[];
};
type TextReply = { text: string | null; size: number | null; truncated: boolean };
type Run = Snapshot["state"]["runs"][number];

const ORDER: StepStatus[] = ["failed", "waiting", "running", "stale", "todo", "done"];
/** The order of the coloured bar across a step's box: from finished to not started. */
const BAR: StepStatus[] = ["done", "stale", "running", "waiting", "failed", "todo"];

let snap: Snapshot | null = null;
let source: EventSource | null = null;
/** status: a status, "all", "unfinished", "aside", or "new" (what the source found last); step: a box's count. */
let filter: { status: string; step: string | null } = { status: "all", step: null };
let search = "";
const selected = new Set<string>();
let openItem: string | null = null;
/** What the open trail was drawn from: it is fetched again only when this changes. */
let openItemTouched = "";
/** Which output viewers are open in the item panel, so a live redraw keeps them open. */
const openViews = new Map<string, TextReply>();
/**
 * Where the "Set aside" reason field is open: under a ticked selection, or in an item's trail. One field,
 * built once and moved, so a live redraw keeps what was typed and the focus.
 */
let asking: "selection" | { item: string } | null = null;
const reasonField = h("input", {
  type: "text",
  class: "reason",
  maxlength: 500,
  placeholder: S.reason,
}) as HTMLInputElement;

// ---------------------------------------------------------------------------------------------- helpers

type Attrs = Record<string, string | number | boolean | null | undefined | ((e: Event) => void)>;
type Child = Node | string | null | undefined | false;

/** Builds an element; text always goes in as text (never HTML), so file contents can't inject anything. */
function h(tag: string, attrs: Attrs = {}, ...children: (Child | Child[])[]): HTMLElement {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (typeof v === "function") el.addEventListener(k.replace(/^on/, ""), v);
    else if (v === true) el.setAttribute(k, "");
    else el.setAttribute(k, String(v));
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}

/** Replaces an element's children; lists are flattened and empty slots (null, false) dropped. */
function put(el: Element, ...children: (Child | Child[])[]): void {
  el.replaceChildren(
    ...children.flat().filter((c): c is Node | string => c !== null && c !== undefined && c !== false),
  );
}

/**
 * The runs going (at most one of each kind, src/runner.ts): the one taking items (Start, a list), which the
 * item buttons wait for, and the one doing the end steps alone (Run on an end box), which they don't.
 */
const itemsRun = (): Run | null => snap?.state.runs.find((r) => r.kind === "items") ?? null;
const endRun = (): Run | null => snap?.state.runs.find((r) => r.kind === "end") ?? null;
/** A run of this app (not of a terminal or the timer): it can be asked to do an end step, and to take it back. */
const isHere = (r: Run) => !!snap?.here.includes(r.runId);

async function api<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(
    path,
    body === undefined
      ? {}
      : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
  );
  const data = (await res.json()) as T & { error?: string; problems?: string[] };
  if (!res.ok && res.status !== 409) throw Object.assign(new Error(data.error ?? res.statusText), { data });
  return data;
}

const $ = (id: string) => document.getElementById(id)!;
const q = (dir: string) => `project=${encodeURIComponent(dir)}`;
const noun = (n: number) => (snap ? snap.project.noun[n === 1 ? 0 : 1] : "");
const pill = (status: Status, extra = "") =>
  h("span", { class: `pill s-${status} ${extra}`, title: S.statusHelp[status] }, S.status[status]);

/** A message at the bottom for a few seconds; with `action`, a button in it (Undo). */
function toast(message: string, action?: { label: string; fn: () => void }): void {
  for (const old of document.querySelectorAll(".toast")) old.remove();
  const t = h(
    "div",
    { class: "toast", role: "status" },
    h("span", {}, message),
    action
      ? h("button", { onclick: () => (t.remove(), action.fn()) }, icon("undo", "sm"), action.label)
      : null,
  );
  document.body.append(t);
  setTimeout(() => t.remove(), action ? 8000 : 5000);
}

function fail(err: unknown): void {
  const e = err as Error & { data?: { problems?: string[] } };
  toast([e.message, ...(e.data?.problems ?? [])].join("\n"));
}

// ---------------------------------------------------------------------------------------------- start

export async function startWorkflow(): Promise<void> {
  // two panes, each scrolling on its own: the flow on top (left to right, the whole width), and below it
  // (or beside it: docking) the runs going and the list, or what was clicked in the list's place
  put(
    $("app"),
    h(
      "div",
      { id: "content", class: "content", tabindex: -1 },
      h("section", { id: "trust", class: "card trust", hidden: true }),
      h("div", { id: "head" }),
      h(
        "div",
        { id: "panes", class: "panes" },
        h("div", { id: "flowpane", class: "flowpane" }, h("section", { id: "diagram", class: "diagram" })),
        h("div", {
          id: "divider",
          class: "divider",
          role: "separator",
          "aria-label": S.dividerHelp,
          title: S.dividerHelp,
        }),
        h(
          "div",
          { id: "lowerpane", class: "lowerpane" },
          h("section", { id: "runbar", class: "runbar", hidden: true }),
          h("aside", {
            id: "detail",
            class: "inspector",
            hidden: true,
            tabindex: -1,
            "aria-label": S.inspector,
          }),
          h("section", { id: "items", class: "items" }),
        ),
      ),
    ),
  );
  await loadLayout();
  setupPanes();
  reasonField.addEventListener("keydown", (e) => {
    if (e.key === "Enter") void confirmAside();
    if (e.key === "Escape") {
      e.preventDefault(); // this Escape is the field's: it doesn't also close the inspector
      cancelAside();
    }
  });
  document.addEventListener("click", (e) => {
    if (!(e.target as Element).closest(".menu, [data-menu]")) closeMenus();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || e.defaultPrevented) return;
    if (document.querySelector(".menu")) return closeMenus(); // a menu or an ⓘ first
    const t = e.target as Element;
    // the search field's own Escape (it clears it) stays its own
    if ($("detail").hidden || (t.closest("input, select, textarea") && !$("detail").contains(t))) return;
    closePanel();
  });
  const { last } = await api<{ last: string | null }>("/api/projects");
  if (last) await open(last);
  else renderEmpty();
}

async function open(dir: string): Promise<void> {
  applySizes(dir);
  source?.close();
  closeLive(false);
  snap = null;
  openItem = null;
  editing = null;
  draft = null;
  returnKey = null;
  asking = null;
  selected.clear();
  openViews.clear();
  filter = { status: "all", step: null };
  try {
    const r = await api<{ dir: string; error?: string }>("/api/projects/open", { dir });
    dir = r.dir;
  } catch (err) {
    renderEmpty(err);
    return;
  }
  source = new EventSource(`/api/events?${q(dir)}`);
  source.addEventListener("state", (e) => {
    const next = JSON.parse((e as MessageEvent<string>).data) as Snapshot | { error: string };
    if ("error" in next) return renderEmpty(new Error(next.error));
    const prev = snap;
    snap = next;
    settlePending(next);
    render();
    animateChanges(prev, next); // the boxes are drawn: now what moved between them can travel
  });
}

function renderEmpty(err?: unknown): void {
  snap = null;
  const e = err as (Error & { data?: { problems?: string[]; missing?: boolean; dir?: string } }) | undefined;
  $("trust").hidden = true;
  $("runbar").hidden = true;
  $("detail").hidden = true;
  put($("head"), projectHead());
  // a folder with no workflow.json yet: one can be made there, and its blocks added in the window
  const missing = e?.data?.missing && e.data.dir ? e.data.dir : null;
  if (missing)
    return put(
      $("diagram"),
      h(
        "div",
        { class: "card empty" },
        h("p", {}, S.noWorkflowHere),
        h("p", {}, h("code", {}, missing)),
        h(
          "div",
          { class: "empty-actions" },
          h(
            "button",
            { class: "primary", title: S.createHelp, onclick: () => void create(missing) },
            icon("plus", "sm"),
            S.createHere,
          ),
          h("button", { onclick: pick }, S.openProject),
        ),
      ),
    );
  put(
    $("diagram"),
    h(
      "div",
      { class: "card empty" },
      e ? h("p", {}, e.data?.problems ? S.configProblems : e.message) : h("p", {}, S.noProject),
      e?.data?.problems
        ? h(
            "ul",
            {},
            e.data.problems.map((p) => h("li", {}, h("code", {}, p))),
          )
        : null,
      h("button", { class: "primary", onclick: pick }, S.openProject),
    ),
  );
  put($("items"));
}

/** A workflow.json made in a folder that had none: it opens in Edit, to add its first blocks. */
async function create(dir: string): Promise<void> {
  try {
    const r = await api<{ dir: string }>("/api/projects/create", { dir });
    setEditMode(true, false);
    await open(r.dir);
  } catch (err) {
    renderEmpty(err);
  }
}

async function pick(): Promise<void> {
  try {
    const r = await api<{ dir?: string; cancelled?: boolean }>("/api/projects/pick", {});
    if (r.dir) await open(r.dir);
  } catch (err) {
    renderEmpty(err);
  }
}

function render(): void {
  renderTrust();
  renderDiagram(false);
  renderRunbar();
  renderItems();
  void renderDetail();
}

// ---------------------------------------------------------------------------------------------- project head

/**
 * Closes the menus and popovers, but `keep` (an ⓘ opened inside a box's settings leaves them open). A popover
 * that had the focus (a box's settings) gives it back to what opened it, found by its data-key: the boxes may
 * have been drawn again meanwhile. The field being edited is left first, so what was typed is saved (its
 * change event), as when clicking elsewhere.
 */
function closeMenus(keep: Element | null = null): void {
  const active = document.activeElement as HTMLElement | null;
  const from = active?.closest<HTMLElement>(".menu[data-return]");
  if (from && from !== keep) active!.blur();
  for (const m of document.querySelectorAll(".menu")) if (m !== keep) m.remove();
  if (from && from !== keep)
    document.querySelector<HTMLElement>(`[data-key="${CSS.escape(from.dataset.return!)}"]`)?.focus();
}

function menu(anchor: HTMLElement, entries: ([string, () => void] | null)[]): void {
  closeMenus();
  const r = anchor.getBoundingClientRect();
  const m = h(
    "div",
    { class: "menu", role: "menu", style: `top:${r.bottom + 4}px;left:${Math.max(8, r.left)}px` },
    entries.map((e) =>
      e ? h("button", { role: "menuitem", onclick: () => (closeMenus(), e[1]()) }, e[0]) : h("hr", {}),
    ),
  );
  document.body.append(m);
  placeInside(m, r);
}

/**
 * Keeps a popup inside the window: under its button, moved left as far as needed (a button near the right
 * edge opens its menu leftwards), and above the button when there is no room below.
 */
function placeInside(el: HTMLElement, anchor: DOMRect): void {
  const w = el.offsetWidth;
  const hgt = el.offsetHeight;
  const left = Math.max(8, Math.min(anchor.left, window.innerWidth - w - 8));
  const below = anchor.bottom + 4;
  const top = below + hgt > window.innerHeight - 8 && anchor.top - hgt - 4 > 8 ? anchor.top - hgt - 4 : below;
  el.style.left = `${left}px`;
  el.style.top = `${top}px`;
}

/**
 * The diagram's heading: the project's name, which opens the project menu (recent ones, another folder, its
 * workflow.json), and ▶ Start beside it. Not in the top bar: that is the window's title bar, kept to the
 * app's name (the user's choice), so the window's own buttons and dragging have it to themselves.
 */
function projectHead(): HTMLElement {
  const p = snap?.project;
  const canRun = !!p?.trusted && !itemsRun();
  return h(
    "div",
    { class: "diagram-head" },
    h(
      "h1",
      {},
      h(
        "button",
        {
          class: "project",
          "data-menu": true,
          title: S.switchProject,
          onclick: async (e: Event) => {
            const anchor = e.currentTarget as HTMLElement;
            const { projects } = await api<{ projects: { dir: string; name: string }[] }>("/api/projects");
            menu(anchor, [
              ...projects.map((x): [string, () => void] => [
                `${x.name}  —  ${x.dir}`,
                () => void open(x.dir),
              ]),
              null,
              [S.openProject, () => void pick()],
              [S.newWorkflow, () => void pick()],
              ...(p ? [[S.openConfig, () => void openFile()] as [string, () => void]] : []),
            ]);
          },
        },
        p ? p.name : S.openProject,
        icon("chevron", "sm caret"),
      ),
    ),
    p
      ? h(
          "button",
          {
            class: "primary",
            disabled: !canRun || pending !== null,
            title: S.startHelp,
            onclick: () => void runItems("start"),
          },
          icon("play", "sm"),
          pending?.kind === "start" ? S.starting : S.start,
        )
      : null,
    p ? scheduleControl() : null,
    // the settings that belong to no block: for every run
    p && p.settings.some((s) => !s.step)
      ? h("div", { class: "head-settings" }, p.settings.filter((s) => !s.step).map(settingControl))
      : null,
    p ? h("span", { class: "grow" }) : null,
    p ? modeToggle() : null,
  );
}

/** Edit or Locked, at the right of the heading: whether the blocks can be changed (setEditMode). */
function modeToggle(): HTMLElement {
  return h(
    "div",
    { class: "seg mode", role: "group", "aria-label": S.edit },
    h(
      "button",
      {
        class: editMode ? "on" : "",
        "aria-pressed": String(editMode),
        title: S.editHelp,
        onclick: () => setEditMode(true),
      },
      icon("pencil", "sm"),
      S.edit,
    ),
    h(
      "button",
      {
        class: editMode ? "" : "on",
        "aria-pressed": String(!editMode),
        title: S.lockedHelp,
        onclick: () => setEditMode(false),
      },
      icon("lock", "sm"),
      S.locked,
    ),
  );
}

/** Days of the week as the server writes them (systemd's names), Monday first. */
const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/** "Every day", or the days it runs on: "Mon, Wed, Fri". */
const daysText = (days: string[]) =>
  days.length === DAYS.length ? S.everyDay : days.map((d) => S.dayNames[d] ?? d).join(", ");

/**
 * The schedule beside Start: "⏰ Off", or when it runs and when next ("⏰ Every day at 23:30 · next: today
 * 23:30"). It opens a small popover to set the time and days, turn it on or off (the server writes the
 * systemd timer, src/schedule.ts). Where scheduling isn't available, it says so and does nothing.
 */
function scheduleControl(): HTMLElement {
  const sc = snap!.schedule;
  const label = !sc.available
    ? S.scheduleNone
    : sc.on
      ? S.scheduleOn(daysText(sc.days), sc.time, sc.next ? S.when(sc.next) : null)
      : S.scheduleOff;
  return h(
    "button",
    {
      class: `small schedule${sc.on ? " on" : ""}${sc.last && !sc.last.ok ? " bad" : ""}`,
      "data-menu": true,
      "data-key": "schedule",
      "aria-haspopup": "dialog",
      disabled: !sc.available,
      title: sc.available ? S.scheduleHelp : S.scheduleWhy[sc.why ?? "platform"],
      onclick: (e: Event) => openSchedule(e.currentTarget as HTMLElement),
    },
    icon("clock", "sm"),
    label,
  );
}

/** The schedule's popover: time, days, how the last scheduled run went, and Turn on / Save / Turn off. */
function openSchedule(anchor: HTMLElement): void {
  const was = document.querySelector(".menu.schedule-pop");
  closeMenus();
  if (was) return; // a second click on the button closes it
  const { schedule: sc, project: p } = snap!;
  const time = h("input", { type: "time", value: sc.time, required: true, "aria-label": S.timeField });
  const boxes = DAYS.map(
    (d) => h("input", { type: "checkbox", value: d, checked: sc.days.includes(d) }) as HTMLInputElement,
  );
  // its commands would run with nobody watching: only once the user has looked at them and trusted them
  const blocked = !sc.on && !p.trusted;
  const buttons: HTMLButtonElement[] = [];
  const save = async (on: boolean) => {
    const days = boxes.filter((b) => b.checked).map((b) => b.value);
    const t = (time as HTMLInputElement).value;
    if (on && !/^\d{2}:\d{2}$/.test(t)) return toast(S.noTime);
    if (on && !days.length) return toast(S.noDays);
    for (const b of buttons) b.disabled = true;
    try {
      const r = await api<{ error?: string }>("/api/schedule", { dir: p.dir, on, time: t, days });
      if (r.error) throw new Error(r.error);
      closeMenus();
    } catch (err) {
      fail(err);
      for (const b of buttons) b.disabled = false;
    }
  };
  const button = (label: string, cls: string, on: boolean, disabled = false) => {
    const b = h("button", { class: cls, disabled, onclick: () => void save(on) }, label) as HTMLButtonElement;
    buttons.push(b);
    return b;
  };
  const last = sc.last;
  const pop = h(
    "div",
    {
      class: "menu settings-pop schedule-pop",
      role: "dialog",
      "aria-label": S.scheduleTitle,
      "data-return": "schedule",
      style: "top:0;left:0",
    },
    h("b", {}, S.scheduleTitle),
    h("p", { class: "muted" }, S.scheduleAbout),
    h("label", { class: "setting" }, h("span", {}, S.timeField), time),
    h(
      "fieldset",
      { class: "days" },
      h("legend", {}, S.daysField),
      DAYS.map((d, i) => h("label", { class: "day" }, boxes[i], S.dayNames[d] ?? d)),
    ),
    last
      ? h(
          "div",
          { class: `sched-last ${last.ok ? "ok" : "bad"}` },
          h("div", { class: "muted" }, S.lastScheduled(S.when(last.started))),
          h("div", {}, last.title),
          last.body.map((line) => h("div", { class: "muted", dir: "auto" }, line)),
        )
      : null,
    blocked ? h("p", { class: "warn" }, S.scheduleTrustFirst) : null,
    h(
      "div",
      { class: "pop-actions" },
      sc.on
        ? [button(S.save, "primary small", true), button(S.turnOff, "small", false)]
        : button(S.turnOn, "primary small", true, blocked),
      h("button", { class: "small", onclick: () => closeMenus() }, S.cancel),
    ),
  );
  document.body.append(pop);
  placeInside(pop, anchor.getBoundingClientRect());
  time.focus();
}

/** workflow.json (no step), or a step's script, in the user's default app for it (src/shell.ts openPath). */
async function openFile(step?: string): Promise<void> {
  if (!snap) return;
  try {
    const r = await api<{ opened: boolean; file: string }>("/api/open", { dir: snap.project.dir, step });
    if (!r.opened) toast(S.cantOpen(r.file));
  } catch (err) {
    fail(err);
  }
}

async function runItems(
  items: string[] | "start" | "failed" | "unfinished",
  from?: string,
  only?: string,
): Promise<void> {
  if (!snap) return;
  if (items === "start") {
    pending = { kind: "start", since: Date.now() };
    render(); // "Starting…" now, not when the run's first snapshot arrives
  }
  try {
    const r = await api<{ runId?: string; busy?: unknown }>("/api/run", {
      dir: snap.project.dir,
      items,
      from,
      only,
    });
    if (r.busy) {
      pending = null;
      toast(S.busy);
      render();
    }
  } catch (err) {
    pending = null;
    render();
    fail(err);
  }
}

/** Stop in a run's part of the run bar: that run only (the other one, if any, goes on). */
async function stop(runId: string): Promise<void> {
  if (!snap) return;
  pending = { kind: "stop", since: Date.now(), runId };
  render(); // "Stopping…" now: the commands take a moment to end
  await api("/api/stop", { dir: snap.project.dir, runId }).catch((err) => {
    pending = null;
    render();
    fail(err);
  });
}

// ---------------------------------------------------------------------------------------------- set aside

/** Asks for the optional reason in the inline field, where `at` says (the ticked items, or one item). */
function askAside(at: "selection" | { item: string }): void {
  asking = at;
  reasonField.value = "";
  renderItems();
  openItemTouched = "";
  void renderDetail().then(() => reasonField.focus());
  reasonField.focus();
}

function cancelAside(): void {
  asking = null;
  renderItems();
  openItemTouched = "";
  void renderDetail();
}

async function confirmAside(): Promise<void> {
  if (!snap || !asking) return;
  const ids = asking === "selection" ? [...selected] : [asking.item];
  const reason = reasonField.value.trim();
  try {
    await api("/api/aside", { dir: snap.project.dir, ids, reason });
    if (asking === "selection") selected.clear();
  } catch (err) {
    fail(err);
  }
  cancelAside();
}

async function bringBack(id: string): Promise<void> {
  if (!snap) return;
  await api("/api/aside/undo", { dir: snap.project.dir, ids: [id] }).catch(fail);
  openItemTouched = "";
}

/** The reason field with its buttons: "Set aside N" (or "Set aside") and Cancel. */
function asideForm(label: string): HTMLElement {
  return h(
    "span",
    { class: "aside-form" },
    reasonField,
    h("button", { class: "small", onclick: () => void confirmAside() }, label),
    h("button", { class: "link", onclick: cancelAside }, S.cancel),
  );
}

// ---------------------------------------------------------------------------------------------- trust

function renderTrust(): void {
  const el = $("trust");
  const p = snap!.project;
  el.hidden = p.trusted;
  if (p.trusted) return;
  put(
    el,
    h("h2", {}, p.changes ? S.trustChangedTitle : S.trustTitle),
    h("p", {}, p.changes ? S.trustChanged : S.trustText),
    p.changes
      ? h(
          "table",
          { class: "commands" },
          p.changes.map((c) =>
            h(
              "tr",
              {},
              h("th", {}, c.label),
              h(
                "td",
                {},
                c.before !== null
                  ? h("div", { class: "was" }, h("code", {}, c.before))
                  : h("div", { class: "muted" }, S.added),
                c.after !== null
                  ? h("div", {}, h("code", {}, c.after))
                  : h("div", { class: "muted" }, S.removed),
              ),
            ),
          ),
        )
      : h(
          "table",
          { class: "commands" },
          (p.commands ?? []).map((c) => h("tr", {}, h("th", {}, c.label), h("td", {}, h("code", {}, c.run)))),
        ),
    h(
      "button",
      {
        class: "primary",
        onclick: async () => {
          await api("/api/projects/trust", { dir: p.dir, hash: p.hash }).catch(fail);
        },
      },
      S.trust,
    ),
  );
}

// ---------------------------------------------------------------------------------------------- diagram

/**
 * A small ⓘ that shows a longer explanation in a popover: the boxes stay short, the details are a click away.
 * A box's hint, cut to one line on the box, heads it in full.
 */
function about(text: string | undefined, title: string, hint = ""): HTMLElement | null {
  if (!text) return null;
  return h(
    "button",
    {
      class: "about",
      "data-menu": true,
      "aria-label": `${S.aboutOf} ${title}`,
      title: S.aboutOf + " " + title,
      onclick: (e: Event) => {
        e.preventDefault(); // inside a <label>: don't toggle its field
        e.stopPropagation();
        const anchor = e.currentTarget as HTMLElement;
        const open = document.querySelector(".menu.about-pop");
        closeMenus(anchor.closest(".menu")); // inside a box's settings: they stay open under it
        if (open?.getAttribute("data-for") === title) return; // a second click closes it
        const r = anchor.getBoundingClientRect();
        const pop = h(
          "div",
          { class: "menu about-pop", "data-for": title, role: "dialog", style: "top:0;left:0" },
          h("b", {}, title),
          hint ? h("div", { class: "muted" }, hint) : null,
          text.split(/\n{2,}/).map((para) => h("p", {}, para)),
        );
        document.body.append(pop);
        placeInside(pop, r);
      },
    },
    icon("info", "sm"),
  );
}

/** "At a time" in a step's settings: how many items may be at that step at once (empty: no limit). */
function limitControl(step: string): HTMLElement {
  const p = snap!.project;
  const value = snap!.settings.atATime[step];
  return h(
    "label",
    { class: "setting", title: S.atATimeHelp },
    h("span", {}, S.atATimeField),
    h("input", {
      type: "number",
      min: 1,
      max: 64,
      placeholder: "∞",
      value: value === null ? "" : String(value),
      onchange: (e: Event) => {
        const v = (e.target as HTMLInputElement).value.trim();
        void api("/api/settings", { dir: p.dir, key: `atATime.${step}`, value: v ? Number(v) : 0 }).catch(
          fail,
        );
      },
    }),
  );
}

function settingControl(s: Setting): HTMLElement {
  const p = snap!.project;
  const value = snap!.settings.values[s.id];
  const save = (v: unknown) => api("/api/settings", { dir: p.dir, key: s.id, value: v }).catch(fail);
  let input: HTMLElement;
  if (s.kind === "choice")
    input = h(
      "select",
      { onchange: (e: Event) => save((e.target as HTMLSelectElement).value) },
      s.choices.map((c) => h("option", { value: c.label, selected: c.label === value }, c.label)),
    );
  else if (s.kind === "toggle")
    input = h("input", {
      type: "checkbox",
      checked: value === true,
      onchange: (e: Event) => save((e.target as HTMLInputElement).checked),
    });
  else if (s.kind === "number")
    input = h("input", {
      type: "number",
      min: s.min,
      max: s.max,
      value: String(value),
      onchange: (e: Event) => save(Number((e.target as HTMLInputElement).value)),
    });
  else
    input = h("input", {
      type: "text",
      value: String(value ?? ""),
      onchange: (e: Event) => save((e.target as HTMLInputElement).value),
    });
  const text = (s as Setting & { about?: string }).about;
  return h("label", { class: "setting" }, h("span", {}, s.label, about(text, s.label)), input);
}

/** A box's settings, their fields right on the box (the user prefers that to a summary behind a click). */
function settingsLine(
  _key: string,
  _title: string,
  list: Setting[],
  limit: string | null,
): HTMLElement | null {
  if (!list.length && !limit) return null;
  return h("div", { class: "box-settings" }, list.map(settingControl), limit ? limitControl(limit) : null);
}

function chips(step: string): HTMLElement {
  const counts = snap!.state.counts[step];
  return h(
    "div",
    { class: "counts" },
    ORDER.filter((st) => counts[st] > 0).map((st) =>
      h(
        "button",
        {
          class: `chip s-${st} ${filter.status === st && filter.step === step ? "on" : ""}`,
          "data-count": `${step}:${st}`,
          title: S.statusHelp[st],
          onclick: () =>
            setFilter(
              filter.status === st && filter.step === step
                ? { status: "all", step: null }
                : { status: st, step },
            ),
        },
        h("b", {}, String(counts[st])),
        " ",
        S.status[st],
      ),
    ),
  );
}

/** What runs at a step now, for its box: busy or not, and the progress when a single one reports it. */
function busyAt(step: string): { busy: boolean; progress: number | null } {
  const at = snap!.state.runs.flatMap((r) => r.running).filter((r) => r.step === step);
  const one = at.length === 1 ? at[0].progress : null;
  return { busy: at.length > 0, progress: one ? one.done / one.total : null };
}

/**
 * A box's attributes: busy (a glow that keeps its phase across redraws: a fresh element would restart the
 * animation), else tinted in the colour of how it stands (`tint`: its last result, or every item done).
 */
function boxAttrs(cls: string, data: Record<string, string>, step: string, tint: StepStatus | null): Attrs {
  const { busy } = busyAt(step);
  const tinted = !busy && tint && ["done", "failed", "waiting"].includes(tint) ? ` tint s-${tint}` : "";
  return {
    class: `${cls}${busy ? " busy" : ""}${tinted}`,
    style: busy ? `--phase:-${(Date.now() % 2400) / 1000}s` : null,
    ...Object.fromEntries(Object.entries(data).map(([k, v]) => [`data-${k}`, v])),
  };
}

/** A thin strip along a busy box's bottom when its command reports how far it is. */
function strip(step: string): HTMLElement | null {
  const { progress } = busyAt(step);
  return progress === null
    ? null
    : h("div", { class: "strip" }, h("div", { style: `width:${Math.round(progress * 100)}%` }));
}

/** A bar across the top of a step's box, split in proportion to where its items stand. */
function mixBar(step: string): HTMLElement | null {
  const counts = snap!.state.counts[step];
  const total = BAR.reduce((n, st) => n + counts[st], 0);
  if (!total) return null;
  return h(
    "div",
    { class: "mix", "aria-hidden": "true" },
    BAR.filter((st) => counts[st] > 0).map((st) =>
      h("i", { class: `s-${st}`, style: `flex-grow:${counts[st]}` }),
    ),
  );
}

/**
 * A box that runs once (the source, an end step): its last error on one line ("failed: stopped"), the whole
 * text as its tooltip and in its log view.
 */
function boxError(st: StepState): HTMLElement | null {
  if ((st.status !== "failed" && st.status !== "waiting") || !st.error) return null;
  const line = st.error.trim().split("\n").at(-1) ?? "";
  return h(
    "div",
    { class: `box-error s-${st.status}`, title: st.error, dir: "auto" },
    `${S.status[st.status]}: ${line}`,
  );
}

/**
 * A small file icon beside a box's ⓘ, when its step runs a file of the project: opens it in the user's
 * editor. An icon rather than the word "Script", which took a line of its own on a narrow box.
 */
function scriptButton(step: string, has: boolean): HTMLElement | null {
  if (!has) return null;
  return h(
    "button",
    {
      class: "script",
      title: S.scriptHelp,
      "aria-label": S.scriptHelp,
      onclick: (e: Event) => {
        e.stopPropagation();
        void openFile(step);
      },
    },
    icon("code", "sm"),
  );
}

/**
 * A box's first line: its name (cut with an ellipsis when long, whole in the tooltip), its ⓘ (the hint in
 * full, then the explanation), the script button, and how it last ended for a box that runs once.
 */
function boxHead(
  label: string,
  info: { about: string; hint: string; script: boolean },
  step: string,
  status: StepStatus | null,
  kind: Child = null,
  tile: Child = null,
): HTMLElement {
  return h(
    "div",
    { class: "box-head" },
    tile,
    h("b", { class: "box-name", title: label }, label),
    kind,
    about(info.about, label, info.hint),
    scriptButton(step, info.script),
    status && status !== "todo" ? pill(status) : null,
  );
}

/** A box's hint on one line (cut with an ellipsis): the whole of it in its tooltip and the ⓘ. */
function boxHint(text: string): HTMLElement | null {
  return text ? h("div", { class: "hint line", title: text }, text) : null;
}

/** "Log" on a box that runs once: its last run's log, in the inspector (following it if it runs). */
function boxLog(step: string, st: StepState): HTMLElement | null {
  if (!st.runId) return null;
  const isOpen = live?.item === null && live.step === step && live.runId === st.runId;
  return h(
    "button",
    {
      class: `link${isOpen ? " on" : ""}`,
      "data-key": `log:${step}`,
      onclick: () => openLog(st.runId!, null, step, st.status === "running"),
    },
    st.status === "running" ? S.live : S.log,
  );
}

function setFilter(next: { status: string; step: string | null }): void {
  filter = next;
  renderDiagram();
  renderItems();
}

/** What the diagram was last drawn from (renderDiagram). */
let drawn = "";

/**
 * Draws the diagram. From a snapshot (`force` false), only when something it shows changed: during a run
 * snapshots come every second (each new output line), and a box drawn again under the pointer can swallow a
 * click (the button pressed is not the one released).
 */
/**
 * A click on Start or Stop shows at once ("Starting…", "Stopping…", the button disabled), without waiting for
 * the next snapshot to bring the run's new state; cleared when it does, or after a few seconds anyway.
 */
let pending: { kind: "start" | "stop"; since: number; runId?: string } | null = null;
const PENDING_MS = 10_000;

function settlePending(next: Snapshot): void {
  if (!pending) return;
  const started = pending.kind === "start" && next.state.runs.some((r) => r.kind === "items");
  const stopped = pending.kind === "stop" && !next.state.runs.some((r) => r.runId === pending!.runId);
  if (started || stopped || Date.now() - pending.since > PENDING_MS) pending = null;
}

function renderDiagram(force = true): void {
  const { project: p, state, settings } = snap!;
  const key = JSON.stringify([
    p,
    settings,
    state.counts,
    state.before,
    state.found,
    state.after,
    snap!.here,
    snap!.schedule,
    state.runs.map((r) => [
      r.kind,
      r.by,
      r.queued,
      r.alsoAfter,
      r.chain,
      r.running.map((x) => [x.item, x.step, x.progress]),
    ]),
    filter,
    live && [live.runId, live.item, live.step],
    pending?.kind,
    editMode,
    editing,
    draft && [draft.list, draft.at],
    Math.floor(Date.now() / 30_000), // "2 min ago"
  ]);
  if (!force && key === drawn) return;
  drawn = key;
  put($("head"), projectHead());
  chainView = computeChain();
  // what had the focus in the diagram gets it back (found by its data-key: a box's setting, while the save
  // brings a new snapshot)
  const el = $("diagram");
  const focused = el.contains(document.activeElement)
    ? ((document.activeElement as HTMLElement).dataset.key ?? null)
    : null;
  const can = editable();
  // the loop is there once it has steps, or to add the first one; a workflow of once blocks alone has none
  const loopShown = p.steps.length > 0 || can;
  put(
    el,
    editMode && state.runs.length
      ? h("div", { class: "edit-wait" }, icon("lock", "sm"), S.editWhileRun)
      : null,
    // left to right, wrapping into lines (the lines turning down between them: drawTurns); three groups, each
    // kept together on a line when it fits: the start and the blocks before, the loop, the blocks after
    h(
      "div",
      { class: `flow-h${can ? " editing" : ""}` },
      h("div", { class: "group" }, startPill(), seq("before")),
      loopShown ? h("div", { class: "group" }, loop()) : null,
      h("div", { class: "group" }, seq("after"), endPill()),
    ),
  );
  drawTurns();
  if (!flowSized) {
    flowSized = true;
    fitFlowFirst();
  }
  if (draft && !draft.el.contains(document.activeElement) && draft.focus) {
    draft.focus = false;
    draft.el.querySelector<HTMLInputElement>("input")?.focus();
  } else if (focused && !el.contains(document.activeElement))
    el.querySelector<HTMLElement>(`[data-key="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
}

// ---------------------------------------------------------------------------------------------- the panes

/**
 * The two panes (the user, 1 Dec 2026, from docs/mockups/panes.html): the flow on top, the list below it or
 * beside it on the right (docking, kept), and a divider between them to drag (each place keeps its own size;
 * a double-click: the flow at its own height below, the pane at 40% of the width beside). A window too
 * narrow for the two side by side keeps the list below.
 */
const NARROW = 1100;

/**
 * The layout kept by the app (src/layout.ts, GET/POST /api/layout), not the browser's storage: the window's
 * address changes at each launch, and that storage with it. The dock and Edit/Locked are the window's; the
 * two sizes are each workflow's.
 */
type Sizes = { flowHeight?: number; sideWidth?: number };
type Layout = { dock?: "bottom" | "right"; edit?: boolean; projects: Record<string, Sizes> };
let layout: Layout = { projects: {} };
/** The project whose sizes are shown (set by open(), before its snapshot comes). */
let layoutDir: string | null = null;

async function loadLayout(): Promise<void> {
  layout = await api<Layout>("/api/layout").catch(() => ({ projects: {} }));
  dock = layout.dock ?? "right";
  editMode = layout.edit ?? false;
}

/** Keeps a change: `dock`/`edit` for the window, `flowHeight`/`sideWidth` for the open project. */
function saveLayout(values: { dock?: "bottom" | "right"; edit?: boolean } | Sizes): void {
  const sizes = "flowHeight" in values || "sideWidth" in values;
  if (sizes && !layoutDir) return;
  if (sizes) Object.assign((layout.projects[layoutDir!] ??= {}), values);
  else Object.assign(layout, values);
  void api("/api/layout", sizes ? { dir: layoutDir, ...values } : values).catch(() => {
    /* not kept: this window still has it */
  });
}

/** A project opened: its own sizes, or the defaults (the flow then fits itself on its first drawing). */
function applySizes(dir: string): void {
  layoutDir = dir;
  const { flowHeight: fh, sideWidth: sw } = layout.projects[dir] ?? {};
  const root = document.documentElement.style;
  if (fh) root.setProperty("--flow-h", `${fh}px`);
  else root.removeProperty("--flow-h");
  if (sw) root.setProperty("--side-w", `${sw}px`);
  else root.removeProperty("--side-w");
  flowSized = false;
}

let dock: "bottom" | "right" = "right";
const placed = () => (window.innerWidth < NARROW ? "bottom" : dock);
/** The flow's height is set once per project opened, to its own height, unless one was chosen (fitFlowFirst). */
let flowSized = false;

function setupPanes(): void {
  applyDock();
  window.addEventListener("resize", applyDock);
  // the lines where the flow wraps are measured: drawn again whenever its width changes
  new ResizeObserver(() => drawTurns()).observe($("flowpane"));
  const divider = $("divider");
  divider.addEventListener("pointerdown", (e) => {
    divider.setPointerCapture(e.pointerId);
    divider.classList.add("drag");
    landFlyers();
    const [x0, y0] = [e.clientX, e.clientY];
    const fh = $("flowpane").offsetHeight;
    const sw = $("lowerpane").offsetWidth;
    // kept when the drag ends, not at each move
    let last: Sizes = {};
    const move = (ev: PointerEvent) => {
      last =
        placed() === "right"
          ? { sideWidth: setSideW(sw - (ev.clientX - x0)) }
          : { flowHeight: setFlowH(fh + ev.clientY - y0) };
    };
    const up = () => {
      if (Object.keys(last).length) saveLayout(last);
      divider.classList.remove("drag");
      divider.removeEventListener("pointermove", move);
      divider.removeEventListener("pointerup", up);
    };
    divider.addEventListener("pointermove", move);
    divider.addEventListener("pointerup", up);
  });
  divider.addEventListener("dblclick", () =>
    saveLayout(
      placed() === "right"
        ? { sideWidth: setSideW($("panes").clientWidth * 0.4) }
        : { flowHeight: setFlowH(flowHeight()) },
    ),
  );
}

/** The flow's own height (what it takes without scrolling). */
const flowHeight = () => ($("diagram").offsetHeight || 200) + 2;

/** The flow's height, within what the window allows (kept by the caller: saveLayout). */
function setFlowH(px: number): number {
  const max = $("panes").clientHeight - 140;
  const v = Math.round(Math.max(110, Math.min(max, px)));
  document.documentElement.style.setProperty("--flow-h", `${v}px`);
  return v;
}

function setSideW(px: number): number {
  const max = $("panes").clientWidth - 340;
  const v = Math.round(Math.max(340, Math.min(max, px)));
  document.documentElement.style.setProperty("--side-w", `${v}px`);
  return v;
}

/** A project's flow drawn the first time: at its own height (at most two thirds), unless one was chosen. */
function fitFlowFirst(): void {
  if (layoutDir && layout.projects[layoutDir]?.flowHeight) return;
  setFlowH(Math.min(flowHeight(), $("panes").clientHeight * 0.66));
}

function applyDock(): void {
  $("panes").classList.toggle("right", placed() === "right");
}

function setDock(d: "bottom" | "right"): void {
  dock = d;
  saveLayout({ dock: d });
  if (d === "right" && window.innerWidth < NARROW) toast(S.tooNarrow);
  landFlyers();
  applyDock();
  if (!snap) return;
  renderItems();
  editorKey = "";
  openItemTouched = "";
  void renderDetail();
}

/** Below the flow, or beside it: two small buttons at the top right of the lower pane. */
function dockControl(): HTMLElement {
  const at = placed();
  return h(
    "div",
    { class: "seg dock", role: "group", "aria-label": S.dockWhere },
    h(
      "button",
      {
        class: at === "bottom" ? "on" : "",
        title: S.dockBottom,
        "aria-label": S.dockBottom,
        "aria-pressed": String(at === "bottom"),
        onclick: () => setDock("bottom"),
      },
      icon("dockBottom", "sm"),
    ),
    h(
      "button",
      {
        class: at === "right" ? "on" : "",
        title: S.dockRight,
        "aria-label": S.dockRight,
        "aria-pressed": String(at === "right"),
        onclick: () => setDock("right"),
      },
      icon("dockRight", "sm"),
    ),
  );
}

/**
 * Where the flow wraps to another line, the arrow there would point off the edge: instead a line turns down
 * from the block before, along the gap under its line, into the top of the next line's block (between the
 * loop and a block outside it: from or to the loop's frame; the arrows at the loop's two ends stay arrows).
 * Measured from where the boxes are: drawn again with the flow, and whenever its width changes.
 */
function drawTurns(): void {
  const flow = document.querySelector<HTMLElement>(".flow-h");
  if (!flow) return;
  flow.querySelector(":scope > .turns")?.remove();
  const nodes = [...flow.querySelectorAll<HTMLElement>(".pill-flow, .loop, .box, .loop-empty, .gap")];
  const isGap = (n: Element) => n.classList.contains("gap");
  const things = nodes.filter((n) => !isGap(n));
  const base = flow.getBoundingClientRect();
  const paths: Record<string, string> = {};
  nodes.forEach((a, k) => {
    if (!isGap(a)) return;
    a.classList.remove("turn");
    let prev = nodes
      .slice(0, k)
      .reverse()
      .find((n) => !isGap(n) && !n.contains(a));
    const next = nodes.slice(k + 1).find((n) => !isGap(n));
    if (!prev || !next || prev.contains(next)) return;
    const inLoop = a.closest(".loop");
    if (inLoop && (!inLoop.contains(prev) || !inLoop.contains(next))) return;
    if (prev.closest(".loop") && !next.closest(".loop")) prev = prev.closest<HTMLElement>(".loop")!;
    const p = prev.getBoundingClientRect();
    const q = next.getBoundingClientRect();
    if (!p.width || q.top < p.bottom - 4) return; // the same line: the arrow itself shows the way
    a.classList.add("turn");
    // the gap under the line it leaves: below everything beside the block before
    const lineBottom = Math.max(
      p.bottom,
      ...things
        .filter((t) => t !== prev && !t.contains(prev!) && !prev!.contains(t))
        .map((t) => t.getBoundingClientRect())
        .filter((t) => t.top < p.bottom && t.bottom > p.top && t.bottom <= q.top)
        .map((t) => t.bottom),
    );
    const x1 = (prev.classList.contains("loop") ? p.right - 40 : p.left + p.width / 2) - base.left;
    const x2 = (next.classList.contains("loop") ? q.left + 40 : q.left + q.width / 2) - base.left;
    const y1 = p.bottom - base.top + 1;
    const y2 = q.top - base.top - 2;
    const mid = (lineBottom + q.top) / 2 - base.top;
    const r = Math.max(0, Math.min(10, Math.abs(x1 - x2) / 2, (y2 - mid) / 1.5, (mid - y1) / 1.5));
    const dir = x2 < x1 ? -1 : 1;
    const d =
      `M${x1},${y1} V${mid - r} Q${x1},${mid} ${x1 + dir * r},${mid} H${x2 - dir * r} ` +
      `Q${x2},${mid} ${x2},${mid + r} V${y2} M${x2 - 5},${y2 - 6} L${x2},${y2} L${x2 + 5},${y2 - 6}`;
    const kind = a.classList.contains("path")
      ? "path"
      : a.classList.contains("cut")
        ? "cut"
        : a.classList.contains("inloop")
          ? "inloop"
          : "plain";
    paths[kind] = `${paths[kind] ?? ""}${d} `;
  });
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "turns");
  svg.setAttribute("aria-hidden", "true");
  for (const [cls, d] of Object.entries(paths)) {
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("class", cls);
    path.setAttribute("d", d);
    svg.append(path);
  }
  flow.prepend(svg);
}
const SVG_NS = "http://www.w3.org/2000/svg";

// ---------------------------------------------------------------------------------------------- the flow

/**
 * The blocks one under the other, in the order a run takes them: those run once before the items (the
 * sources among them find the items), the loop of steps each item goes through, those run once at the end.
 * Between two blocks, a line with an arrow, and the pile of items of this run waiting their turn for the next
 * step. In Edit (and no run going), a ＋ on each line adds a block there, a block opens in the inspector to be
 * changed, drags to another line to move, and its bin deletes it (with Undo). Every change is saved to
 * workflow.json at once (POST /api/edit, src/edit.ts).
 */
type List = "before" | "steps" | "after";
const LISTS: List[] = ["before", "steps", "after"];
type BeforeBlock = Snapshot["project"]["before"][number];
type StepBlock = Snapshot["project"]["steps"][number];
type AfterBlock = Snapshot["project"]["after"][number];
type Block = BeforeBlock | StepBlock | AfterBlock;

/** Edit (blocks can be added, changed, moved, deleted) or Locked (only run): the user's choice, kept. */
let editMode = false;

function setEditMode(on: boolean, redraw = true): void {
  editMode = on;
  saveLayout({ edit: on });
  // a block's page stays open: read-only in Locked
  if (!on) draft = null;
  if (redraw && snap) render();
}

/** Blocks can change: in Edit, with no run going (a run works from the workflow.json it started with). */
const editable = () => editMode && !!snap && !snap.state.runs.length;

/** The block open in the inspector to be changed (found again by its id: it may move to another list). */
let editing: { list: List; id: string } | null = null;
/**
 * A new block being typed in place, on the line where its ＋ was: built once, so a redraw keeps what was
 * typed and the focus. `at` is where it goes in its list.
 */
let draft: { list: List; at: number; el: HTMLElement; focus: boolean } | null = null;
/** The block being dragged to another line. */
let dragging: { list: List; id: string; newItems: boolean } | null = null;

const blocksOf = (list: List): Block[] => snap!.project[list];

function findBlock(id: string): { list: List; i: number; block: Block } | null {
  for (const list of LISTS) {
    const i = blocksOf(list).findIndex((b) => b.id === id);
    if (i >= 0) return { list, i, block: blocksOf(list)[i] };
  }
  return null;
}

/**
 * A change to workflow.json (src/edit.ts), made to the version this window shows: the snapshot that follows
 * shows it. Null when it was refused (a toast says why: the file changed meanwhile, a run started, or the
 * change would leave it with problems).
 */
async function edit(
  op: Record<string, unknown>,
): Promise<{ id?: string; removed?: Record<string, unknown> } | null> {
  if (!snap) return null;
  try {
    const r = await api<{
      ok?: boolean;
      error?: string;
      version?: string;
      id?: string;
      removed?: Record<string, unknown>;
    }>("/api/edit", { dir: snap.project.dir, version: snap.project.version, op });
    if (!r.ok) {
      toast(r.error ?? S.busy);
      return null;
    }
    // the next change applies to the file as it is now, even before the snapshot with it arrives
    if (r.version) snap.project.version = r.version;
    return r;
  } catch (err) {
    fail(err);
    return null;
  }
}

/** The end steps' chain as the boxes show it (src/runner.ts runAfter): where it is cut, the path a run takes. */
type ChainView = {
  /** End steps with Auto on that the chain won't reach: the one before that is off. */
  blocked: Map<string, string>;
  /** The line into this end step is cut (dashed): one before it is off. */
  cut: Set<string>;
  /** The line into this end step is on the path of a run going. */
  path: Set<string>;
  /** End steps a run going does or will do. */
  doing: Set<string>;
};
let chainView: ChainView = { blocked: new Map(), cut: new Set(), path: new Set(), doing: new Set() };

/**
 * The end steps are a chain: the first one switched off cuts it, so the ones after it won't run even with
 * Auto on (until one is asked for by name, which starts the chain again). That is what the boxes say when no
 * run is going to do them; the ones a run going does or will do (its chain, src/state.ts) show that instead:
 * never dimmed, solid lines, the path it takes in the accent colour.
 */
function computeChain(): ChainView {
  const { project: p, state, settings } = snap!;
  const chains = state.runs.map((r) => r.chain.map((c) => c.step));
  const inRun = (id: string) => chains.some((c) => c.includes(id));
  const onPath = (from: string, to: string) =>
    chains.some((c) => c.includes(from) && c[c.indexOf(from) + 1] === to);
  const v: ChainView = { blocked: new Map(), cut: new Set(), path: new Set(), doing: new Set() };
  let offBy: string | null = null;
  p.after.forEach((a, i) => {
    const on = settings.after[a.id];
    const doing = inRun(a.id);
    if (doing) v.doing.add(a.id);
    if (i > 0) {
      if (offBy !== null && !doing) v.cut.add(a.id);
      if (onPath(p.after[i - 1].id, a.id)) v.path.add(a.id);
    } else if (state.runs.some((r) => r.kind === "items" && r.chain[0]?.step === a.id)) v.path.add(a.id);
    if (offBy !== null && on && !doing) v.blocked.set(a.id, offBy);
    if (doing) offBy = null;
    else if (!on && offBy === null) offBy = a.label;
  });
  return v;
}

/** The top of the flow: where a run starts (Start, or the schedule), or the run going now. */
function startPill(): HTMLElement {
  const sc = snap!.schedule;
  const going = itemsRun() ?? endRun();
  if (going)
    return h(
      "div",
      {
        class: "pill-flow live",
        title: `${S.byOf(going.by, going.started)} · ${S.ago(Date.now() - going.started)}`,
      },
      h("span", { class: "pulse", "aria-hidden": "true" }),
      h("b", {}, S.runningNow),
    );
  const when = sc.available && sc.on ? S.scheduleOn(daysText(sc.days), sc.time, null) : null;
  return h(
    "div",
    { class: "pill-flow", title: S.runStartsWhen(when && when[0].toLowerCase() + when.slice(1)) },
    icon("play", "sm"),
    h("b", {}, S.start),
    when ? [h("span", { class: "dotsep", "aria-hidden": "true" }), sc.time] : null,
  );
}

function endPill(): HTMLElement {
  return h("div", { class: "pill-flow" }, icon("bell", "sm"), h("b", {}, S.runEnds));
}

/** The loop: the steps each item goes through, framed, with the items' count. */
function loop(): HTMLElement {
  const n = snap!.state.items.filter((i) => i.status !== "aside").length;
  return h(
    "div",
    { class: "loop" },
    h(
      "div",
      { class: "loop-head" },
      h("span", { class: "badge" }, icon("repeat")),
      h("b", {}, S.forEach(noun(1))),
      h("span", { class: "muted" }, `· ${S.loopSub(n, noun(n))}`),
      about(S.loopAbout(noun(2)), S.forEach(noun(1))),
    ),
    h("div", { class: "loop-row" }, seq("steps")),
  );
}

/** A list's blocks, each with the line into it; the line after the last one leads on. */
function seq(list: List): HTMLElement[] {
  const blocks = blocksOf(list);
  if (list === "steps" && !blocks.length && draft?.list !== "steps")
    return [
      editable()
        ? h(
            "button",
            { class: "loop-empty", onclick: () => startAdd("steps", 0) },
            h("strong", {}, icon("plus"), S.addFirstStep),
            h("span", {}, S.addFirstStepSub),
          )
        : h("div", { class: "loop-empty" }, h("span", {}, S.noSteps)),
    ];
  const out: HTMLElement[] = [];
  for (let i = 0; i <= blocks.length; i++) {
    // in the loop, the arrows at its two ends are for adding a step first or last (Edit), and for the pile
    // of items waiting for the first step
    const end = list === "steps" && (i === 0 || i === blocks.length);
    const waiting = i === 0 && (itemsRun()?.queued[blocks[0]?.id] ?? 0) > 0;
    if (!end || editable() || waiting) out.push(gap(list, i));
    if (draft?.list === list && draft.at === i) out.push(draft.el, gap(list, i, true));
    if (i < blocks.length) out.push(card(list, blocks[i], i));
  }
  return out;
}

/**
 * The line into the `i`th block of a list (or after its last one): its pile of items waiting their turn for
 * that step; in Edit, a ＋ to add a block there, and where a dragged block lands. `still`: just a line.
 */
function gap(list: List, i: number, still = false): HTMLElement {
  const p = snap!.project;
  const into = list === "steps" ? p.steps[i]?.id : undefined;
  const n = into ? (itemsRun()?.queued[into] ?? 0) : 0;
  const end = list === "after" ? p.after[i]?.id : undefined;
  const cls = [
    "gap",
    list === "steps" ? "inloop" : "",
    end && chainView.cut.has(end) ? "cut" : "",
    end && chainView.path.has(end) ? "path" : "",
  ]
    .filter(Boolean)
    .join(" ");
  const g = h(
    "div",
    { class: cls, "data-into": into, "data-list": list },
    n
      ? h(
          "span",
          { class: "queue", title: S.waitingTurn(n, noun(n)) },
          h(
            "span",
            { class: "pile", "aria-hidden": "true" },
            h("i"),
            n > 1 ? h("i") : null,
            n > 2 ? h("i") : null,
          ),
          String(n),
        )
      : null,
  );
  if (still || !editable()) return g;
  const help = list === "steps" ? S.addStepHelp : list === "before" ? S.addBeforeHelp : S.addAfterHelp;
  g.append(
    h(
      "button",
      { class: "plus", title: help, "aria-label": help, onclick: () => startAdd(list, i) },
      icon("plus"),
    ),
  );
  g.addEventListener("dragover", (e) => {
    if (!dragging || (dragging.newItems && list !== "before")) return;
    e.preventDefault();
    g.classList.add("over");
  });
  g.addEventListener("dragleave", () => g.classList.remove("over"));
  g.addEventListener("drop", (e) => {
    e.preventDefault();
    g.classList.remove("over");
    void dropAt(list, i);
  });
  return g;
}

/** A block's box: what it is and how it stands; in Edit, its handle, its pen and its bin. */
function card(list: List, b: Block, i: number): HTMLElement {
  const { project: p, state, settings } = snap!;
  const can = editable();
  const chosen = editing?.id === b.id ? " selected" : "";
  // its hint when it has one, else what it runs
  const line = b.hint ? boxHint(b.hint) : h("code", { class: "cmd", title: b.run, dir: "ltr" }, b.run);
  const tools = can
    ? h(
        "div",
        { class: "tools" },
        h(
          "button",
          {
            class: "icon-btn",
            title: S.editBlock,
            "aria-label": S.editBlock,
            onclick: () => openEditor(b.id),
          },
          icon("pencil", "sm"),
        ),
        h(
          "button",
          {
            class: "icon-btn del",
            title: S.deleteBlock,
            "aria-label": S.deleteBlock,
            onclick: () => void removeBlock(b.id),
          },
          icon("trash", "sm"),
        ),
      )
    : null;
  const grip = can ? h("span", { class: "grip", title: S.dragHelp }, icon("grip", "sm")) : null;
  let el: HTMLElement;
  if (list === "steps") {
    const s = b as StepBlock;
    const counts = state.counts[s.id];
    const total = BAR.reduce((n, st) => n + counts[st], 0);
    // every item done here: the whole box turns green
    const tint = total > 0 && counts.done === total ? "done" : null;
    el = h(
      "div",
      boxAttrs(`box b-each${chosen}`, { step: s.id }, s.id, tint),
      grip,
      h(
        "div",
        { class: "body" },
        boxHead(s.label, s, s.id, null, null, h("div", { class: "tile" }, String(i + 1))),
        line,
        mixBar(s.id),
        chips(s.id),
        settingsLine(
          s.id,
          s.label,
          p.settings.filter((x) => x.step === s.id),
          s.id,
        ),
      ),
      tools,
      strip(s.id),
    );
  } else if (list === "before") {
    const bb = b as BeforeBlock;
    const st = state.before[bb.id];
    const newOn = filter.status === "new";
    el = h(
      "div",
      boxAttrs(`box b-once before${chosen}`, { before: bb.id }, bb.id, st.status),
      grip,
      h(
        "div",
        { class: "body" },
        boxHead(
          bb.label,
          bb,
          bb.id,
          st.status,
          null,
          h("div", { class: "tile" }, icon(bb.newItems ? "inbox" : "zap")),
        ),
        line,
        st.note ? h("div", { class: "note box-note", dir: "auto", title: st.note }, st.note) : null,
        boxError(st),
        h(
          "div",
          { class: "box-foot" },
          bb.newItems ? h("span", { class: "tag gives" }, icon("inbox", "sm"), S.givesTag) : null,
          st.at ? h("span", { class: "hint" }, S.ago(Date.now() - st.at)) : null,
          // what the sources found last time: a filter like the others (click again, or its ✕ in the list)
          bb.newItems && st.status !== "todo" && st.status !== "running"
            ? state.found.length
              ? h(
                  "button",
                  {
                    class: `link found${newOn ? " on" : ""}`,
                    title: S.foundHelp,
                    onclick: () =>
                      setFilter(newOn ? { status: "all", step: null } : { status: "new", step: null }),
                  },
                  S.found(state.found.length),
                )
              : h("span", { class: "hint" }, S.found(0))
            : null,
          boxLog(bb.id, st),
        ),
        settingsLine(
          bb.id,
          bb.label,
          p.settings.filter((x) => x.step === bb.id),
          null,
        ),
      ),
      tools,
      strip(bb.id),
    );
  } else {
    const a = b as AfterBlock;
    const st = state.after[a.id];
    const on = settings.after[a.id];
    // Run during a run: that run does it (src/runner.ts alsoAfter), until taken back
    const askedOf = state.runs.find((r) => r.alsoAfter.includes(a.id)) ?? null;
    const doing = chainView.doing.has(a.id);
    const blockedBy = chainView.blocked.get(a.id) ?? null;
    const nextInRun = state.runs.some((r) => r.chain.some((c) => c.step === a.id && c.status === "next"));
    el = h(
      "div",
      // Auto off: plain, whatever it did last; on but cut off by one before it: dimmed, saying why
      boxAttrs(
        `box b-once after${blockedBy ? " blocked" : ""}${chosen}`,
        { after: a.id },
        a.id,
        (on || doing) && !blockedBy ? st.status : null,
      ),
      grip,
      h(
        "div",
        { class: "body" },
        boxHead(a.label, a, a.id, st.status, null, h("div", { class: "tile" }, icon("flag"))),
        line,
        blockedBy ? h("div", { class: "hint blocked-why" }, S.wontRun(blockedBy)) : null,
        st.note ? h("div", { class: "note box-note", dir: "auto", title: st.note }, st.note) : null,
        boxError(st),
        h(
          "div",
          { class: "box-foot" },
          st.at ? h("span", { class: "hint" }, S.ago(Date.now() - st.at)) : null,
          boxLog(a.id, st),
        ),
        settingsLine(
          a.id,
          a.label,
          p.settings.filter((x) => x.step === a.id),
          null,
        ),
        askedOf
          ? h(
              "div",
              { class: "hint queued" },
              // asked of an items run: after its items; of a run of the end steps: after the one it is at
              askedOf.kind === "items" ? S.runsAfterBatch : S.nextInRun,
              isHere(askedOf)
                ? h(
                    "button",
                    { class: "link", title: S.cancelHelp, onclick: () => void cancelAlso(a.id) },
                    S.cancel,
                  )
                : null,
            )
          : nextInRun
            ? // running now in one run and still to come in the other: "next" alone would read as this one
              busyAt(a.id).busy
              ? h("div", { class: "hint queued", title: S.againAfterHelp }, S.againAfter)
              : h("div", { class: "hint queued", title: S.nextInRunHelp }, S.nextInRun)
            : null,
        h("div", { class: "after-controls" }, autoSwitch(a.id, on), endRunButton(a.id, !!askedOf)),
      ),
      tools,
      strip(a.id),
    );
  }
  if (can) {
    el.draggable = true;
    el.addEventListener("dragstart", (e) => {
      dragging = { list, id: b.id, newItems: list === "before" && (b as BeforeBlock).newItems };
      const dt = (e as DragEvent).dataTransfer;
      if (dt) {
        dt.effectAllowed = "move";
        dt.setData("text/plain", b.label);
      }
      document.body.classList.add("dragging");
      document.body.classList.toggle("drag-gives", dragging.newItems);
      requestAnimationFrame(() => el.classList.add("ghost"));
    });
    el.addEventListener("dragend", () => {
      dragging = null;
      el.classList.remove("ghost");
      document.body.classList.remove("dragging", "drag-gives");
    });
  }
  // a click on the box (not on one of its buttons or fields) opens its page: to be changed in Edit, else
  // only read (Locked, or a run going)
  el.classList.add("opens");
  el.addEventListener("click", (e) => {
    if ((e.target as Element).closest("button, input, select, textarea, label, a, .menu")) return;
    openEditor(b.id);
  });
  return el;
}

/** A dragged block dropped on a line: moved there (to the other side of the loop: it changes kind). */
async function dropAt(list: List, i: number): Promise<void> {
  const d = dragging;
  dragging = null;
  document.body.classList.remove("dragging", "drag-gives");
  const from = d && findBlock(d.id);
  // a block that gives the items stays before them
  if (!d || !from || (d.newItems && list !== "before")) return;
  let at = i;
  if (from.list === list) {
    if (from.i < i) at--; // counted without the block moved
    if (at === from.i) return;
  }
  const r = await edit({ op: "move", list: from.list, id: d.id, to: list, at });
  if (!r) return;
  if (editing?.id === d.id) editing = { list, id: d.id };
  if (from.list !== list)
    toast(
      list === "steps" ? S.movedEach(from.block.label) : S.movedOnce(from.block.label, list === "before"),
    );
}

/** ＋ on a line: a new block typed in place there (its name and command; the rest in the inspector after). */
function startAdd(list: List, at: number): void {
  if (!editable()) return;
  draft = { list, at, el: draftCard(list), focus: true };
  renderDiagram();
}

function draftCard(list: List): HTMLElement {
  const ph = {
    steps: ["Transcribe", "whisper audio/{id}.mp3 -o text/"],
    before: ["New episodes", "node find.ts"],
    after: ["Publish", "pnpm deploy"],
  }[list];
  const name = h("input", {
    class: "field",
    placeholder: ph[0],
    "aria-label": S.nameField,
  }) as HTMLInputElement;
  const cmd = h("input", {
    class: "field mono",
    placeholder: ph[1],
    dir: "ltr",
    "aria-label": S.commandField,
  }) as HTMLInputElement;
  const gives = h("input", { type: "checkbox", role: "switch" }) as HTMLInputElement;
  const err = h("div", { class: "err", role: "alert" });
  let saving = false;
  const ok = async () => {
    if (!name.value.trim()) return ((err.textContent = S.needName), name.focus());
    if (!cmd.value.trim()) return ((err.textContent = S.needCommand), cmd.focus());
    const d = draft;
    if (!d || saving) return;
    saving = true;
    const r = await edit({
      op: "add",
      list: d.list,
      at: d.at,
      block: {
        label: name.value,
        run: cmd.value,
        ...(d.list === "before" && gives.checked ? { newItems: true } : {}),
      },
    });
    saving = false;
    if (!r) return;
    draft = null;
    // the new block opens in the inspector, for what else it may need (its done file, a retry…)
    if (r.id) {
      editing = { list: d.list, id: r.id };
      editorKey = "";
      openItem = null;
    }
    renderDiagram();
    // the snapshot with it may have come before this answer: then it opens now, else with that snapshot
    void renderDetail();
  };
  const cancel = () => {
    draft = null;
    renderDiagram();
  };
  for (const f of [name, cmd]) {
    f.addEventListener("keydown", (e) => {
      const k = (e as KeyboardEvent).key;
      if (k === "Enter") {
        e.preventDefault();
        void ok();
      } else if (k === "Escape") {
        e.preventDefault(); // this Escape is the field's: it doesn't also close the inspector
        cancel();
      }
    });
    f.addEventListener("input", () => (err.textContent = ""));
  }
  return h(
    "div",
    { class: `box draft ${list === "steps" ? "b-each" : "b-once"}` },
    h(
      "div",
      { class: "where" },
      icon(list === "steps" ? "repeat" : "once", "sm"),
      list === "steps" ? S.newStep : list === "before" ? S.newBefore : S.newAfter,
    ),
    h(
      "div",
      { class: "row2" },
      h("label", {}, h("span", {}, S.nameField), name),
      h("label", {}, h("span", {}, list === "steps" ? S.commandEachField : S.commandField), cmd),
    ),
    list === "before"
      ? h(
          "label",
          { class: "switch gives-switch" },
          gives,
          h("span", { class: "track", "aria-hidden": "true" }),
          h("span", {}, S.givesItems),
        )
      : null,
    err,
    h(
      "div",
      { class: "actions" },
      h("button", { class: "primary small", onclick: () => void ok() }, icon("check", "sm"), S.add),
      h("button", { class: "small", onclick: cancel }, S.cancel),
      h("span", { class: "muted small-text push" }, S.enterEsc),
    ),
  );
}

/** The bin on a box: gone from workflow.json, with Undo in the toast (it puts it back as it was). */
async function removeBlock(id: string): Promise<void> {
  const at = findBlock(id);
  if (!at) return;
  const r = await edit({ op: "remove", list: at.list, id });
  const removed = r?.removed;
  if (!removed) return;
  if (editing?.id === id) closePanel();
  toast(S.deleted(at.block.label), {
    label: S.undo,
    fn: () => void edit({ op: "add", list: at.list, at: at.i, block: removed }),
  });
}

/** Opens a block in the inspector to be changed (in Edit). */
function openEditor(id: string, toLog = false): void {
  const at = findBlock(id);
  if (!at) return;
  const opening = panelOpening();
  const fresh = editing?.id !== id;
  editing = { list: at.list, id };
  editorKey = "";
  openItem = null;
  openViews.clear();
  if (live && !(live.item === null && live.step === id)) closeLive(false);
  renderItems();
  renderDiagram();
  void renderDetail().then(() => {
    panelOpened(opening, fresh);
    if (toLog) live?.el.scrollIntoView({ block: "nearest" });
  });
}

/** For each item, or once per run: the block moves to the other side of the loop (src/edit.ts "move"). */
async function setKind(id: string, kind: "each" | "once"): Promise<void> {
  const at = findBlock(id);
  if (!at || (kind === "each") === (at.list === "steps")) return;
  const p = snap!.project;
  let to: List;
  let pos: number;
  if (kind === "each") [to, pos] = ["steps", at.list === "before" ? 0 : p.steps.length];
  // the first step goes before the loop, any other after it
  else if (at.i === 0 && p.steps.length > 1) [to, pos] = ["before", p.before.length];
  else [to, pos] = ["after", 0];
  const r = await edit({ op: "move", list: at.list, id, to, at: pos });
  if (!r) return;
  editing = { list: to, id };
  toast(to === "steps" ? S.movedEach(at.block.label) : S.movedOnce(at.block.label, to === "before"));
}

/** The item a step is tried on, from the inspector (kept while it stays open). */
let tryItem: string | null = null;
/** What the block's panel was drawn from: drawn again only when it changes (a field keeps what is typed). */
let editorKey = "";

/**
 * The inspector for a block, in Edit: its name, whether it runs for each item or once, its command and the
 * rest of its fields, each saved to workflow.json when left (src/edit.ts); and Try, which runs it alone (a
 * step on one item, a block before or after once) with its log under it.
 */
function renderEditor(): void {
  const el = $("detail");
  const at = editing && findBlock(editing.id);
  if (!at) {
    el.hidden = true; // just added: it opens with the snapshot that has it
    return;
  }
  const { list, i, block: b } = at;
  editing = { list, id: b.id };
  const p = snap!.project;
  const items = snap!.state.items;
  const ro = !editable();
  // a block run once: its page ends with its last run (and its log)
  const st = list === "before" ? snap!.state.before[b.id] : list === "after" ? snap!.state.after[b.id] : null;
  if (st) followBlockLog(b.id, st);
  const key = JSON.stringify([
    list,
    i,
    b,
    ro,
    p.trusted,
    p.steps.map((s) => s.id),
    items.length,
    live && [live.runId, live.item, live.step],
    tryItem,
    st && [st.status, st.at, st.error],
  ]);
  if (key === editorKey && !el.hidden) return;
  editorKey = key;
  const focusKey = el.contains(document.activeElement)
    ? ((document.activeElement as HTMLElement).dataset.key ?? null)
    : null;
  const set = (field: string) => (e: Event) => {
    const t = e.target as HTMLInputElement;
    const value =
      t.type === "checkbox" ? t.checked : t.type === "number" ? (t.value ? Number(t.value) : null) : t.value;
    void edit({ op: "set", list, id: b.id, field, value });
  };
  const kind = list === "steps" ? "each" : "once";
  const newItems = list === "before" && (b as BeforeBlock).newItems;
  const where =
    list === "steps" ? S.whereStep(i + 1, p.steps.length) : list === "before" ? S.whereBefore : S.whereAfter;
  const tile = h(
    "div",
    { class: `tile ${kind}` },
    list === "steps" ? String(i + 1) : icon(newItems ? "inbox" : list === "before" ? "zap" : "flag", "lg"),
  );
  const sect = (label: Child | Child[], ...children: (Child | Child[])[]) =>
    h("div", { class: "ed-sect" }, h("div", { class: "ed-label" }, label), ...children);

  // Try: a step on one item ("only this step"), a block before alone, an end block (and the Auto ones after)
  const busy = !p.trusted || snap!.state.runs.length > 0;
  let tryPart: (Child | Child[])[];
  const tryRun = async (body: Record<string, unknown>, item: string | null) => {
    const r = await api<{ runId?: string; busy?: unknown }>("/api/run", { dir: p.dir, ...body }).catch(
      (err) => {
        fail(err);
        return null;
      },
    );
    if (r?.busy) toast(S.busy);
    // a once block's log is its Last run, which moves to this run with the snapshot that has it
    if (r?.runId && list === "steps") showTry(r.runId, item, b.id);
  };
  if (list === "steps") {
    const chosen = items.some((x) => x.id === tryItem) ? tryItem! : (openItem ?? items[0]?.id ?? null);
    tryPart = chosen
      ? [
          h(
            "div",
            { class: "try-row" },
            h("span", { class: "muted" }, S.tryOn),
            h(
              "select",
              {
                "data-key": "ed:try",
                "aria-label": S.tryOn,
                onchange: (e: Event) => {
                  tryItem = (e.target as HTMLSelectElement).value;
                },
              },
              items
                .slice(0, 300)
                .map((x) =>
                  h(
                    "option",
                    { value: x.id, selected: x.id === chosen },
                    x.title ? `${x.title} (${x.id})` : x.id,
                  ),
                ),
            ),
            h(
              "button",
              {
                class: "small primary",
                disabled: busy,
                title: busy ? (p.trusted ? S.tryBusy : S.trustFirst) : undefined,
                onclick: () => {
                  const item = tryItem && items.some((x) => x.id === tryItem) ? tryItem : chosen;
                  void tryRun({ items: [item], only: b.id }, item);
                },
              },
              icon("play", "sm"),
              S.run,
            ),
          ),
        ]
      : [h("div", { class: "help" }, S.tryNoItems)];
  } else
    tryPart = [
      h(
        "button",
        {
          class: "small primary",
          disabled: busy,
          title: busy ? (p.trusted ? S.tryBusy : S.trustFirst) : list === "after" ? S.runHelp : undefined,
          onclick: () => void tryRun(list === "before" ? { onlyBefore: b.id } : { afterFrom: b.id }, null),
        },
        icon("play", "sm"),
        list === "before" ? S.tryOnce : S.run,
      ),
    ];

  el.hidden = false;
  putPanel(
    el,
    panelHead(
      h(
        "div",
        { class: "ed-title" },
        tile,
        h(
          "div",
          { class: "grow" },
          h("input", {
            class: "name-field",
            value: b.label,
            "data-key": "ed:label",
            disabled: ro,
            "aria-label": S.nameField,
            onchange: set("label"),
          }),
          h("div", { class: "muted small-text" }, where),
        ),
      ),
    ),
    ro
      ? h(
          "div",
          { class: "edit-wait" },
          icon("lock", "sm"),
          snap!.state.runs.length ? S.editWhileRun : S.lockedNote,
        )
      : null,
    sect(
      S.runsField,
      h(
        "div",
        { class: "seg wide", role: "group", "aria-label": S.runsField },
        h(
          "button",
          {
            class: kind === "each" ? "on" : "",
            "aria-pressed": kind === "each" ? "true" : "false",
            disabled: ro || newItems,
            onclick: () => void setKind(b.id, "each"),
          },
          icon("repeat", "sm"),
          S.forEachItem,
        ),
        h(
          "button",
          {
            class: kind === "once" ? "on" : "",
            "aria-pressed": kind === "once" ? "true" : "false",
            disabled: ro,
            onclick: () => void setKind(b.id, "once"),
          },
          icon("once", "sm"),
          S.oncePerRun,
        ),
      ),
      h(
        "div",
        { class: "help" },
        newItems ? S.runsGivesHelp : kind === "each" ? S.runsEachHelp : S.runsOnceHelp,
      ),
    ),
    list === "before"
      ? h(
          "div",
          { class: "ed-sect" },
          h(
            "label",
            { class: "switch ed-switch" },
            h("input", {
              type: "checkbox",
              role: "switch",
              checked: newItems,
              disabled: ro,
              "data-key": "ed:newItems",
              onchange: set("newItems"),
            }),
            h("span", { class: "track", "aria-hidden": "true" }),
            h("span", {}, h("b", {}, S.givesItems), h("small", {}, S.givesItemsHelp)),
          ),
        )
      : null,
    sect(
      [icon("terminal", "sm"), S.commandField],
      h(
        "textarea",
        {
          class: "field mono",
          rows: 3,
          dir: "ltr",
          "data-key": "ed:run",
          disabled: ro,
          "aria-label": S.commandField,
          onchange: set("run"),
        },
        b.run,
      ),
      h(
        "div",
        { class: "help" },
        list === "steps" ? S.commandHelpEach : newItems ? S.commandHelpGives : S.commandHelpOnce,
        b.script
          ? [
              " ",
              h(
                "button",
                { class: "link", onclick: () => void openFile(b.id) },
                icon("code", "sm"),
                S.openScript,
              ),
            ]
          : null,
      ),
    ),
    list === "steps"
      ? [
          sect(
            [icon("file", "sm"), S.doneField],
            h("input", {
              class: "field mono",
              value: (b as StepBlock).done ?? "",
              placeholder: "out/{id}.txt",
              dir: "ltr",
              "data-key": "ed:done",
              disabled: ro,
              "aria-label": S.doneField,
              onchange: set("done"),
            }),
            h("div", { class: "help" }, S.doneHelp),
          ),
          i > 0
            ? sect(
                S.retryField,
                h(
                  "select",
                  {
                    class: "field",
                    "data-key": "ed:retry",
                    disabled: ro,
                    "aria-label": S.retryField,
                    onchange: set("retryFrom"),
                  },
                  h("option", { value: "" }, S.retryThis),
                  p.steps
                    .slice(0, i)
                    .map((s) =>
                      h("option", { value: s.id, selected: (b as StepBlock).retryFrom === s.id }, s.label),
                    ),
                ),
              )
            : null,
        ]
      : null,
    h(
      "details",
      { class: "ed-more" },
      h("summary", {}, icon("chevron", "sm"), S.moreFields),
      sect(
        S.hintField,
        h("input", {
          class: "field",
          value: b.hint,
          dir: "auto",
          "data-key": "ed:hint",
          disabled: ro,
          "aria-label": S.hintField,
          onchange: set("hint"),
        }),
      ),
      sect(
        S.aboutField,
        h(
          "textarea",
          {
            class: "field",
            rows: 4,
            dir: "auto",
            "data-key": "ed:about",
            disabled: ro,
            "aria-label": S.aboutField,
            onchange: set("about"),
          },
          b.about,
        ),
      ),
      list === "steps"
        ? sect(
            S.pauseField,
            h(
              "span",
              { class: "inline" },
              h("input", {
                class: "field num",
                type: "number",
                min: 0,
                max: 3600,
                value: (b as StepBlock).pauseBetween || "",
                placeholder: "0",
                "data-key": "ed:pause",
                disabled: ro,
                "aria-label": S.pauseField,
                onchange: set("pauseBetween"),
              }),
              h("span", { class: "muted" }, S.seconds),
            ),
          )
        : null,
    ),
    sect([icon("play", "sm"), S.tryIt], ...tryPart, !st && live?.step === b.id ? live.el : null),
    st ? lastRun(b.id, st) : null,
    ro
      ? null
      : h(
          "div",
          { class: "ed-danger" },
          h(
            "button",
            { class: "small danger", onclick: () => void removeBlock(b.id) },
            icon("trash", "sm"),
            S.deleteBlock,
          ),
        ),
  );
  if (focusKey && !el.contains(document.activeElement))
    el.querySelector<HTMLElement>(`[data-key="${CSS.escape(focusKey)}"]`)?.focus({ preventScroll: true });
  placeLive();
}

/** A block run once: how its last run went, and its log (following it while it runs). */
function lastRun(id: string, st: StepState): HTMLElement {
  const shown = live?.item === null && live.step === id && live.runId === st.runId;
  return h(
    "div",
    { class: "ed-sect last-run" },
    h(
      "div",
      { class: "ed-label" },
      icon("terminal", "sm"),
      S.lastRun,
      st.runId ? pill(st.status) : null,
      st.at ? h("span", { class: "muted" }, S.ago(Date.now() - st.at)) : null,
    ),
    st.error && st.status !== "done" ? h("pre", { class: "error", dir: "auto" }, st.error) : null,
    st.runId && shown ? live!.el : h("div", { class: "help" }, S.notRunYet),
  );
}

/**
 * The log under a once block's page is its last run's: when a new run of it starts while the page is open
 * (Start, Try, the timer), the log moves to that one, following it.
 */
function followBlockLog(id: string, st: StepState): void {
  if (!st.runId || (live?.item === null && live.step === id && live.runId === st.runId)) return;
  closeLive(false);
  live = newLive(st.runId, null, id, st.status === "running", null);
  renderLive();
  void pull(live.token);
}

/** A once block's log (its box's Log, its chip in the run bar): its page, scrolled down to the log. */
function openBlockLog(id: string, runId: string, follow: boolean): void {
  if (!(live?.item === null && live.step === id && live.runId === runId)) {
    closeLive(false);
    live = newLive(runId, null, id, follow, null);
    renderLive();
    void pull(live.token);
  }
  openEditor(id, true);
}

/** A try's log, under Try in the block's panel (following it while it runs), without leaving the panel. */
function showTry(runId: string, item: string | null, step: string): void {
  closeLive(false);
  const l = newLive(runId, item, step, true, null);
  live = l;
  renderLive();
  editorKey = "";
  void renderDetail().then(() => l.el.scrollIntoView({ block: "nearest", behavior: "smooth" }));
  void pull(l.token);
}

/**
 * An end box's Auto switch (the setting `after.<id>`): on, it runs at the end of every run in which items
 * went through the last step; off, only when its Run is pressed. One fixed label: the switch's position says
 * which, rather than a label that changes with it.
 */
function autoSwitch(step: string, on: boolean): HTMLElement {
  const p = snap!.project;
  return h(
    "label",
    { class: "switch", title: S.autoHelp },
    h("input", {
      type: "checkbox",
      role: "switch",
      checked: on,
      "aria-description": S.autoHelp,
      onchange: (e: Event) =>
        api("/api/settings", {
          dir: p.dir,
          key: `after.${step}`,
          value: (e.target as HTMLInputElement).checked,
        }).catch(fail),
    }),
    h("span", { class: "track", "aria-hidden": "true" }),
    h("span", {}, S.auto),
  );
}

/**
 * An end box's Run, always called that: with no run going it runs the step now (and the Auto ones after it).
 * During this app's items run it asks that run to do it once its items are through (src/runner.ts
 * alsoAfter), which the box then says, with Cancel; during this app's run of the end steps alone, it asks
 * that one to do it after the one it is at. An items run from a terminal or the timer can't be asked:
 * disabled, and the tooltip says why (on a wrapper: a disabled button gets no pointer events in every engine).
 */
function endRunButton(step: string, asked: boolean): HTMLElement {
  const p = snap!.project;
  const items = itemsRun();
  const end = endRun();
  // the run Run would ask: this app's items run, else this app's end run
  const other = items ? !isHere(items) : !!end && !isHere(end);
  const doing = !!end && !items && end.chain.some((c) => c.step === step);
  const why = !p.trusted
    ? S.trustFirst
    : other
      ? S.otherRun
      : asked
        ? S.alreadyAsked
        : doing
          ? S.nextInRunHelp
          : items
            ? S.runAfterBatchHelp
            : end
              ? S.runNextHelp
              : S.runHelp;
  return h(
    "span",
    { title: why },
    h(
      "button",
      {
        class: "small",
        disabled: !p.trusted || other || asked || doing,
        "aria-description": why,
        onclick: async () => {
          const r = await api<{ busy?: unknown }>("/api/run", { dir: p.dir, afterFrom: step }).catch(fail);
          if (r?.busy) toast(S.tooLate);
        },
      },
      S.run,
    ),
  );
}

/** Cancel under "Runs after this batch": the run going takes the end step back (too late once it started). */
async function cancelAlso(step: string): Promise<void> {
  if (!snap) return;
  const r = await api<{ tooLate?: boolean }>("/api/run/also/cancel", { dir: snap.project.dir, step }).catch(
    fail,
  );
  if (r?.tooLate) toast(S.cancelTooLate);
}

// ---------------------------------------------------------------------------------------------- run bar

/**
 * The run bar: one part per run going (an items run, a run of the end steps alone, or both), each with its
 * progress, what runs now (Live opens it in the inspector) and its own Stop.
 */
function renderRunbar(): void {
  const el = $("runbar");
  const runs = snap!.state.runs;
  el.hidden = !runs.length;
  if (!runs.length) return;
  put(el, runs.map(runPart));
}

const stepName = (id: string) =>
  [...snap!.project.before, ...snap!.project.steps, ...snap!.project.after].find((s) => s.id === id)?.label ??
  id;

/** A run's chain of end steps and where it is in it: "Commit → Build → Publish · step 2 of 3". */
function chainText(run: Run): string {
  const at = run.chain.findIndex((c) => c.status === "running" || c.status === "next");
  const n = at < 0 ? run.chain.length : at + 1;
  return `${run.chain.map((c) => stepName(c.step)).join(" → ")} · ${S.stepOf(n, run.chain.length)}`;
}

function runPart(run: Run): HTMLElement {
  const label = (r: { item: string | null; step: string }) =>
    r.item ? `${r.item} · ${stepName(r.step)}` : stepName(r.step);
  const ended = run.chain.filter((c) => c.status !== "next" && c.status !== "running").length;
  let pct: number;
  const what: Child[] = [];
  if (run.kind === "end") {
    // the end steps alone: where it is in its chain (a step's own progress is on its row below)
    pct = run.chain.length ? Math.round((100 * ended) / run.chain.length) : 0;
    what.push(chainText(run));
  } else {
    pct = run.total ? Math.round((100 * run.finished) / run.total) : 0;
    what.push(run.total ? S.progress(run.finished, run.total, noun(run.total)) : S.findingItems);
    // at its end steps: waiting for the other run's to finish, or where it is in its own chain
    if (run.waitingFor)
      what.push(
        ` · ${run.waitingFor.step ? S.waitingFor(stepName(run.waitingFor.step)) : S.waitingForOther}`,
      );
    else if (run.atEnd && run.chain.length) what.push(` · ${chainText(run)}`);
  }
  // an end run building while this run's items go: what they finish goes in the next one, not this one
  const building = endRun()?.running.find((r) => !r.item);
  const later = run.kind === "items" && !run.atEnd && building;
  const stopping = pending?.kind === "stop" && pending.runId === run.runId;
  return h(
    "div",
    { class: "run-part", "data-kind": run.kind },
    h(
      "div",
      { class: "runbar-head" },
      h("b", {}, S.runningNow),
      h("span", { class: "muted" }, ` ${S.byOf(run.by, run.started)} · ${S.ago(Date.now() - run.started)}`),
      h("span", { class: "grow" }),
      h("span", {}, what),
      // here rather than in the top bar (the window's title bar): Stop shows only while there is a run
      h(
        "button",
        {
          class: "danger small stop",
          title: run.kind === "end" ? S.stopEndHelp : S.stopHelp,
          disabled: stopping,
          onclick: () => void stop(run.runId),
        },
        stopping ? S.stopping : S.stop,
      ),
    ),
    h("div", { class: "progress" }, h("div", { style: `width:${pct}%` })),
    later
      ? h(
          "div",
          { class: "hint later", title: S.nextBuildHelp(stepName(building.step)) },
          S.nextBuild(noun(2), stepName(building.step)),
        )
      : null,
    h(
      "div",
      { class: "now" },
      run.running.map((r) =>
        h(
          "div",
          { class: "now-row" },
          h(
            "button",
            {
              class: "chip s-running",
              "data-key": `now:${r.item ?? ""}:${r.step}`,
              onclick: () => (r.item ? showItem(r.item) : openLog(run.runId, null, r.step, true)),
            },
            label(r),
          ),
          // that item (or step) in the inspector, its log following
          h(
            "button",
            {
              class: "link",
              "data-key": `live:${r.item ?? ""}:${r.step}`,
              onclick: () => openLog(run.runId, r.item, r.step, true, true),
            },
            S.live,
          ),
          r.progress
            ? h(
                "span",
                { class: "mini", title: `${r.progress.done} / ${r.progress.total}` },
                h(
                  "span",
                  { class: "progress" },
                  h("div", { style: `width:${Math.round((100 * r.progress.done) / r.progress.total)}%` }),
                ),
                ` ${r.progress.label ? `${r.progress.label} ` : ""}${r.progress.done} / ${r.progress.total}`,
              )
            : null,
          r.note ? h("span", { class: "note", dir: "auto" }, r.note) : null,
          h("code", { class: "line muted", dir: "auto", title: r.line }, r.line),
        ),
      ),
    ),
  );
}

// ---------------------------------------------------------------------------------------------- items

function shown(): Item[] {
  const { items } = snap!.state;
  const words = search.trim().toLowerCase();
  const found = new Set(snap!.state.found);
  return items.filter((i) => {
    if (words && !`${i.id} ${i.title}`.toLowerCase().includes(words)) return false;
    if (filter.status === "all") return true;
    if (filter.status === "new") return found.has(i.id);
    // a box's count: set-aside items aren't in it
    if (filter.step) return i.status !== "aside" && i.steps[filter.step]?.status === filter.status;
    if (filter.status === "unfinished") return i.status !== "done" && i.status !== "aside";
    return i.status === filter.status;
  });
}

function renderItems(): void {
  const el = $("items");
  const p = snap!.project;
  const list = shown();
  const asideCount = snap!.state.items.filter((i) => i.status === "aside").length;
  // the search field keeps its focus and caret across live redraws: built once, then reused
  let field = el.querySelector<HTMLInputElement>("input[type=search]");
  if (!field) {
    field = h("input", {
      type: "search",
      placeholder: S.search,
      "data-key": "search",
      oninput: (e: Event) => {
        search = (e.target as HTMLInputElement).value;
        renderItems();
      },
    }) as HTMLInputElement;
  }
  const clear = () => setFilter({ status: "all", step: null });
  const head = h(
    "div",
    { class: "items-head" },
    h(
      "div",
      { class: "filters" },
      Object.entries(S.filters).map(([k, label]) =>
        h(
          "button",
          {
            class: `filter ${filter.status === k && !filter.step ? "on" : ""}`,
            onclick: () => setFilter({ status: k, step: null }),
          },
          label,
          k === "aside" ? h("span", { class: "count" }, ` ${asideCount}`) : null,
        ),
      ),
      filter.step
        ? h(
            "button",
            { class: "filter on", onclick: clear },
            `${p.steps.find((s) => s.id === filter.step)?.label}: ${S.status[filter.status]}`,
            icon("x", "sm"),
          )
        : null,
      filter.status === "new"
        ? h(
            "button",
            { class: "filter on", onclick: clear },
            S.foundFilter(p.before.find((b) => b.newItems)?.label ?? S.find, snap!.state.found.length),
            icon("x", "sm"),
          )
        : null,
    ),
    field,
    dockControl(),
  );
  const rows = list.slice(0, 500).map((i) =>
    h(
      "div",
      {
        class: `row ${openItem === i.id ? "open" : ""} ${i.status === "aside" ? "is-aside" : ""}`,
        // reachable with Tab, opened with Enter or Space, like a button
        tabindex: 0,
        "data-key": `row:${i.id}`,
        "aria-current": openItem === i.id ? "true" : null,
        onclick: (e: Event) => {
          if ((e.target as Element).closest("input")) return;
          showItem(i.id);
        },
        onkeydown: (e: Event) => {
          const k = (e as KeyboardEvent).key;
          if ((k !== "Enter" && k !== " ") || (e.target as Element).closest("input")) return;
          e.preventDefault();
          showItem(i.id);
        },
      },
      h("input", {
        type: "checkbox",
        checked: selected.has(i.id),
        "aria-label": i.id,
        "data-key": `tick:${i.id}`,
        onchange: (e: Event) => {
          if ((e.target as HTMLInputElement).checked) selected.add(i.id);
          else selected.delete(i.id);
          if (!selected.size && asking === "selection") asking = null;
          renderItems(); // the header's "Run the N selected"
        },
      }),
      h(
        "span",
        { class: "dots" },
        p.steps.map((s) =>
          h("span", {
            class: `dot s-${i.steps[s.id].status}`,
            title: `${s.label}: ${S.status[i.steps[s.id].status]}`,
          }),
        ),
      ),
      h(
        "span",
        { class: "name" },
        h("span", { class: "title", dir: "auto" }, i.title || i.id),
        i.title ? h("span", { class: "id" }, i.id) : null,
      ),
      h(
        "span",
        { class: "where" },
        i.status === "done" || i.status === "aside"
          ? pill(i.status)
          : [pill(i.status), " ", p.steps.find((s) => s.id === i.at)?.label ?? ""],
        i.status === "aside"
          ? i.aside?.reason
            ? h("span", { class: "note", dir: "auto", title: i.aside.reason }, ` ${i.aside.reason}`)
            : null
          : i.note
            ? h("span", { class: "note", dir: "auto" }, ` ${i.note}`)
            : null,
      ),
      h("span", { class: "when muted" }, i.touched ? S.ago(Date.now() - i.touched) : ""),
    ),
  );
  // the list is drawn anew with each snapshot: what had the focus in it gets it back (found by its data-key)
  const focused = el.contains(document.activeElement)
    ? ((document.activeElement as HTMLElement).dataset.key ?? null)
    : null;
  put(
    el,
    head,
    h(
      "div",
      { class: "list-head muted" },
      `${list.length} ${noun(list.length)}`,
      list.length
        ? h(
            "button",
            {
              class: "link",
              onclick: () => {
                for (const i of list) selected.add(i.id);
                renderItems();
              },
            },
            S.selectAll,
          )
        : null,
      selected.size ? selectionButtons() : runShownButton(list),
    ),
    h("div", { class: "list" }, rows.length ? rows : h("p", { class: "muted" }, S.none)),
  );
  if (focused && !el.contains(document.activeElement))
    el.querySelector<HTMLElement>(`[data-key="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
}

/** Once items are ticked: run exactly those (each from where it stopped), set them aside, or clear the ticks. */
function selectionButtons(): HTMLElement[] {
  const p = snap!.project;
  const n = selected.size;
  if (asking === "selection") return [h("span", { class: "run-shown" }, asideForm(S.setAsideN(n, noun(n))))];
  return [
    h("button", { class: "link", onclick: () => (selected.clear(), renderItems()) }, S.clearSelection),
    h(
      "span",
      { class: "run-shown" },
      h(
        "button",
        { class: "small", title: S.setAsideHelp, onclick: () => askAside("selection") },
        S.setAside,
      ),
      " ",
      h(
        "button",
        {
          class: "small primary",
          disabled: !p.trusted || !!itemsRun(),
          title: p.trusted ? S.runShownHelp(noun(2)) : S.trustFirst,
          onclick: () => {
            if (n > 10 && !confirm(S.runShownConfirm(n, noun(n), null))) return;
            void runItems([...selected]);
          },
        },
        S.runSelected(n, noun(n)),
      ),
    ),
  ];
}

/**
 * With a filter on, a button runs exactly the items shown: from the step the filter is about (the counts on a
 * box), else each from where it stopped. As many at a time as the setting says; a big batch asks first. Not
 * for the set-aside ones: running those is a deliberate choice, made by ticking them.
 */
function runShownButton(list: Item[]): HTMLElement | null {
  if (!snap || !list.length || filter.status === "all" || filter.status === "aside") return null;
  const p = snap.project;
  const from = filter.step ?? undefined;
  const stepLabel = p.steps.find((s) => s.id === from)?.label ?? null;
  const n = list.length;
  return h(
    "button",
    {
      class: "small primary run-shown",
      disabled: !p.trusted || !!itemsRun(),
      title: p.trusted ? S.runShownHelp(noun(2)) : S.trustFirst,
      onclick: () => {
        if (n > 10 && !confirm(S.runShownConfirm(n, noun(n), stepLabel))) return;
        void runItems(
          list.map((i) => i.id),
          from,
        );
      },
    },
    S.runShown(n, noun(n), stepLabel),
  );
}

/** Shows this item in the inspector, from the top (keeping its log open if one is). */
function showItem(id: string): void {
  const opening = panelOpening();
  const changed = openItem !== id;
  const stepLog = live?.item === null;
  editing = null;
  if (changed) {
    openItem = id;
    openViews.clear();
    if (live && live.item !== id) closeLive(false);
    if (asking && asking !== "selection" && asking.item !== id) asking = null;
  }
  openItemTouched = "";
  renderItems();
  if (stepLog) renderDiagram(); // its box's Log no longer shows open
  void renderDetail().then(() => panelOpened(opening, changed));
}

// ---------------------------------------------------------------------------------------------- inspector

/**
 * The inspector: a panel on the right, the window's height below the title bar, that narrows the content
 * instead of covering it (on a narrow window it takes the whole width, with "← Back"). It shows whatever was
 * clicked last (an item, a step's log, Live from the run bar) from its top, and stays open until Close or
 * Escape. The focus goes into it when it opens and back to what opened it when it closes: that element is
 * found again by its data-key, since the list and the boxes are drawn anew meanwhile.
 */
let returnKey: string | null = null;

/** Before something is shown in the inspector: whether it is opening now (and what to give the focus back to). */
function panelOpening(): boolean {
  const panel = $("detail");
  const a = document.activeElement as HTMLElement | null;
  if (a && !panel.contains(a)) returnKey = a.closest<HTMLElement>("[data-key]")?.dataset.key ?? returnKey;
  const opening = panel.hidden !== false; // hidden, or "until-found"
  if (opening) landFlyers(); // the content is about to narrow (or, on a narrow window, go)
  return opening;
}

/** Once drawn: something new starts at the top, and a panel that just opened takes the focus. */
function panelOpened(opening: boolean, fresh: boolean): void {
  const panel = $("detail");
  if (panel.hidden) return;
  if (fresh) $("lowerpane").scrollTop = 0;
  if (opening) panel.focus({ preventScroll: true });
}

/** Close, ← Back, Escape: the content gets the whole width back, and the focus goes back where it was. */
function closePanel(): void {
  const panel = $("detail");
  const hadFocus = panel.contains(document.activeElement) || document.activeElement === document.body;
  const stepLog = live?.item === null;
  landFlyers(); // the content is about to widen
  openItem = null;
  const wasEditing = editing !== null;
  editing = null;
  editorKey = "";
  openViews.clear();
  if (asking && asking !== "selection") asking = null;
  closeLive(false);
  renderItems();
  if (stepLog || wasEditing) renderDiagram();
  void renderDetail();
  if (hadFocus) {
    const back = returnKey
      ? document.querySelector<HTMLElement>(`#content [data-key="${CSS.escape(returnKey)}"]`)
      : null;
    (back ?? $("content")).focus();
  }
  returnKey = null;
}

/** The inspector's heading: "← Back" (a narrow window, where it covers the content) or Close. */
function panelHead(...title: Child[]): HTMLElement {
  return h(
    "div",
    { class: "detail-head" },
    h("button", { class: "link back", onclick: closePanel }, icon("back", "sm"), S.backToList),
    h("div", { class: "grow" }, title),
    dockControl(),
  );
}

/** Draws the inspector's content; if the focus was in it, it stays in it (the old elements are gone). */
function putPanel(el: HTMLElement, ...children: (Child | Child[])[]): void {
  const had = el.contains(document.activeElement);
  put(el, ...children);
  if (had && !el.contains(document.activeElement)) el.focus({ preventScroll: true });
}

/**
 * The inspector's content: a block's page (renderEditor) or an item's trail. A once block's log is on its
 * page; an item step's log opens inline in the trail, under that step.
 */
async function renderDetail(): Promise<void> {
  const el = $("detail");
  if (snap && editing) return renderEditor();
  if (!snap || !openItem) {
    el.hidden = true;
    return;
  }
  const item = snap.state.items.find((i) => i.id === openItem);
  // the trail is fetched again only when the item changed (or it was just opened)
  const touched = item
    ? `${item.touched}:${item.status}:${item.at}:${item.aside?.t}:${Object.values(item.steps)
        .map((s) => s.status)
        .join()}`
    : "none";
  if (touched === openItemTouched && !el.hidden) return;
  openItemTouched = touched;
  const p = snap.project;
  const trail = await api<Trail>(`/api/item?${q(p.dir)}&id=${encodeURIComponent(openItem)}`).catch(
    () => null,
  );
  if (!trail || trail.id !== openItem || !snap) return;
  const busy = !p.trusted || !!itemsRun();
  el.hidden = false;
  putPanel(
    el,
    panelHead(
      h("h2", { dir: "auto" }, trail.title || trail.id),
      h("div", { class: "id" }, trail.id, " ", pill(trail.status)),
    ),
    trail.aside
      ? h(
          "div",
          { class: "what-now aside-row" },
          h(
            "div",
            { class: "grow" },
            h("div", { dir: "auto" }, trail.aside.reason || h("span", { class: "muted" }, S.noReason)),
            h(
              "div",
              { class: "muted small-text" },
              S.asideBy(stepLabel(trail.aside.by), S.ago(Date.now() - trail.aside.t)),
            ),
          ),
          h("button", { class: "small", onclick: () => void bringBack(trail.id) }, S.bringBack),
        )
      : null,
    trail.steps.map((s) => {
      const step = p.steps.find((x) => x.id === s.id)!;
      const st = s.state;
      // where it stopped (failed, or waiting): what can be done about it, right there
      const stuck =
        !trail.aside &&
        item?.at === s.id &&
        (st?.status === "failed" || st?.status === "waiting") &&
        (trail.status === "failed" || trail.status === "waiting");
      return h(
        "div",
        { class: "step", "data-step": s.id },
        h(
          "div",
          { class: "step-head" },
          h("b", {}, step.label),
          st ? pill(st.status) : null,
          h(
            "span",
            { class: "muted" },
            st?.at ? S.ago(Date.now() - st.at) : "",
            st?.ms ? ` · ${S.took(st.ms)}` : "",
            st?.retryAfter && st.status === "waiting" ? ` · ${S.retryAfter(st.retryAfter)}` : "",
          ),
          st?.note ? h("span", { class: "note", dir: "auto" }, st.note) : null,
          h("span", { class: "grow" }),
          h(
            "button",
            { class: "small", disabled: busy, onclick: () => void runItems([trail.id], s.id) },
            S.runFromHere,
          ),
          h(
            "button",
            { class: "small", disabled: busy, onclick: () => void runItems([trail.id], undefined, s.id) },
            S.runOnly,
          ),
          st?.status === "running" && st.runId
            ? h(
                "button",
                { class: "small primary", onclick: () => openLog(st.runId!, trail.id, s.id, true) },
                S.live,
              )
            : null,
        ),
        st?.error && st.status !== "done" ? h("pre", { class: "error", dir: "auto" }, st.error) : null,
        stuck ? whatNow(trail.id, step, st) : null,
        live?.item === trail.id && live.step === s.id ? live.el : null,
        s.outputs.map((o) => {
          const key = `out:${s.id}:${o.extra ? "x" : ""}${o.index}`;
          return h(
            "div",
            { class: "output" },
            h(
              "button",
              {
                class: "link",
                disabled: o.size === null,
                onclick: () =>
                  void toggleView(
                    key,
                    `/api/file?${q(p.dir)}&id=${encodeURIComponent(trail.id)}&step=${s.id}&${o.extra ? "extra" : "output"}=${o.index}`,
                  ),
              },
              `${S.outputs}: ${o.label}`,
            ),
            h(
              "span",
              { class: "muted" },
              o.size === null ? ` ${S.notWritten}` : ` ${o.file} · ${kb(o.size)}`,
            ),
            viewer(key, o.file),
          );
        }),
        s.attempts.length
          ? h(
              "details",
              { class: "attempts" },
              h("summary", {}, `${S.attempts} (${s.attempts.length})`),
              s.attempts.map((a) => {
                return h(
                  "div",
                  { class: "attempt" },
                  pill(a.event === "skipped" ? "todo" : (a.event as Status)),
                  h(
                    "span",
                    { class: "muted" },
                    ` ${new Date(a.t).toLocaleString()}${a.ms ? ` · ${S.took(a.ms)}` : ""}${a.by === "timer" ? ` · ${S.byOf(a.by, a.t)}` : ""} `,
                  ),
                  h(
                    "button",
                    { class: "link", onclick: () => openLog(a.runId, trail.id, s.id, false, false, a.t) },
                    S.log,
                  ),
                );
              }),
            )
          : null,
      );
    }),
  );
  placeLive();
}

/** A step's label, from its id (item steps, end steps, the source). */
function stepLabel(id: string): string {
  if (!snap) return id;
  return (
    [...snap.project.before, ...snap.project.steps, ...snap.project.after].find((s) => s.id === id)?.label ??
    id
  );
}

/**
 * Under the step where an item stopped: run it again (from where a retry starts: retryFrom), set it aside
 * (with an optional reason, asked inline), or read the log of the attempt that stopped.
 */
function whatNow(id: string, step: Snapshot["project"]["steps"][number], st: StepState): HTMLElement {
  const p = snap!.project;
  const from = st.status === "failed" && step.retryFrom ? step.retryFrom : step.id;
  const fromLabel = stepLabel(from);
  const askingHere = !!asking && asking !== "selection" && asking.item === id;
  return h(
    "div",
    { class: "what-now" },
    h("span", { class: "muted" }, S.whatNow),
    h(
      "button",
      {
        class: "small primary",
        disabled: !p.trusted || !!itemsRun(),
        title: from !== step.id ? S.runAgainFromHelp(step.label, fromLabel) : undefined,
        onclick: () => void runItems([id], from),
      },
      from !== step.id ? S.runAgainFrom(fromLabel) : S.runFromHere,
    ),
    askingHere
      ? asideForm(S.setAside)
      : h(
          "button",
          { class: "small", title: S.setAsideHelp, onclick: () => askAside({ item: id }) },
          S.setAside,
        ),
    st.runId
      ? h("button", { class: "link", onclick: () => openLog(st.runId!, id, step.id, false) }, S.log)
      : null,
  );
}

/** The panel for a step that runs once (the source, an end step): its log, and its whole error. */
function kb(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : `${Math.round(bytes / 1024)} KB`;
}

/** An open output, pretty-printed when it is JSON. */
function viewer(key: string, name: string): HTMLElement | null {
  const v = openViews.get(key);
  if (!v) return null;
  let text = v.text ?? "";
  if (name.endsWith(".json")) {
    try {
      text = JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      /* several JSON lines, or cut short: show as it is */
    }
  }
  return h(
    "div",
    { class: "viewer" },
    v.truncated ? h("p", { class: "muted" }, S.truncated(512)) : null,
    h("pre", { dir: "auto" }, text),
  );
}

async function toggleView(key: string, url: string): Promise<void> {
  if (openViews.has(key)) openViews.delete(key);
  else
    openViews.set(key, await api<TextReply>(url).catch(() => ({ text: null, size: null, truncated: false })));
  openItemTouched = "";
  await renderDetail();
}

// ---------------------------------------------------------------------------------------------- a step's log

/**
 * A step's output, inline in the panel under its step: following it while it runs (only the new bytes, every
 * 0.7 s, like `tail -f`), or the whole log of a finished attempt. It reads like a terminal: a carriage return
 * rewrites the line (progress counters), colour codes are dropped, and it stays at the bottom unless you
 * scroll up to read. Its element is built once and moved into each new drawing of the panel, so a redraw
 * keeps what was read and where.
 */
type Live = {
  runId: string;
  item: string | null;
  step: string;
  follow: boolean;
  /** When that attempt ended (a log opened from the attempts list), for its heading. */
  t: number | null;
  next: number;
  lines: string[];
  cur: string;
  cr: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  token: number;
  el: HTMLElement;
  pre: HTMLElement;
  /** At the bottom (follows new lines), else where the reader scrolled to. */
  stick: boolean;
  /** Its first lines were dropped (more than LIVE_LINES). */
  cut: boolean;
  scroll: number;
};
let live: Live | null = null;
/** Lines kept: the end of a long log is what matters while following it. */
const LIVE_LINES = 5000;
// eslint-disable-next-line no-control-regex -- terminal colour and title codes some tools print
const ESCAPES = /\u001b\[[0-9;?]*[A-Za-z]|\u001b\][^\u0007]*\u0007/g;

/**
 * Opens a step's log in the inspector: under its step in the item's trail, or (no item) as the inspector's
 * view. In a trail, the same log again closes it; a step's own log view stays (Close closes it). `reveal`
 * scrolls the inspector to it (Live from the run bar).
 */
function openLog(
  runId: string,
  item: string | null,
  step: string,
  follow: boolean,
  reveal = false,
  t: number | null = null,
): void {
  if (item === null) return openBlockLog(step, runId, follow);
  if (live && live.runId === runId && live.item === item && live.step === step && !reveal) {
    if (item) closeLive();
    return;
  }
  const opening = panelOpening();
  const fresh = item === null || openItem !== item;
  closeLive(false);
  editing = null;
  const l = newLive(runId, item, step, follow, t);
  live = l;
  renderLive();
  if (item) {
    if (openItem !== item) {
      openItem = item;
      openViews.clear();
    }
    renderItems(); // its row shows open
  } else {
    openItem = null;
    renderItems();
    renderDiagram(); // the box's Log shows open
  }
  openItemTouched = "";
  void renderDetail().then(() => {
    panelOpened(opening, fresh);
    if (live === l && item) l.el.scrollIntoView({ block: "nearest", behavior: reveal ? "smooth" : "auto" });
  });
  void pull(l.token);
}

/** A log to show (openLog, showTry): empty until pull() brings its text. */
function newLive(runId: string, item: string | null, step: string, follow: boolean, t: number | null): Live {
  const pre = h("pre", { dir: "auto" });
  const l: Live = {
    runId,
    item,
    step,
    follow,
    t,
    next: 0,
    lines: [],
    cur: "",
    cr: false,
    timer: null,
    token: Math.random(),
    el: h("div", { class: "log" }, h("div", { class: "log-head" }), pre),
    pre,
    stick: true,
    scroll: 0,
    cut: false,
  };
  pre.addEventListener("scroll", () => {
    if (!pre.isConnected) return;
    l.stick = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 30;
    l.scroll = pre.scrollTop;
  });
  return l;
}

/** Closes the open log (and redraws the panel without it, unless something else is drawn right after). */
function closeLive(redraw = true): void {
  if (live?.timer) clearTimeout(live.timer);
  const was = live;
  live = null;
  if (!redraw || !was || !snap) return;
  if (was.item === null) renderDiagram();
  openItemTouched = "";
  void renderDetail();
}

/** After the inspector was drawn again: its log back where the reader left it (moving an element resets its scroll). */
function placeLive(): void {
  const l = live;
  if (!l?.pre.isConnected) return;
  l.pre.scrollTop = l.stick ? l.pre.scrollHeight : l.scroll;
}

/** Still running? (from the latest snapshot: its run still going, and this item's step in it) */
function liveRunning(l: Live): boolean {
  const run = snap?.state.runs.find((r) => r.runId === l.runId);
  return !!run && run.running.some((r) => r.step === l.step && (r.item ?? null) === l.item);
}

async function pull(token: number): Promise<void> {
  const l = live;
  if (!l || l.token !== token || !snap) return;
  const wasRunning = liveRunning(l);
  const url = `/api/log?${q(snap.project.dir)}&run=${l.runId}&step=${l.step}${l.item ? `&id=${encodeURIComponent(l.item)}` : ""}&from=${l.next}`;
  const r = await api<{ text: string; next: number }>(url).catch(() => null);
  if (live !== l || l.token !== token) return; // closed or replaced meanwhile
  if (r) {
    feed(l, r.text);
    const more = r.next > l.next && r.text.length >= 200_000; // a big log: the rest comes right away
    l.next = r.next;
    renderLive();
    if (more) return void pull(token);
  }
  if (!l.follow) return;
  // it ended: one more read after the end (the last lines), then stop following
  if (!wasRunning) {
    l.follow = false;
    renderLive();
    return;
  }
  l.timer = setTimeout(() => void pull(token), 700);
}

/** The log as shown (its last LIVE_LINES lines when it is longer) to the clipboard. */
async function copyLog(l: Live): Promise<void> {
  const text = l.lines.join("\n") + (l.cur ? `\n${l.cur}` : "");
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // no clipboard access: the old way, through a selection
    const area = h("textarea", { style: "position:fixed;opacity:0" }) as HTMLTextAreaElement;
    area.value = text;
    document.body.append(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    if (!ok) return toast(S.copyFailed);
  }
  toast(l.cut ? S.copiedLast(l.lines.length) : S.copied);
}

function feed(l: Live, text: string): void {
  for (const ch of text.replace(ESCAPES, "")) {
    if (ch === "\r") {
      l.cr = true;
    } else if (ch === "\n") {
      l.lines.push(l.cur);
      l.cur = "";
      l.cr = false;
    } else {
      if (l.cr) l.cur = ""; // a lone carriage return: the line is written again (a progress counter)
      l.cr = false;
      l.cur += ch;
    }
  }
  if (l.lines.length > LIVE_LINES) {
    l.lines.splice(0, l.lines.length - LIVE_LINES);
    l.cut = true;
  }
}

/** The log's heading and text, updated in place (wherever the panel put it). */
function renderLive(): void {
  const l = live;
  if (!l) return;
  put(
    l.el.querySelector(".log-head")!,
    h("b", {}, l.t ? S.logOf(l.t) : S.log),
    l.follow ? pill("running") : null,
    h("span", { class: "muted" }, l.follow ? S.following : S.wholeLog),
    h("span", { class: "grow" }),
    h(
      "button",
      { class: "link copy", title: S.copyLogHelp, onclick: () => void copyLog(l) },
      icon("copy", "sm"),
      S.copy,
    ),
    // in an item's trail: closes just the log (a step's own log view has its Close at the top)
    l.item
      ? h(
          "button",
          { class: "link", "aria-label": S.close, title: S.close, onclick: () => closeLive() },
          icon("x", "sm"),
        )
      : null,
  );
  l.pre.textContent = l.lines.join("\n") + (l.cur ? `\n${l.cur}` : "") || S.noOutput;
  if (l.stick && l.pre.isConnected) l.pre.scrollTop = l.pre.scrollHeight;
}
