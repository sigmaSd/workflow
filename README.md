# Workflow

A desktop app that shows a project's pipeline live and lets you drive it: where every item stands, what each
step produced, what failed and why, and buttons to find new items, run, retry, redo from any step, or stop.

A project describes its pipeline in a `workflow.json` at its root: how items are found, the steps (each a
command run once per item, with the file it leaves behind when done), the steps run once afterwards (build,
publish), and the settings shown on the diagram (model, how many at once…). Everything is in
[docs/design.md](docs/design.md); `~/dev/islamqa/workflow.json` is a full example.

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

From a terminal or a timer (same runs, same log, visible in the window):

```sh
node app/cli.ts status ~/dev/islamqa
node app/cli.ts run ~/dev/islamqa --new          # find new items, take them through the pipeline
node app/cli.ts run ~/dev/islamqa --failed       # retry what failed or waited
```

## Develop

`vp lint`, `vp test` (the pre-commit hook formats). Packaging, updates and releases aren't set up yet.
