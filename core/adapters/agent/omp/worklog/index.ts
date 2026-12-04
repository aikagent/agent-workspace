/**
 * Worklog for agent-workspace: asks the agent to end each final reply with one status line that the agents board
 * reads. Loaded with `omp -e` by role launches and by the Main loader `<root>/.omp/extensions/worklog.ts`;
 * active only when workspace.yml has `worklog: on`.
 */
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const WORKLOG_LINE =
  "End every final reply of a turn with one last line, exactly: status: done|waiting|working · next: <one sentence>. " +
  "done = the requested work is finished; waiting = blocked on the user (a decision, an approval, a message to send); " +
  "working = you still have steps of your own. Write nothing after that line.";

export const addWorklog = (systemPrompt: string[]): string[] => [...systemPrompt, WORKLOG_LINE];

// this file is core/adapters/agent/omp/worklog/index.ts: the workspace root is five levels up
const root = () => (process.env.AGENT_WORKSPACE_ROOT ? resolve(process.env.AGENT_WORKSPACE_ROOT) : resolve(import.meta.dir, "../../../../.."));

function worklogOn(dir: string): boolean {
  const file = join(dir, "workspace.yml");
  if (!existsSync(file)) return false;
  try {
    const v = (Bun.YAML.parse(readFileSync(file, "utf8")) as { worklog?: unknown } | null)?.worklog;
    return v === "on" || v === true;
  } catch {
    return false;
  }
}

export default function worklog(pi: ExtensionAPI): void {
  if (!worklogOn(root())) return;
  pi.on("before_agent_start", (event: { reason?: string; systemPrompt: string[] }) =>
    event.reason === "revive" ? undefined : { systemPrompt: addWorklog(event.systemPrompt) },
  );
}
