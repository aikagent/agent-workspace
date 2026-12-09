/**
 * The agents board's collector: everything the board needs that Tern's agent list does not give. Read-only; prints one JSON object.
 *   bun collect.ts --root <workspace> [--state <dir>]
 * `--state` (default ~/.agent-workspace/dashboard) holds config.json (absolute omp/tern paths written by ./setup dashboard on),
 * the session-head cache and the unpacked omp agent definitions. Nothing is ever written inside the plugin folder.
 */
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { cached, openCache, saveCache } from "./lib/headcache";
import { dupes, parseLsof, parsePs, roleKeyOf, sessionOf } from "./lib/panes";
import { readRegistry } from "./lib/registry";
import { parseSession, type SessionInfo } from "./lib/session";
import { ls, readJson, scanSessions } from "./lib/sessions";
import { judgeOf } from "./lib/judge";
import type { Facts } from "./lib/worklog";

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
};
const HOME = process.env.HOME!;
const STATE = arg("state") ?? join(HOME, ".agent-workspace", "dashboard");
const config: { omp?: string; tern?: string } = (() => {
  try {
    return JSON.parse(readFileSync(join(STATE, "config.json"), "utf8"));
  } catch {
    return {};
  }
})();
const OMP = config.omp ?? "omp";
const TERN = config.tern ?? "tern";

const sh = (cmd: string, args: string[]) => spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 64 << 20 }).stdout ?? "";
const json = (s: string) => {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
};

const WS = arg("root");
if (!WS) throw new Error("--root <workspace> is required");
const SESSIONS = join(HOME, ".omp", "agent", "sessions");
const DELEG = join(HOME, ".agent-workspace", "delegation");
const now = Date.now();
const DAY0 = new Date().setHours(0, 0, 0, 0);

mkdirSync(STATE, { recursive: true, mode: 0o700 });

function read(file: string, from: "head" | "tail", bytes: number): string {
  const fd = openSync(file, "r");
  try {
    const size = statSync(file).size;
    const buf = Buffer.alloc(Math.min(bytes, size));
    readSync(fd, buf, 0, buf.length, from === "head" ? 0 : size - buf.length);
    return buf.toString("utf8");
  } finally {
    closeSync(fd);
  }
}
// session_init carries the whole system prompt and tool list before "agent"/"resolvedModel", so 64 KB misses most of them
// (median offset 120 KB, max seen 423 KB). Reading 512 KB of every file every 5 s was ~0.6 s; the cache makes it a stat per finished file.
const HEAD = 524288;
const cache = openCache<SessionInfo>(join(STATE, "heads.json"));
const infoOf = (file: string, mtimeMs: number) => cached(cache, file, mtimeMs, () => parseSession(read(file, "head", HEAD), read(file, "tail", 4096)));

const owners = parseLsof(sh("lsof", ["-Fpn", "+D", join(HOME, ".omp", "run", "session-owners")]));
const children = parsePs(sh("ps", ["-axo", "pid=,ppid="]));

const sessionDirs = new Map<string, string>();
for (const base of [SESSIONS, join(HOME, ".agent-workspace", "sessions")])
  for (const cwd of ls(base))
    for (const e of ls(join(base, cwd))) {
      const m = e.match(/_([0-9a-f-]{36})$/);
      if (m) sessionDirs.set(m[1], join(base, cwd, e));
    }

// changes.jsonl is the session's edit log, not a subagent.
const subagentFiles = (dir: string) => ls(dir).filter((f) => f.endsWith(".jsonl") && f !== "changes.jsonl");

function subagents(sid: string) {
  const dir = sessionDirs.get(sid);
  if (!dir) return [];
  return subagentFiles(dir)
    .flatMap((f) => {
      const file = join(dir, f);
      const st = statSync(file);
      const info = infoOf(file, st.mtimeMs);
      const running = !info.exited;
      if (!running && now - st.mtimeMs > 3 * 3600_000) return [];
      return [{ name: f.replace(/\.jsonl$/, ""), agent: info.agent, model: info.model, running, failed: info.failed, started: st.birthtimeMs, updated: st.mtimeMs, last: info.last }];
    })
    .sort((a, b) => a.started - b.started);
}

const panes: Record<string, { pid: number; session: string; tab: number; roleKey: string | null; activity?: number; subs: ReturnType<typeof subagents> }> = {};
const ternLs = json(sh(TERN, ["ls", "--json"])) ?? { sessions: [] };
for (const s of ternLs.sessions)
  for (const t of s.tabs)
    for (const b of t.blocks) {
      const fg = json(sh(TERN, ["process", String(b.id), "--json"]))?.foreground;
      if (!fg) continue;
      const hit = sessionOf(fg.pid, owners, children);
      if (!hit) continue;
      const [opid, sid] = hit;
      const dir = sessionDirs.get(sid);
      const parent = dir?.replace(/\/[^/]+$/, "");
      const main = parent ? ls(parent).find((f) => f.endsWith(`_${sid}.jsonl`)) : undefined;
      panes[b.id] = { pid: opid, session: sid, tab: t.number, roleKey: roleKeyOf(sh("ps", ["-o", "args=", "-p", String(opid)])), activity: main ? statSync(join(parent!, main)).mtimeMs : undefined, subs: subagents(sid) };
    }

const delegations = ls(join(DELEG, "requests"))
  .filter((f) => f.endsWith(".json"))
  .flatMap((f) => {
    // The mailbox writes temp-then-rename; a file can vanish between listing and reading it. Skip it this tick.
    try {
      const id = f.replace(/\.json$/, "");
      const req = json(readFileSync(join(DELEG, "requests", f), "utf8"));
      if (!req) return [];
      const resp = join(DELEG, "responses", `${id}.json`);
      const done = existsSync(resp);
      const status = done ? json(readFileSync(resp, "utf8"))?.status : (json(existsSync(join(DELEG, "status", f)) ? readFileSync(join(DELEG, "status", f), "utf8") : "")?.status ?? "requested");
      const at = statSync(done ? resp : join(DELEG, "requests", f)).mtimeMs;
      return [{ id, agentKey: req.agentKey, objective: String(req.objective ?? "").split("\n")[0], parentPane: req.parent?.ternPane, status, done, at, created: Date.parse(req.createdAt) || at }];
    } catch {
      return [];
    }
  });

const registry = readRegistry(join(WS, "agents"));

// Subagent types: every agent definition omp can spawn, and how sessions used them in the last 7 days.
const BUNDLED = join(STATE, "bundled-agents");
if (!existsSync(BUNDLED)) sh(OMP, ["agents", "unpack", "--dir", BUNDLED]);
const defDirs: [string, string][] = [[BUNDLED, "bundled"], [join(HOME, ".omp", "agent", "agents"), "user"], [join(WS, ".omp", "agents"), "workspace"]];
const pluginRoot = join(HOME, ".omp", "plugins", "node_modules");
for (const p of ls(pluginRoot)) defDirs.push([join(pluginRoot, p, "agents"), `plugin ${p}`]);
const agentDefs = defDirs.flatMap(([dir, source]) =>
  ls(dir)
    .filter((f) => f.endsWith(".md"))
    .map((f) => {
      const fm = readFileSync(join(dir, f), "utf8").match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "";
      const model = fm.match(/^model:\s*"?([^"\n]+)"?\s*$/m)?.[1] ?? fm.match(/^model:\s*\n\s+-\s*"?([^"\n]+)"?/m)?.[1];
      const desc = (json(fm.match(/^description:\s*(".*")\s*$/m)?.[1] ?? '""') || fm.match(/^description:\s*(.*)$/m)?.[1] || "") as string;
      return { name: fm.match(/^name:\s*(\S+)/m)?.[1] ?? f.replace(/\.md$/, ""), source, model: model?.replace(/^@/, "") ?? "default", description: desc.split(/(?<=\.)\s/)[0] };
    }),
);
const projOfDir = new Map(registry.map((r) => [r.cwd?.split("/").pop(), r.key.split("/")[1]]));
const usage = new Map<string, { runs: number; running: number; models: Set<string>; roles: Set<string>; projects: Set<string>; last: number }>();
for (const dir of sessionDirs.values())
  for (const f of subagentFiles(dir)) {
    const file = join(dir, f);
    const st = statSync(file);
    if (now - st.mtimeMs > 7 * 86400_000) continue;
    const info = infoOf(file, st.mtimeMs);
    if (!info.named) continue;
    const folder = info.cwd.split("/").pop() ?? "";
    const u = usage.get(info.named.agent) ?? { runs: 0, running: 0, models: new Set(), roles: new Set(), projects: new Set(), last: 0 };
    u.runs += 1;
    if (!info.exited) u.running += 1;
    if (info.named.role) u.roles.add(info.named.role);
    u.models.add(info.named.model);
    u.projects.add(projOfDir.get(folder) ?? folder);
    u.last = Math.max(u.last, st.mtimeMs);
    usage.set(info.named.agent, u);
  }
saveCache(cache, join(STATE, "heads.json"));

// The sessions view: every workspace session, open or closed. The board writes marks.json and classify.json.
const sessCache = openCache<Facts | null>(join(STATE, "sessions.json"));
const sessions = scanSessions({ home: HOME, root: WS, days: Number(arg("days")) || 7, now, cache: sessCache, marks: readJson(join(STATE, "marks.json"), {}), classify: readJson(join(STATE, "classify.json"), {}) });
saveCache(sessCache, join(STATE, "sessions.json"));
const paneOf = new Map(Object.entries(panes).map(([pane, p]) => [p.session, Number(pane)]));
for (const s of sessions) s.pane = paneOf.get(s.id);
const agentTypes = [...new Set([...agentDefs.map((d) => d.name), ...usage.keys()])]
  .map((name) => {
    const d = agentDefs.find((x) => x.name === name);
    const u = usage.get(name);
    return {
      name, source: d?.source ?? "built-in", model: d?.model ?? [...(u?.roles ?? [])][0] ?? "default", description: d?.description ?? "",
      runs: u?.runs ?? 0, running: u?.running ?? 0, models: [...(u?.models ?? [])], projects: [...(u?.projects ?? [])], last: u?.last,
    };
  })
  .sort((a, b) => b.running - a.running || b.runs - a.runs || a.name.localeCompare(b.name));

const routingFile = join(WS, "agents", "routing.json");
const r = existsSync(routingFile) ? json(readFileSync(routingFile, "utf8")) : undefined;
// The judge is an omp model role, not a routed one; read as Main sees it (the workspace root's effective config).
const judge = judgeOf(spawnSync(OMP, ["config", "list"], { cwd: WS, encoding: "utf8" }).stdout ?? "");
const routing = { on: !!r, short: r?.short ?? 95, week: r?.week ?? 80, roles: r?.roles ?? {}, judge };

const allSubs = Object.values(panes).flatMap((p) => p.subs);
const today = {
  delegationsDone: delegations.filter((d) => d.done && d.at >= DAY0).length,
  delegationsOpen: delegations.filter((d) => !d.done).length,
  delegationsStalled: delegations.filter((d) => d.at >= DAY0 && /stalled|agent_exited/.test(d.status ?? "")).length,
  subsDone: allSubs.filter((s) => !s.running && s.updated >= DAY0).length,
  subsRunning: allSubs.filter((s) => s.running).length,
  subsFailed: allSubs.filter((s) => s.failed && s.updated >= DAY0).length,
};

console.log(JSON.stringify({ now, root: WS, panes, dupes: dupes(Object.values(panes).map((p) => p.session)), delegations: delegations.filter((d) => !d.done || now - d.at < 3600_000), registry, agentTypes, routing, today, ompCount: owners.size, sessions }));
