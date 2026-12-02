// A sample project for screenshots (README, release notes, the blog): a podcast's notes site, its episodes
// going fetch → transcribe → summarize → check, then build → publish. Its steps are small shell scripts that
// pretend (a few seconds each, nothing downloaded); some episodes end up done, one failed, one waiting, and the
// newest still to do. Linux and macOS (sh).
//   node tools/sample-project.ts <folder>     writes <folder>/podcast-notes and runs it once with the CLI
// Then open <folder>/podcast-notes in Workflow (a scratch WORKFLOW_DATA: tools/screenshots.ts says how).

import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const EPISODES: [string, string][] = [
  ["ep-118", "Why small teams ship faster"],
  ["ep-119", "A year of self-hosting"],
  ["ep-120", "The quiet art of code review"],
  ["ep-121", "Interview: building a bakery's website"],
  ["ep-122", "Backups you have actually tested"],
  ["ep-123", "Keyboards, again"],
  ["ep-124", "What we got wrong about microservices"],
  ["ep-125", "Listener questions #12"],
  ["ep-126", "Writing docs people read"],
  ["ep-127", "Live from the meetup"],
  ["ep-128", "Local-first apps"],
  ["ep-129", "The tools we stopped using"],
];
/** Later: these come in on the second look (the run in the screenshot), still to do. */
const NEW_EPISODES: [string, string][] = [
  ["ep-130", "Burnout and side projects"],
  ["ep-131", "Year in review"],
];

const WORKFLOW = {
  name: "podcast-notes",
  item: {
    noun: ["episode", "episodes"],
    title: [{ file: "work/{id}/meta.json", field: "title" }],
  },
  before: [
    {
      id: "find",
      label: "New episodes",
      hint: "from the podcast's feed",
      run: "sh pipeline/find.sh",
      newItems: true,
      about: "Reads the podcast's feed and prints the episodes that aren't on the site yet.",
    },
  ],
  steps: [
    {
      id: "fetch",
      label: "Fetch",
      hint: "audio + details",
      run: "sh pipeline/fetch.sh {id}",
      done: "work/{id}/meta.json",
      atATime: 2,
      about: "Downloads the episode's audio and its details (title, date, length).",
      outputs: [{ label: "Details", file: "work/{id}/meta.json" }],
    },
    {
      id: "transcribe",
      label: "Transcribe",
      hint: "speech to text",
      run: "sh pipeline/transcribe.sh {id}",
      done: "text/{id}.txt",
      atATime: 1,
      about: "Turns the audio into a transcript, with a time on every line.",
      outputs: [{ label: "Transcript", file: "text/{id}.txt" }],
    },
    {
      id: "summarize",
      label: "Summarize",
      hint: "show notes, by a model",
      run: "sh pipeline/summarize.sh {id}",
      done: "notes/{id}.md",
      atATime: 2,
      about: "Asks a model for the show notes: a summary, the topics with their times, the links mentioned.",
      outputs: [{ label: "Show notes", file: "notes/{id}.md" }],
    },
    {
      id: "check",
      label: "Check",
      hint: "links and times",
      run: "sh pipeline/check.sh {id}",
      done: "site/content/{id}.md",
      retryFrom: "summarize",
      about:
        "Checks the notes before they reach the site: every time exists in the transcript, every link works.",
    },
  ],
  after: [
    { id: "build", label: "Build", hint: "the site", run: "sh pipeline/build.sh" },
    { id: "publish", label: "Publish", hint: "to the web host", run: "sh pipeline/publish.sh", on: false },
  ],
  settings: [
    {
      id: "model",
      label: "Model",
      step: "summarize",
      choices: [
        { label: "Claude", env: { NOTES_MODEL: "claude" } },
        { label: "Local (llama.cpp)", env: { NOTES_MODEL: "local" } },
      ],
    },
  ],
};

/** The scripts: sleep a little, print progress, write the done file last. NOTES lets a step report a note. */
const SCRIPTS: Record<string, string> = {
  "find.sh": `sleep 1
cat feed.tsv 2>/dev/null
`,
  "fetch.sh": `id=$1
mkdir -p work/$id audio
sleep \${SAMPLE_PAUSE:-0}
# the newest live's audio isn't up yet: try again later (75 = waiting)
if [ "$id" = ep-129 ]; then echo "The recording isn't published yet"; exit 75; fi
title=$(grep "^$id	" feed.tsv | cut -f2)
mins=$(( 38 + $(echo $id | tr -dc 0-9) % 27 ))
echo "audio: $mins min" > audio/$id.txt
printf '{"title": "%s", "minutes": %s}\\n' "$title" "$mins" > work/$id/meta.json
[ -n "$WORKFLOW_EVENTS" ] && printf '{"type":"note","text":"%s min"}\\n' "$mins" >> "$WORKFLOW_EVENTS"
true
`,
  "transcribe.sh": `id=$1
mkdir -p text
n=\${SAMPLE_STEPS:-3}
for i in $(seq 1 $n); do echo "transcribing $id: $((i * 100 / n))/100"; sleep \${SAMPLE_PAUSE:-0}; done
echo "[00:00] Welcome to the show." > text/$id.txt
true
`,
  "summarize.sh": `id=$1
mkdir -p notes
sleep \${SAMPLE_PAUSE:-0}
echo "asking $NOTES_MODEL for the show notes of $id"
if [ "$id" = ep-124 ]; then
  echo "The model's answer had no topics: it cut off after the summary." >&2
  exit 1
fi
t=$(( 6 + $(echo $id | tr -dc 0-9) % 9 ))
printf '# %s\\n\\n%s topics\\n' "$id" "$t" > notes/$id.md
[ -n "$WORKFLOW_EVENTS" ] && printf '{"type":"note","text":"%s topics"}\\n' "$t" >> "$WORKFLOW_EVENTS"
true
`,
  "check.sh": `id=$1
mkdir -p site/content
cp notes/$id.md site/content/$id.md
`,
  "build.sh": `mkdir -p site/public
for i in 1 2 3; do echo "pages: $((i * 4))/12"; sleep \${SAMPLE_PAUSE:-0}; done
touch site/public/index.html
`,
  "publish.sh": `echo "uploading site/public"; sleep 1
`,
};

const feed = (list: [string, string][]) => list.map(([id, title]) => `${id}\t${title}\n`).join("");

if (import.meta.main) {
  const [out] = process.argv.slice(2);
  if (!out) {
    console.error("usage: node tools/sample-project.ts <folder>");
    process.exit(2);
  }
  const dir = join(out, "podcast-notes");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, "pipeline"), { recursive: true });
  writeFileSync(join(dir, "workflow.json"), `${JSON.stringify(WORKFLOW, null, 2)}\n`);
  for (const [name, text] of Object.entries(SCRIPTS)) {
    writeFileSync(join(dir, "pipeline", name), text);
    chmodSync(join(dir, "pipeline", name), 0o755);
  }
  writeFileSync(join(dir, "feed.tsv"), feed(EPISODES));
  // one run from the command line, as a terminal or the schedule would: everything it can do
  const cli = fileURLToPath(new URL("../app/cli.ts", import.meta.url));
  const r = spawnSync(process.execPath, [cli, "run", dir], {
    encoding: "utf8",
    env: { ...process.env, SAMPLE_PAUSE: "0", SAMPLE_STEPS: "1", NOTES_MODEL: "claude" },
  });
  process.stdout.write(r.stdout);
  process.stderr.write(r.stderr);
  // then the feed has two more: the next Start finds them
  writeFileSync(join(dir, "feed.tsv"), feed([...EPISODES, ...NEW_EPISODES]));
  console.log(dir);
}
