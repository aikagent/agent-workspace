import { accessSync, constants, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ternPluginLoaded } from "./delegation";
import type { Runner } from "./omp";
import { shq, type Check } from "./workspace";

/** The plugin's id in Tern (`plugin.toml`); differs from the throwaway spike's. */
export const DASHBOARD_ID = "agents-board";

/** Arguments of the one-time `tern` call that installs the agents board plugin. */
export const ternLinkArgs = (core: string): string[] => ["plugin", "link", join(core, "adapters", "terminal", "tern", "dashboard")];

/** The same call as a shell line to show the engineer; the path is quoted. */
export const ternLinkCommand = (core: string): string => `tern plugin link ${shq(ternLinkArgs(core)[2])}`;

export const ternUnlinkCommand = `tern plugin unlink ${DASHBOARD_ID}`;

/** Logs, the collector's cache and config.json. Never inside the plugin folder: Tern reloads a plugin when a file there changes. */
export const dashboardDir = (home: string): string => join(home, ".agent-workspace", "dashboard");
const configFile = (home: string) => join(dashboardDir(home), "config.json");

export interface DashboardConfig {
  bun: string;
  omp: string;
  tern: string;
}

export const dashboardEnabled = (home: string): boolean => existsSync(configFile(home));

/**
 * Turns the board on: records the absolute paths of bun (the one running this), omp and tern, because Tern.app's PATH has none of them.
 * The workspace root is not recorded; the plugin derives it from its own location.
 */
export function dashboardOn(home: string, bun: string, which: (name: string) => string | null | undefined): DashboardConfig {
  const omp = which("omp");
  const tern = which("tern");
  if (!omp) throw new Error("the agents board needs omp on PATH");
  if (!tern) throw new Error("the agents board needs Tern (tern on PATH)");
  const config = { bun, omp, tern };
  mkdirSync(dashboardDir(home), { recursive: true, mode: 0o700 });
  writeFileSync(configFile(home), JSON.stringify(config, null, 2));
  return config;
}

/** Turns the board off: the plugin then shows a "run ./setup dashboard on" notice. Logs and cache stay. */
export const dashboardOff = (home: string): void => rmSync(configFile(home), { force: true });

/** Checks for `verify` and `show`: recorded tools exist, Tern plugin loaded, runtime dir writable. */
export function dashboardChecks(root: string, core: string, home: string, run: Runner): Check[] {
  if (!dashboardEnabled(home)) return [{ check: "agents board off", ok: true }];
  let found = false;
  try {
    const c = JSON.parse(readFileSync(configFile(home), "utf8"));
    found = [c.bun, c.omp, c.tern].every((f) => typeof f === "string" && existsSync(f));
  } catch {}
  const dir = dashboardDir(home);
  let writable = false;
  try {
    accessSync(dir, constants.W_OK);
    writable = true;
  } catch {}
  return [
    { check: "agents board bun, omp and tern found", ok: found, detail: "run: ./setup dashboard on" },
    { check: `tern plugin ${DASHBOARD_ID} loaded`, ok: ternPluginLoaded(run, root, DASHBOARD_ID), detail: `run: ${ternLinkCommand(core)}` },
    { check: "agents board runtime dir writable", ok: writable, detail: dir },
  ];
}
