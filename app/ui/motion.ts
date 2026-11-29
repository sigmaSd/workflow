// Motion in the diagram, worked out by comparing each snapshot with the one before (workflow.ts calls
// `animateChanges` after drawing the new one): an item that moved on travels as a dot from its box to the
// next, one that failed or must wait drops out where it was, counts that changed flash. Calm by design: a
// few dots at once (items moving together travel as one, "+12"), half a second each, nothing when the system
// asks for less motion or the window is hidden. Pure DOM and the Web Animations API, no library.

type StepState = { status: string };
type Item = { id: string; title: string; status: string; steps: Record<string, StepState> };
type Snap = {
  project: { dir: string; steps: { id: string }[]; after: { id: string }[] };
  state: {
    items: Item[];
    counts: Record<string, Record<string, number>>;
    /** The runs going (an items run, a run of the end steps alone, or both): what each is running. */
    runs: { running: { item: string | null; step: string }[] }[];
  };
};

/** At most this many dots in flight at once: more would be noise, not information. */
const MAX_FLYERS = 8;
const FLIGHT_MS = 650;

const calm = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches || document.hidden;

/** Called after the new snapshot is drawn (the boxes are where they will stay). */
export function animateChanges(prev: Snap | null, next: Snap): void {
  if (!prev || prev.project.dir !== next.project.dir) return; // a project just opened: nothing moved
  flashCounts(prev, next);
  if (calm()) return;

  const stepIds = next.project.steps.map((s) => s.id);
  const runningNow = new Map<string, string>();
  for (const r of next.state.runs.flatMap((x) => x.running)) if (r.item) runningNow.set(r.item, r.step);
  const items = new Map(next.state.items.map((i) => [i.id, i]));

  // each item that was running somewhere before: where it went
  const moves = new Map<
    string,
    { from: string; to: string; kind: "on" | "out" | "wait"; titles: string[] }
  >();
  for (const r of prev.state.runs.flatMap((x) => x.running)) {
    if (!r.item || !stepIds.includes(r.step)) continue;
    const item = items.get(r.item);
    const now = runningNow.get(r.item);
    if (now === r.step || !item) continue; // still at it
    let to: string;
    let kind: "on" | "out" | "wait" = "on";
    if (now) to = now;
    else {
      const st = item.steps[r.step]?.status;
      if (st === "failed") [to, kind] = [r.step, "out"];
      else if (st === "waiting") [to, kind] = [r.step, "wait"];
      else {
        // done here: off to its next step not done, or to the steps at the end when none is left
        const nextStep = stepIds.find((id) => item.steps[id]?.status !== "done");
        to = nextStep ?? `after:${next.project.after[0]?.id ?? ""}`;
      }
    }
    const key = `${r.step}>${to}>${kind}`;
    const m = moves.get(key) ?? { from: r.step, to, kind, titles: [] };
    m.titles.push(item.title || item.id);
    moves.set(key, m);
  }

  let flying = document.querySelectorAll(".flyer").length;
  for (const m of moves.values()) {
    if (flying >= MAX_FLYERS) break;
    flying++;
    fly(m.from, m.to, m.kind, m.titles);
  }
}

function boxOf(id: string): Element | null {
  if (id.startsWith("after:"))
    return document.querySelector(`.box.after[data-after="${CSS.escape(id.slice(6))}"]`);
  return document.querySelector(`.box[data-step="${CSS.escape(id)}"]`);
}

/**
 * Whether a box is in sight in the content area (#content): not scrolled away, and not hidden behind the
 * inspector on a narrow window (the content isn't shown then: its boxes measure 0). The dots fly over the
 * whole window (position: fixed), so one for a box out of sight would cross the title bar or the inspector.
 */
function inSight(r: DOMRect): boolean {
  const view = document.getElementById("content")?.getBoundingClientRect();
  if (!view || !r.width || !r.height) return false;
  return r.bottom > view.top && r.top < view.bottom && r.right > view.left && r.left < view.right;
}

/** One dot (or one for several items, labelled with their number) from a box to another, or dropping out. */
function fly(from: string, to: string, kind: "on" | "out" | "wait", titles: string[]): void {
  const a = boxOf(from)?.getBoundingClientRect();
  const b = boxOf(to)?.getBoundingClientRect();
  if (!a || !b || !inSight(a) || !inSight(b)) return;
  const dot = document.createElement("div");
  dot.className = "flyer";
  dot.title = titles.slice(0, 5).join("\n") + (titles.length > 5 ? `\n+${titles.length - 5}` : "");
  if (kind !== "on")
    dot.style.setProperty("--c", kind === "out" ? "var(--danger, #d92d20)" : "var(--warn, #f79009)");
  dot.append(document.createElement("i"));
  if (titles.length > 1) dot.append(`+${titles.length}`);
  document.body.append(dot);

  const midY = (r: DOMRect) => r.top + r.height / 2 - 5;
  let frames: Keyframe[];
  if (kind !== "on") {
    // drops out of the box it was in, fading
    const x = a.right - 18;
    frames = [
      { transform: `translate(${x}px, ${midY(a)}px)`, opacity: 1 },
      { transform: `translate(${x}px, ${a.bottom - 6}px)`, opacity: 0 },
    ];
  } else if (b.top > a.bottom) {
    // to a box in a lane below (the diagram wraps to fit, or the steps at the end): along the line drawn
    // there, down from the box's bottom, along the gap under its lane, down into the other box's top
    const x1 = a.left + a.width / 2 - 5;
    const x2 = b.left + b.width / 2 - 5;
    const gap = a.bottom + Math.min(20, (b.top - a.bottom) / 2) - 5;
    const legs = [Math.max(0, gap - a.bottom), Math.abs(x2 - x1), Math.max(0, b.top - gap)];
    const total = legs[0] + legs[1] + legs[2] || 1;
    // the trip between leaving one box and entering the other, in proportion to each leg's length
    const at = (d: number) => 0.1 + (0.8 * d) / total;
    frames = [
      { transform: `translate(${x1}px, ${a.bottom - 6}px)`, opacity: 0.4 },
      { transform: `translate(${x1}px, ${a.bottom + 4}px)`, opacity: 1, offset: 0.1 },
      { transform: `translate(${x1}px, ${gap}px)`, offset: at(legs[0]) },
      { transform: `translate(${x2}px, ${gap}px)`, offset: at(legs[0] + legs[1]) },
      { transform: `translate(${x2}px, ${b.top - 4}px)`, opacity: 1, offset: 0.9 },
      { transform: `translate(${x2}px, ${b.top + 8}px)`, opacity: 0 },
    ];
  } else {
    // along the arrow: out of one box's right side into the next's left
    frames = [
      { transform: `translate(${a.right - 6}px, ${midY(a)}px)`, opacity: 0.4 },
      { transform: `translate(${a.right + 4}px, ${midY(a)}px)`, opacity: 1, offset: 0.15 },
      { transform: `translate(${b.left - 14}px, ${midY(b)}px)`, opacity: 1, offset: 0.85 },
      { transform: `translate(${b.left + 6}px, ${midY(b)}px)`, opacity: 0 },
    ];
  }
  dot
    .animate(frames, { duration: kind === "on" ? FLIGHT_MS : 900, easing: "cubic-bezier(.4,0,.2,1)" })
    .finished.catch(() => {})
    .finally(() => dot.remove());
}

/**
 * The content's layout changed under the dots in flight (the inspector opened or closed): they would finish
 * their trip between where the boxes were, so they go at once.
 */
export function landFlyers(): void {
  for (const dot of document.querySelectorAll(".flyer")) dot.remove();
}

/** The count chips whose number changed since the last snapshot light up once. */
function flashCounts(prev: Snap, next: Snap): void {
  for (const [step, counts] of Object.entries(next.state.counts))
    for (const [status, n] of Object.entries(counts))
      if (n > 0 && prev.state.counts[step]?.[status] !== n)
        document
          .querySelector(`.chip[data-count="${CSS.escape(`${step}:${status}`)}"]`)
          ?.classList.add("flash");
}
