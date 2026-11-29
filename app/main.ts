// The server on its own, serving the built page, for a normal browser tab: `node app/main.ts` (or the packed
// `node dist/app/server.mjs`) after `vp build`; it prints the link to open (with this launch's key). No
// Electron, so no folder dialog (src/shell.ts noShell). On 127.0.0.1:8787, or WORKFLOW_PORT. The desktop app
// runs the same server inside Electron (shell/electron/main.ts); development has `vp dev` (app/dev.ts).

import { entryAddress, start } from "./server.ts";

await start(Number(process.env.WORKFLOW_PORT ?? 8787));
console.log(`Workflow: ${entryAddress()}`);
