// The window's API: every /api/* request, once the guard (src/guard.ts, in app/server.ts) let it through.
// Web-standard Request in, Response out; undefined: no such route (the server answers 404).
// The routes themselves are in src/routes.ts; here they get the app's data folder, version, folder picker and
// file opener, and the user's systemd for the projects' schedules (src/schedule.ts).

import { DATA_DIR } from "./paths.ts";
import { createRoutes } from "./routes.ts";
import { Scheduler } from "./schedule.ts";
import { appUpdate, appVersion, installUpdate, openPath, pickFolder } from "./shell.ts";

const routes = createRoutes({
  dataDir: DATA_DIR,
  get version() {
    return appVersion(); // read at each call: the shell sets it after this module loads
  },
  pickFolder,
  openPath,
  update: appUpdate,
  installUpdate,
  scheduler: new Scheduler(),
});

export function handle(request: Request): Promise<Response | undefined> {
  return routes(request);
}
