// The window: a project's pipeline as a live diagram (counts per step), its items with a dot per step, and one
// item's trail (each step's status, attempts, log and outputs), plus the actions (find new, run, retry, stop)
// and the settings shown on the boxes. Data comes from the server's API (src/routes.ts); live updates arrive
// as Server-Sent Events, and every part is redrawn from the latest snapshot.

import { animateChanges } from "./motion.ts";
import { S } from "./strings.ts";

type Status = "done" | "stale" | "running" | "waiting" | "failed" | "todo";
type StepState = {
  status: Status;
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
    /** The source (the first box), when the workflow has one. */
    find: { label: string; hint: string; about: string } | null;
    steps: { id: string; label: string; hint: string; about: string; outputs: string[] }[];
    after: { id: string; label: string; hint: string; about: string }[];
    settings: Setting[];
    trusted: boolean;
    hash: string;
    commands: { key: string; label: string; run: string }[] | null;
    /** What changed since the user last trusted the project (null: never trusted, all commands are listed). */
    changes: { label: string; before: string | null; after: string | null }[] | null;
  };
  settings: {
    values: Record<string, string | number | boolean>;
    atATime: Record<string, number | null>;
    after: Record<string, boolean>;
  };
  state: {
    items: Item[];
    counts: Record<string, Record<Status, number>>;
    after: Record<string, StepState>;
    find: StepState;
    run: {
      runId: string;
      by: string;
      started: number;
      total: number;
      finished: number;
      queued: Record<string, number>;
      running: {
        item: string | null;
        step: string;
        line: string;
        progress: { done: number; total: number; label?: string } | null;
        note: string | null;
      }[];
    } | null;
  };
};
type Trail = {
  id: string;
  title: string;
  status: Status;
  steps: {
    id: string;
    state: StepState | null;
    attempts: {
      runId: string;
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

const ORDER: Status[] = ["failed", "waiting", "running", "stale", "todo", "done"];

let snap: Snapshot | null = null;
let source: EventSource | null = null;
let filter: { status: string; step: string | null } = { status: "all", step: null };
let search = "";
const selected = new Set<string>();
let openItem: string | null = null;
let openItemTouched = -1;
/** Which output/log viewers are open in the item panel, so a live redraw keeps them open. */
const openViews = new Map<string, TextReply>();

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

function toast(message: string): void {
  const t = h("div", { class: "toast", role: "status" }, message);
  document.body.append(t);
  setTimeout(() => t.remove(), 5000);
}

function fail(err: unknown): void {
  const e = err as Error & { data?: { problems?: string[] } };
  toast([e.message, ...(e.data?.problems ?? [])].join("\n"));
}

// ---------------------------------------------------------------------------------------------- start

export async function startWorkflow(): Promise<void> {
  put(
    $("app"),
    h("section", { id: "trust", class: "card trust", hidden: true }),
    h("section", { id: "diagram", class: "diagram" }),
    h("section", { id: "runbar", class: "runbar", hidden: true }),
    h(
      "div",
      { class: "split" },
      h("section", { id: "items", class: "items" }),
      h("aside", { id: "detail", class: "detail", hidden: true }),
    ),
  );
  document.body.append(h("section", { id: "live", class: "live", hidden: true }));
  renderBar();
  document.addEventListener("click", (e) => {
    if (!(e.target as Element).closest(".menu, [data-menu]")) closeMenus();
  });
  const { last } = await api<{ last: string | null }>("/api/projects");
  if (last) await open(last);
  else renderEmpty();
}

async function open(dir: string): Promise<void> {
  source?.close();
  snap = null;
  openItem = null;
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
    render();
    animateChanges(prev, next); // the boxes are drawn: now what moved between them can travel
  });
}

function renderEmpty(err?: unknown): void {
  snap = null;
  renderBar();
  const e = err as (Error & { data?: { problems?: string[] } }) | undefined;
  $("trust").hidden = true;
  $("runbar").hidden = true;
  $("detail").hidden = true;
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

async function pick(): Promise<void> {
  try {
    const r = await api<{ dir?: string; cancelled?: boolean }>("/api/projects/pick", {});
    if (r.dir) await open(r.dir);
  } catch (err) {
    renderEmpty(err);
  }
}

function render(): void {
  renderBar();
  renderTrust();
  renderDiagram();
  renderRunbar();
  renderItems();
  void renderDetail();
}

// ---------------------------------------------------------------------------------------------- top bar

function closeMenus(): void {
  for (const m of document.querySelectorAll(".menu")) m.remove();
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

function renderBar(): void {
  const bar = $("bar-actions");
  const p = snap?.project;
  const run = snap?.state.run;
  const canRun = !!p?.trusted && !run;
  put(
    bar,
    h(
      "button",
      {
        class: "project",
        "data-menu": true,
        onclick: async (e: Event) => {
          const anchor = e.currentTarget as HTMLElement;
          const { projects } = await api<{ projects: { dir: string; name: string }[] }>("/api/projects");
          menu(anchor, [
            ...projects.map((x): [string, () => void] => [`${x.name}  —  ${x.dir}`, () => void open(x.dir)]),
            null,
            [S.openProject, () => void pick()],
          ]);
        },
      },
      p ? p.name : S.openProject,
      " ▾",
    ),
    p
      ? h(
          "button",
          { class: "primary", disabled: !canRun, title: S.startHelp, onclick: () => void runItems("start") },
          S.start,
        )
      : null,
    run ? h("button", { class: "danger", onclick: stop }, S.stop) : null,
  );
}

async function runItems(
  items: string[] | "start" | "failed" | "unfinished",
  from?: string,
  only?: string,
): Promise<void> {
  if (!snap) return;
  try {
    const r = await api<{ runId?: string; busy?: unknown }>("/api/run", {
      dir: snap.project.dir,
      items,
      from,
      only,
    });
    if (r.busy) toast(S.busy);
  } catch (err) {
    fail(err);
  }
}

async function stop(): Promise<void> {
  if (snap) await api("/api/stop", { dir: snap.project.dir }).catch(fail);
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

/** A small ⓘ that shows a longer explanation in a popover: the boxes stay short, the details are a click away. */
function about(text: string | undefined, title: string): HTMLElement | null {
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
        closeMenus();
        if (open?.getAttribute("data-for") === title) return; // a second click closes it
        const r = anchor.getBoundingClientRect();
        const pop = h(
          "div",
          { class: "menu about-pop", "data-for": title, role: "dialog", style: "top:0;left:0" },
          h("b", {}, title),
          text.split(/\n{2,}/).map((para) => h("p", {}, para)),
        );
        document.body.append(pop);
        placeInside(pop, r);
      },
    },
    "ⓘ",
  );
}

/** "N at a time" on a step's box: how many items may be at that step at once (empty: no limit). */
function limitControl(step: string): HTMLElement {
  const p = snap!.project;
  const value = snap!.settings.atATime[step];
  return h(
    "label",
    { class: "setting", title: S.atATimeHelp },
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
    h("span", {}, S.atATime),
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
          onclick: () => {
            filter =
              filter.status === st && filter.step === step
                ? { status: "all", step: null }
                : { status: st, step };
            renderDiagram();
            renderItems();
          },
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
  const at = snap!.state.run?.running.filter((r) => r.step === step) ?? [];
  const one = at.length === 1 ? at[0].progress : null;
  return { busy: at.length > 0, progress: one ? one.done / one.total : null };
}

/** A busy box: its glow keeps its phase across redraws (a fresh element would restart the animation). */
function boxAttrs(cls: string, data: Record<string, string>, step: string): Attrs {
  const { busy } = busyAt(step);
  return {
    class: `${cls}${busy ? " busy" : ""}`,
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

/** The arrow into a step, with the pile of items of this run waiting their turn for it. */
function arrow(into: string): HTMLElement {
  const n = snap!.state.run?.queued[into] ?? 0;
  return h(
    "div",
    { class: "arrow", "data-into": into },
    h("span", { class: "arrow-glyph", "aria-hidden": "true" }, "→"),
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
}

function renderDiagram(): void {
  const { project: p, state, settings } = snap!;
  const free = p.settings.filter((s) => !s.step);
  const boxes: HTMLElement[] = [];
  if (p.find)
    boxes.push(
      h(
        "div",
        boxAttrs("box find", { step: "find" }, "find"),
        h(
          "div",
          { class: "box-head" },
          h("b", {}, p.find.label, about(p.find.about, p.find.label)),
          state.find.status !== "todo" ? pill(state.find.status) : null,
        ),
        p.find.hint ? h("div", { class: "hint" }, p.find.hint) : null,
        state.find.at ? h("div", { class: "hint" }, S.ago(Date.now() - state.find.at)) : null,
        free.map(settingControl),
      ),
      arrow(p.steps[0].id),
    );
  p.steps.forEach((s, i) => {
    boxes.push(
      h(
        "div",
        boxAttrs("box", { step: s.id }, s.id),
        h("div", { class: "box-head" }, h("b", {}, s.label, about(s.about, s.label))),
        !p.find && i === 0 && (state.run?.queued[s.id] ?? 0) > 0
          ? h("div", { class: "hint" }, S.waitingTurn(state.run!.queued[s.id], noun(state.run!.queued[s.id])))
          : null,
        s.hint ? h("div", { class: "hint" }, s.hint) : null,
        chips(s.id),
        p.settings.filter((x) => x.step === s.id).map(settingControl),
        limitControl(s.id),
        strip(s.id),
      ),
    );
    if (i < p.steps.length - 1) boxes.push(arrow(p.steps[i + 1].id));
  });
  const after = p.after.map((a) => {
    const st = state.after[a.id];
    return h(
      "div",
      boxAttrs(`box after ${settings.after[a.id] ? "" : "off"}`, { after: a.id }, a.id),
      strip(a.id),
      h(
        "div",
        { class: "box-head" },
        h("b", {}, a.label, about(a.about, a.label)),
        st.status !== "todo" ? pill(st.status) : null,
      ),
      a.hint ? h("div", { class: "hint" }, a.hint) : null,
      st.at ? h("div", { class: "hint" }, S.ago(Date.now() - st.at)) : null,
      st.status === "failed" && st.error ? h("pre", { class: "error small" }, st.error) : null,
      st.runId
        ? h(
            "button",
            { class: "link", onclick: () => openLive(st.runId!, null, a.id, st.status === "running") },
            S.log,
          )
        : null,
      h(
        "div",
        { class: "after-controls" },
        // on: it follows a run where items were finished; off: only when you press Run now
        h(
          "label",
          { class: "setting", title: S.afterSwitchHelp },
          h("input", {
            type: "checkbox",
            checked: settings.after[a.id],
            onchange: (e: Event) =>
              api("/api/settings", {
                dir: p.dir,
                key: `after.${a.id}`,
                value: (e.target as HTMLInputElement).checked,
              }).catch(fail),
          }),
          h("span", {}, settings.after[a.id] ? S.afterOn : S.afterOff),
        ),
        h(
          "button",
          {
            class: "small",
            disabled: !p.trusted || !!state.run,
            title: S.runNowHelp,
            onclick: () => void api("/api/run", { dir: p.dir, afterFrom: a.id }).catch(fail),
          },
          S.runNow,
        ),
      ),
    );
  });
  put(
    $("diagram"),
    h("div", { class: "diagram-head" }, h("h1", {}, p.name)),
    h("div", { class: "flow" }, boxes),
    after.length
      ? h(
          "div",
          { class: "flow then" },
          h("span", { class: "then-label" }, S.thenLabel, about(S.thenAbout(noun(2)), S.thenLabel)),
          after,
        )
      : null,
  );
}

// ---------------------------------------------------------------------------------------------- run bar

function renderRunbar(): void {
  const el = $("runbar");
  const run = snap!.state.run;
  el.hidden = !run;
  if (!run) return;
  const label = (r: { item: string | null; step: string }) => {
    const step =
      [...snap!.project.steps, ...snap!.project.after].find((s) => s.id === r.step)?.label ??
      (r.step === "find" ? (snap!.project.find?.label ?? r.step) : r.step);
    return r.item ? `${r.item} · ${step}` : step;
  };
  const pct = run.total ? Math.round((100 * run.finished) / run.total) : 0;
  put(
    el,
    h(
      "div",
      { class: "runbar-head" },
      h("b", {}, S.runningNow),
      h("span", { class: "muted" }, ` ${S.by[run.by] ?? ""} · ${S.ago(Date.now() - run.started)}`),
      h("span", { class: "grow" }),
      run.total
        ? h("span", {}, S.progress(run.finished, run.total, noun(run.total)))
        : h("span", {}, S.findingItems),
    ),
    h("div", { class: "progress" }, h("div", { style: `width:${pct}%` })),
    h(
      "div",
      { class: "now" },
      run.running.map((r) =>
        h(
          "div",
          { class: "now-row" },
          h("button", { class: "chip s-running", onclick: () => r.item && select(r.item) }, label(r)),
          h("button", { class: "link", onclick: () => openLive(run.runId, r.item, r.step, true) }, S.live),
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
  return items.filter((i) => {
    if (words && !`${i.id} ${i.title}`.toLowerCase().includes(words)) return false;
    if (filter.status === "all") return true;
    if (filter.step) return i.steps[filter.step]?.status === filter.status;
    if (filter.status === "unfinished") return i.status !== "done";
    return i.status === filter.status;
  });
}

function renderItems(): void {
  const el = $("items");
  const p = snap!.project;
  const list = shown();
  // the search field keeps its focus and caret across live redraws: built once, then reused
  let field = el.querySelector<HTMLInputElement>("input[type=search]");
  if (!field) {
    field = h("input", {
      type: "search",
      placeholder: S.search,
      oninput: (e: Event) => {
        search = (e.target as HTMLInputElement).value;
        renderItems();
      },
    }) as HTMLInputElement;
  }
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
            onclick: () => {
              filter = { status: k, step: null };
              renderDiagram();
              renderItems();
            },
          },
          label,
        ),
      ),
      filter.step
        ? h(
            "button",
            {
              class: "filter on",
              onclick: () => ((filter = { status: "all", step: null }), renderDiagram(), renderItems()),
            },
            `${p.steps.find((s) => s.id === filter.step)?.label}: ${S.status[filter.status]} ✕`,
          )
        : null,
    ),
    field,
  );
  const rows = list.slice(0, 500).map((i) =>
    h(
      "div",
      {
        class: `row ${openItem === i.id ? "open" : ""}`,
        onclick: (e: Event) => {
          if ((e.target as Element).closest("input")) return;
          select(i.id);
        },
      },
      h("input", {
        type: "checkbox",
        checked: selected.has(i.id),
        "aria-label": i.id,
        onchange: (e: Event) => {
          if ((e.target as HTMLInputElement).checked) selected.add(i.id);
          else selected.delete(i.id);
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
        i.status === "done"
          ? pill("done")
          : [pill(i.status), " ", p.steps.find((s) => s.id === i.at)?.label ?? ""],
        i.note ? h("span", { class: "note", dir: "auto" }, ` ${i.note}`) : null,
      ),
      h("span", { class: "when muted" }, i.touched ? S.ago(Date.now() - i.touched) : ""),
    ),
  );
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
                renderBar();
              },
            },
            S.selectAll,
          )
        : null,
      selected.size ? selectionButtons() : runShownButton(list),
    ),
    h("div", { class: "list" }, rows.length ? rows : h("p", { class: "muted" }, S.none)),
  );
}

/** Once items are ticked: run exactly those (each from where it stopped), or clear the ticks. */
function selectionButtons(): HTMLElement[] {
  const p = snap!.project;
  return [
    h("button", { class: "link", onclick: () => (selected.clear(), renderItems()) }, S.clearSelection),
    h(
      "button",
      {
        class: "small primary run-shown",
        disabled: !p.trusted || !!snap!.state.run,
        title: p.trusted ? S.runShownHelp(noun(2)) : S.trustFirst,
        onclick: () => {
          const n = selected.size;
          if (n > 10 && !confirm(S.runShownConfirm(n, noun(n), null))) return;
          void runItems([...selected]);
        },
      },
      S.runSelected(selected.size, noun(selected.size)),
    ),
  ];
}

/**
 * With a filter on, a button runs exactly the items shown: from the step the filter is about (the counts on a
 * box), else each from where it stopped. As many at a time as the setting says; a big batch asks first.
 */
function runShownButton(list: Item[]): HTMLElement | null {
  if (!snap || !list.length || filter.status === "all") return null;
  const p = snap.project;
  const from = filter.step ?? undefined;
  const stepLabel = p.steps.find((s) => s.id === from)?.label ?? null;
  const n = list.length;
  return h(
    "button",
    {
      class: "small primary run-shown",
      disabled: !p.trusted || !!snap.state.run,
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

function select(id: string): void {
  openItem = openItem === id ? null : id;
  openItemTouched = -1;
  openViews.clear();
  renderItems();
  void renderDetail();
}

// ---------------------------------------------------------------------------------------------- item panel

async function renderDetail(): Promise<void> {
  const el = $("detail");
  if (!openItem || !snap) {
    el.hidden = true;
    return;
  }
  const item = snap.state.items.find((i) => i.id === openItem);
  // the trail is fetched again only when the item changed (or it was just opened)
  const touched = item
    ? item.touched + Object.values(item.steps).filter((s) => s.status === "running").length
    : 0;
  if (touched === openItemTouched && !el.hidden) return;
  openItemTouched = touched;
  const p = snap.project;
  const trail = await api<Trail>(`/api/item?${q(p.dir)}&id=${encodeURIComponent(openItem)}`).catch(
    () => null,
  );
  if (!trail || trail.id !== openItem) return;
  el.hidden = false;
  put(
    el,
    h(
      "div",
      { class: "detail-head" },
      h(
        "div",
        {},
        h("h2", { dir: "auto" }, trail.title || trail.id),
        h("div", { class: "id" }, trail.id, " ", pill(trail.status)),
      ),
      h("button", { class: "link", onclick: () => select(openItem!) }, S.close),
    ),
    trail.steps.map((s) => {
      const step = p.steps.find((x) => x.id === s.id)!;
      const st = s.state;
      return h(
        "div",
        { class: "step" },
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
            {
              class: "small",
              disabled: !p.trusted || !!snap!.state.run,
              onclick: () => void runItems([trail.id], s.id),
            },
            S.runFromHere,
          ),
          h(
            "button",
            {
              class: "small",
              disabled: !p.trusted || !!snap!.state.run,
              onclick: () => void runItems([trail.id], undefined, s.id),
            },
            S.runOnly,
          ),
          st?.status === "running" && st.runId
            ? h(
                "button",
                { class: "small primary", onclick: () => openLive(st.runId!, trail.id, s.id, true) },
                S.live,
              )
            : null,
        ),
        st?.error && st.status !== "done" ? h("pre", { class: "error", dir: "auto" }, st.error) : null,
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
                    ` ${new Date(a.t).toLocaleString()}${a.ms ? ` · ${S.took(a.ms)}` : ""} `,
                  ),
                  h(
                    "button",
                    {
                      class: "link",
                      onclick: () => openLive(a.runId, trail.id, s.id, false),
                    },
                    S.log,
                  ),
                );
              }),
            )
          : null,
      );
    }),
  );
}

function kb(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : `${Math.round(bytes / 1024)} KB`;
}

/** An open output or log, pretty-printed when it is JSON. */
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
  openItemTouched = -1;
  await renderDetail();
}

// ---------------------------------------------------------------------------------------------- live view

/**
 * A step's output in a drawer at the bottom: following it while it runs (only the new bytes, every 0.7 s,
 * like `tail -f`), or the whole log of a finished attempt. It reads like a terminal: a carriage return
 * rewrites the line (progress counters), colour codes are dropped, and it stays at the bottom unless you
 * scroll up to read.
 */
type Live = {
  runId: string;
  item: string | null;
  step: string;
  follow: boolean;
  next: number;
  lines: string[];
  cur: string;
  cr: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  token: number;
};
let live: Live | null = null;
/** Lines kept in the drawer: the end of a long log is what matters while following it. */
const LIVE_LINES = 5000;
// eslint-disable-next-line no-control-regex -- terminal colour and title codes some tools print
const ESCAPES = /\u001b\[[0-9;?]*[A-Za-z]|\u001b\][^\u0007]*\u0007/g;

function openLive(runId: string, item: string | null, step: string, follow: boolean): void {
  closeLive();
  live = {
    runId,
    item,
    step,
    follow,
    next: 0,
    lines: [],
    cur: "",
    cr: false,
    timer: null,
    token: Math.random(),
  };
  document.body.classList.add("live-open");
  renderLive(true);
  void pull(live.token);
}

function closeLive(): void {
  if (live?.timer) clearTimeout(live.timer);
  live = null;
  document.body.classList.remove("live-open");
  $("live").hidden = true;
}

/** Still running? (from the latest snapshot: the run going on now, and this item's step in it) */
function liveRunning(l: Live): boolean {
  const run = snap?.state.run;
  return (
    !!run &&
    run.runId === l.runId &&
    run.running.some((r) => r.step === l.step && (r.item ?? null) === l.item)
  );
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
    renderLive(false);
    if (more) return void pull(token);
  }
  if (!l.follow) return;
  // it ended: one more read after the end (the last lines), then stop following
  if (!wasRunning) {
    l.follow = false;
    renderLive(false);
    return;
  }
  l.timer = setTimeout(() => void pull(token), 700);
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
  if (l.lines.length > LIVE_LINES) l.lines.splice(0, l.lines.length - LIVE_LINES);
}

function renderLive(fresh: boolean): void {
  const el = $("live");
  const l = live;
  if (!l || !snap) return;
  el.hidden = false;
  const step =
    [...snap.project.steps, ...snap.project.after].find((s) => s.id === l.step)?.label ??
    (l.step === "find" ? (snap.project.find?.label ?? l.step) : l.step);
  const outcome: Status | null = l.follow
    ? "running"
    : ((l.item
        ? snap.state.items.find((i) => i.id === l.item)?.steps[l.step]?.status
        : (snap.state.after[l.step] ?? snap.state.find)?.status) ?? null);
  let pre = el.querySelector("pre");
  const atBottom = !pre || pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 30;
  if (fresh || !pre) {
    pre = h("pre", { dir: "auto" }) as HTMLPreElement;
    put(el, h("div", { class: "live-head" }), pre);
  }
  put(
    el.querySelector(".live-head")!,
    h("b", {}, l.item ? `${l.item} · ${step}` : step),
    outcome ? pill(outcome) : null,
    h("span", { class: "muted" }, l.follow ? S.following : S.wholeLog),
    h("span", { class: "grow" }),
    h("button", { class: "link", onclick: closeLive }, S.close),
  );
  pre.textContent = l.lines.join("\n") + (l.cur ? `\n${l.cur}` : "") || S.noOutput;
  if (atBottom) pre.scrollTop = pre.scrollHeight;
}
