import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadWorkspace, roleAdd, saveWorkspace, worklogEnabled, worklogExtension, type Check } from "./workspace";

/** Sets (or clears) workspace.yml `worklog` and regenerates every agent so launch commands follow it. */
function apply(root: string, core: string, on: boolean): void {
  const ws = loadWorkspace(root);
  if (on) ws.worklog = "on";
  else delete ws.worklog;
  saveWorkspace(root, ws);
  for (const p of ws.projects) for (const r of p.roles) roleAdd(root, core, `${p.org}/${p.id}`, r);
}

export const worklogOn = (root: string, core: string): void => apply(root, core, true);
export const worklogOff = (root: string, core: string): void => apply(root, core, false);

/** Checks for `verify` and `show`: loader present and every agent launched with the extension. */
export function worklogChecks(root: string, core: string): Check[] {
  const ws = loadWorkspace(root);
  if (!worklogEnabled(ws)) return [{ check: "worklog off", ok: true }];
  const checks: Check[] = [{ check: "worklog loader present", ok: existsSync(join(root, ".omp", "extensions", "worklog.ts")), detail: ".omp/extensions/worklog.ts is missing" }];
  const ext = `-e '${worklogExtension(core)}'`;
  for (const p of ws.projects)
    for (const r of p.roles) {
      const file = join(root, "agents", p.org, p.id, r, "agent.yml");
      checks.push({ check: `agent ${p.org}/${p.id}/${r} launches with worklog`, ok: existsSync(file) && readFileSync(file, "utf8").includes(ext), detail: "run: ./setup worklog on" });
    }
  return checks;
}
