- Don't format code (no `vp check --fix`, no `vp fmt`): the pre-commit hook does it. Check with `vp lint` and `vp test`.
- What the app is and why: docs/design.md. The stack: the user's node-ts-stack and electron-app-stack skills (the
  server in Electron's main process, the smaller-app variant).
- Layout: `src/` the core (no Electron, no UI: config, state, runner, the API in `src/api.ts`, the guard),
  `app/server.ts` the server (guard → `/api/*` to `src/api.ts` → the built page), `app/ui/` the page,
  `shell/electron/` all the Electron code, `tests/`.
- Run it: `vp run dev` (build, pack, start Electron with `--dev`: prints a link that opens the page in a browser).
  `electron .` runs the packed `dist/app/electron.mjs`: after a change, `vp build && vp pack`, or the window runs
  old code. Page only, live edits: `vp dev` (no Electron: the folder dialog answers null).
- Never run `electron .` on the real data while trying things: `WORKFLOW_DATA=~/dev/tmp/workflow-scratch` (it moves
  Electron's userData too), plus `--no-window` when no window is needed.
- Trying the schedule (src/schedule.ts) writes real systemd user units, all named `workflow-*`: only on a
  throwaway project, turn it off afterwards, and check `systemctl --user list-timers --all`. The tests use a
  fake systemctl and a temp folder.
- Not done yet (docs/design.md): packaging, updates and releases — no electron-builder/electron-updater,
  `shell/electron/builder.yml`, `updates.ts`, release workflow or release notes until the app is installed.
  `vp run dist` only builds and packs for now. Before the first release: the electron-app-stack checklist,
  and hand-written release notes per version (docs/releases/).
