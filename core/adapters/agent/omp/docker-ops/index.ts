/**
 * docker-ops for agent-workspace (loaded with `omp -e <this folder>` by every generated launch command, and by the
 * loaders `<root>/.omp/extensions/docker-ops.ts` and `~/.omp/agent/extensions/docker-ops.ts`).
 * omp picks up agents/ and skills/ from the folder; this module adds the reaper (docs/specs/docker-ops-reaper.md):
 * at session start a pass in a child process sweeps stacks whose claiming process is gone and the engineer is told
 * what it did; when the omp process exits, its claims are released and a detached pass runs after the grace period.
 */
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dockerDir, logSince, release, setMode, type LogEntry } from "./skills/docker-compose-ops/scripts/reaper";

const BUDGET = join(import.meta.dir, "skills", "docker-compose-ops", "scripts", "budget.ts");

type Ui = { notify?: (msg: string, level?: string) => void; select?: (title: string, options: string[]) => Promise<string | undefined> };
type Ctx = { hasUI?: boolean; ui?: Ui };
type Deps = { pass: (dir: string, ui: Ui) => Promise<void>; onExit: (fn: () => void) => void; once: Record<string, unknown> };

// several loaders may load this module (or a copy) into one process: omp hands every extension the same event object,
// so a handler that has seen the event lets it pass; the exit hook is set once per process
const KEY = Symbol.for("agent-workspace.docker-ops.reaper");
const shared = ((globalThis as Record<symbol, Record<string, unknown> | undefined>)[KEY] ??= {});

/** When the engineer was last told what the reaper did (shared by every session, so each stop is told once). */
function noticed(dir: string): number {
  try {
    const f = join(dir, "notice.json");
    return existsSync(f) ? Number(JSON.parse(readFileSync(f, "utf8")).ts) || 0 : 0;
  } catch {
    return 0;
  }
}

/** One pass in a child process (Docker can hang; omp must not), then one notice and a keep/ephemeral choice per unmarked stack. */
async function runPass(dir: string, ui: Ui): Promise<void> {
  const since = noticed(dir);
  const child = Bun.spawn(["bun", BUDGET, "reap", "--json"], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) return ui.notify?.(`docker-ops reaper: the pass failed: ${err.trim().split("\n").pop() ?? `exit ${code}`}`, "warning");
  const r: { actions: LogEntry[]; unmarked: string[] } = JSON.parse(out);
  writeFileSync(join(dir, "notice.json"), JSON.stringify({ ts: Date.now() }));
  const done = logSince(dir, since).filter((e) => e.done);
  if (done.length)
    ui.notify?.(
      `docker-ops stopped: ${done.map((e) => `${e.stack} at ${new Date(e.ts).toLocaleTimeString()}${e.restore?.length ? ` (restore: ${e.restore.join("; ")})` : ""}`).join(", ")}. Start again through docker-ops.`,
      "info",
    );
  const failed = r.actions.filter((a) => a.error);
  if (failed.length) ui.notify?.(`docker-ops could not stop ${failed.map((a) => `${a.stack} (${a.error})`).join(", ")}`, "warning");
  const pending = r.actions.filter((a) => !a.done && !a.error);
  if (pending.length) ui.notify?.(`docker-ops would stop ${pending.map((a) => a.stack).join(", ")}; the reaper is off or the keep-list is unreadable.`, "info");
  for (const stack of r.unmarked) {
    const pick = await ui.select?.(`Running stack ${stack} is not marked. When no session uses it any more:`, ["keep it running (keep)", "stop it (ephemeral)", "ask me later"]);
    if (pick?.startsWith("keep")) setMode(dir, stack, "keep");
    else if (pick?.startsWith("stop")) setMode(dir, stack, "ephemeral");
    else break;
  }
}

/** On exit: release this process's claims, then a detached pass that outlives omp and waits out the grace period
 *  (the child reads the grace itself, so a broken budget file never breaks omp's quit). */
function atExit(dir: string): void {
  try {
    release(dir, process.pid);
    spawn("bun", [BUDGET, "reap", "--after-grace"], { detached: true, stdio: "ignore" }).unref();
  } catch {
    // quitting omp must not fail on the reaper; the next session start sweeps instead
  }
}

export function register(pi: ExtensionAPI, deps: Deps = { pass: runPass, onExit: (fn) => process.once("exit", fn), once: shared }): void {
  const dir = dockerDir();
  const seen = (deps.once.events ??= new WeakSet<object>()) as WeakSet<object>;
  pi.on("session_start", (event: object, ctx: Ctx) => {
    if (ctx?.hasUI !== true || seen.has(event)) return; // subagents run in this process; only the root session reaps
    seen.add(event);
    if (!deps.once.exitHooked) {
      deps.once.exitHooked = true;
      deps.onExit(() => atExit(dir));
    }
    void deps.pass(dir, ctx.ui ?? {}).catch((e: unknown) => ctx.ui?.notify?.(`docker-ops reaper: ${e instanceof Error ? e.message : String(e)}`, "warning"));
  });
}

export default function dockerOps(pi: ExtensionAPI): void {
  register(pi);
}
