// The window's page: the version in the top bar (the window's title bar: only the app's name and version),
// then the pipeline view (workflow.ts) fills the main area.

import "./desktop.ts";
import { startWorkflow } from "./workflow.ts";

const version = document.querySelector<HTMLElement>("#version")!;

async function hello() {
  try {
    const res = await fetch("/api/hello");
    const body = (await res.json()) as { ok?: boolean; version?: string; error?: string };
    if (!res.ok) throw new Error(body.error ?? res.statusText);
    version.textContent = body.version ?? "";
  } catch (e) {
    version.textContent = "";
    console.error(`Workflow's server didn't answer: ${(e as Error).message}`);
  }
}

hello();
startWorkflow().catch((e: unknown) => console.error(e));
