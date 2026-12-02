// Imported first by every test file: tests must never read or write the real data (~/.local/share/workflow,
// src/paths.ts), even when run on their own. ES modules run their imports in order, so this executes before
// src/paths.ts reads the variable.

import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const tmp = fileURLToPath(new URL("../node_modules/.cache/workflow-tests/", import.meta.url));
// one data folder per test worker: test files run side by side, and one deleting a file mustn't pull it from
// under another
process.env.WORKFLOW_DATA = `${tmp}data-${process.env.VITEST_POOL_ID ?? 0}`;
mkdirSync(process.env.WORKFLOW_DATA, { recursive: true });
