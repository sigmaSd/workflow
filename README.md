# Workflow

A desktop app that shows a project's pipeline live and lets you drive it: where every item stands, what each
step produced, what failed and why, and buttons to start it, retry, redo from any step, or stop.

A project describes its pipeline in a `workflow.json` at its root: the blocks run once before the items
(looking for new ones, updating a tool), the steps each item goes through (each a command, with the file it
leaves behind when done), the blocks run once afterwards (build, publish), and the settings shown on the
boxes (model, how many at once…). Everything is in [docs/design.md](docs/design.md);
`~/dev/islamqa/workflow.json` is a full example.

## Building a workflow in the window

The window has two panes: the flow, left to right, and the list beside it on the right (or below it: the two
small buttons at the list's top right; drag the bar between them to share the room). What you click opens in the
list's place, with "Back to the list".

Switch to **Edit** (top right, beside Locked). A **＋** on the arrow between two blocks adds one there: type
its name and command, Enter. Inside the "For each item" loop it is a step for each item; outside it, a block
run once, before or after the items. Click a block to change the rest (its done file, retry, whether it runs
for each item or once, Try it on one item); drag it to another line to move it; its bin deletes it, with
Undo. Each change is saved to `workflow.json` at once, its comments kept. A folder with no `workflow.json`
gets one with **Create a workflow here**.

The first time a project is opened, Workflow lists its commands and asks before running any of them (again
whenever `workflow.json` changes).

## Run it

```sh
vp install
vp run dev                      # build, then the app (your real data)
```

In the desktop menu, always the latest code: `vp run install-dev` once. Each launch rebuilds the checkout
(a second or two; a failed build starts the last good one, see `~/.local/state/workflow-dev-build.log`).

Trying things without touching your data: `WORKFLOW_DATA=~/dev/tmp/workflow-scratch` before the command. Live
page edits in a browser tab: `vp dev`, then open the address it prints.

## On a schedule

The clock button next to Start runs Start on its own at a time you choose (23:30 every day at first, or on some days),
with the window closed too, and at the next start-up if the computer was off then. A notification says how
it went: new items, what failed and where, what is waiting, and whether it built and published. A project
must be trusted first, since its commands then run with nobody watching.

It is a systemd user timer (Linux): Workflow writes `~/.config/systemd/user/workflow-<name>.service` and
`.timer`, and removes them when you turn it off. Its journal: `journalctl --user -u workflow-<name>`;
`systemctl --user list-timers` shows when it runs next. The timer runs this checkout's command line with the
`node` on Workflow's PATH: moving the checkout means saving the schedule again.

## From a terminal

The same runs and the same log, visible in the window:

```sh
node app/cli.ts status ~/dev/islamqa
node app/cli.ts run ~/dev/islamqa                # start: new and unfinished items, then the end steps
node app/cli.ts run ~/dev/islamqa --failed       # retry what failed or waited
node app/cli.ts run ~/dev/islamqa --notify       # and a desktop notification at the end (what the timer runs)
```

Exit codes: 0 done, 1 something failed, 2 bad arguments or workflow.json, 3 a run was already going
(with `--notify`: a "skipped" notification and 0).

## Develop

`vp lint`, `vp test` (the pre-commit hook formats). Packaging, updates and releases aren't set up yet.
