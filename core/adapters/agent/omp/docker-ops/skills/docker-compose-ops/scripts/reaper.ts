/**
 * The docker-ops reaper (design: docs/specs/docker-ops-reaper.md): stops ephemeral local stacks no live omp process
 * claims any more. Decisions are pure (`plan`); `reap` gathers the facts, runs the commands when the engineer turned
 * the reaper on in budget.yml, and logs. Files live in ~/.agent-workspace/docker/: claims/, modes.yml, reaper.json, reaper.log.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type Mode = "keep" | "ephemeral";
export type Modes = Record<string, { mode: Mode; remove?: boolean }>;
export type KeepList = { projects: string[]; containers: string[] };
export type Claim = { pid: number; pidStart: string; cwd?: string; since?: number };
export type Running = { stack: string; containers: string[]; label?: string };
export type Action = { stack: string; kind: "stop" | "remove"; cmd: string[] };
export type PlanInput = {
  running: Running[];
  claims: Record<string, Claim[]>;
  modes: Modes;
  keep: KeepList;
  orphanedSince: Record<string, number>;
  now: number;
  graceMs: number;
  kubeContext: string;
  /** the context's server runs on this machine; namespaces of any other cluster are never touched */
  localContext?: boolean;
  startOf: (pid: number) => string | null;
};

export const dockerDir = (home = homedir()): string => join(home, ".agent-workspace", "docker");
const NEVER_NS: Record<string, true> = { "kube-system": true, "kube-public": true, "kube-node-lease": true, default: true };
const MODES: Record<string, Mode> = { keep: "keep", ephemeral: "ephemeral" };

/** Keep-list, then mode file, then the `aw.mode` label; anything else is unmarked. A kept project is never stopped. */
export function modeOf(stack: string, s: { modes: Modes; keep: KeepList; label?: string }): { mode: Mode | "unmarked"; remove: boolean } {
  if (s.keep.projects.includes(stack)) return { mode: "keep", remove: false };
  const m = s.modes[stack];
  if (m) return { mode: m.mode, remove: m.mode === "ephemeral" && m.remove === true };
  const label = MODES[s.label ?? ""];
  return label ? { mode: label, remove: false } : { mode: "unmarked", remove: false };
}

/** A claim is live while its process runs with the start time it was claimed with (a reused pid is not it). */
export const liveClaims = (claims: Claim[], startOf: (pid: number) => string | null): Claim[] => claims.filter((c) => startOf(c.pid) === c.pidStart);

function commandFor(r: Running, remove: boolean, keptContainers: string[], kubeContext: string): Action | null {
  if (r.stack.startsWith("ns/")) {
    const ns = r.stack.slice(3);
    if (!kubeContext || NEVER_NS[ns]) return null;
    if (remove && ns.startsWith("e2e-")) return { stack: r.stack, kind: "remove", cmd: ["kubectl", "--context", kubeContext, "delete", "namespace", ns] };
    return { stack: r.stack, kind: "stop", cmd: ["kubectl", "--context", kubeContext, "-n", ns, "scale", "deployment,statefulset", "--all", "--replicas=0"] };
  }
  if (r.stack.startsWith("ctr/")) return keptContainers.includes(r.stack.slice(4)) ? null : { stack: r.stack, kind: "stop", cmd: ["docker", "stop", r.stack.slice(4)] };
  const others = r.containers.filter((c) => !keptContainers.includes(c));
  if (others.length < r.containers.length) return others.length ? { stack: r.stack, kind: "stop", cmd: ["docker", "stop", ...others] } : null;
  return { stack: r.stack, kind: remove ? "remove" : "stop", cmd: ["docker", "compose", "-p", r.stack, remove ? "down" : "stop"] };
}

/** What to do now. A stack is acted on once it has had no live claim for the grace period; keep and unmarked never. */
export function plan(i: PlanInput): { actions: Action[]; unmarked: string[]; orphanedSince: Record<string, number> } {
  const actions: Action[] = [];
  const unmarked: string[] = [];
  const orphanedSince: Record<string, number> = {};
  for (const r of i.running) {
    if (r.stack.startsWith("ns/") && NEVER_NS[r.stack.slice(3)]) continue;
    const { mode, remove } = modeOf(r.stack, { modes: i.modes, keep: i.keep, label: r.label });
    if (mode === "unmarked") unmarked.push(r.stack);
    if (mode !== "ephemeral") continue;
    const claims = i.claims[r.stack] ?? [];
    if (liveClaims(claims, i.startOf).length) continue;
    // an orphan time from before the latest claim is stale: that claim's session used the stack since
    const lastClaim = Math.max(0, ...claims.map((c) => c.since ?? 0));
    const recorded = i.orphanedSince[r.stack];
    const since = recorded !== undefined && recorded >= lastClaim ? recorded : i.now;
    orphanedSince[r.stack] = since;
    if (i.now - since < i.graceMs) continue;
    if (r.stack.startsWith("ns/") && i.localContext === false) continue;
    const a = commandFor(r, remove, i.keep.containers, i.kubeContext);
    if (a) actions.push(a);
  }
  return { actions, unmarked, orphanedSince };
}

// ── files ────────────────────────────────────────────────────────────────────────────────────────────────────────────

const claimDir = (dir: string, stack: string) => join(dir, "claims", encodeURIComponent(stack));

export function claim(dir: string, stack: string, c: Claim): void {
  if (!stack.trim() || stack === "." || stack === "..") throw new Error(`not a stack name: "${stack}"`);
  mkdirSync(claimDir(dir, stack), { recursive: true, mode: 0o700 });
  const file = join(claimDir(dir, stack), `${c.pid}.json`);
  writeFileSync(`${file}.tmp`, JSON.stringify({ ...c, since: c.since ?? Date.now() }));
  renameSync(`${file}.tmp`, file); // a pass reading the folder never sees half a claim
}

const stackDirs = (dir: string): string[] => {
  const root = join(dir, "claims");
  return existsSync(root) ? readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name) : [];
};

/** Ends every claim of process `pid`: the file stays as a dead marker carrying the release time, so the grace period
 *  counts from now; the next pass removes it. */
export function release(dir: string, pid: number): void {
  for (const s of stackDirs(dir)) {
    const f = join(dir, "claims", s, `${pid}.json`);
    if (existsSync(f)) writeFileSync(f, JSON.stringify({ pid, pidStart: "released", since: Date.now() }));
  }
}

export function readClaims(dir: string): Record<string, Claim[]> {
  const out: Record<string, Claim[]> = {};
  for (const s of stackDirs(dir)) {
    const claims = readdirSync(join(dir, "claims", s))
      .filter((f) => f.endsWith(".json"))
      .flatMap((f) => {
        try {
          const c: Claim = JSON.parse(readFileSync(join(dir, "claims", s, f), "utf8"));
          return typeof c.pid === "number" && typeof c.pidStart === "string" ? [c] : [];
        } catch {
          return [];
        }
      });
    if (claims.length) out[decodeURIComponent(s)] = claims;
  }
  return out;
}

const readYaml = <T>(file: string, fallback: T): T => (existsSync(file) ? ((Bun.YAML.parse(readFileSync(file, "utf8")) as T | null) ?? fallback) : fallback);

/** modes.yml; `stack: keep` and `stack: { mode: keep }` both read, anything else is ignored. */
export function readModes(dir: string): Modes {
  const raw = readYaml<Record<string, unknown>>(join(dir, "modes.yml"), {});
  const out: Modes = {};
  for (const [k, v] of Object.entries(raw ?? {})) {
    const entry = typeof v === "string" ? { mode: v } : v && typeof v === "object" ? v : {};
    const mode = "mode" in entry ? MODES[String(entry.mode)] : undefined;
    if (mode) out[k] = "remove" in entry && entry.remove === true ? { mode, remove: true } : { mode };
  }
  return out;
}

export function setMode(dir: string, stack: string, mode: Mode): void {
  const modes = readModes(dir);
  modes[stack] = { ...modes[stack], mode };
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const body = Object.entries(modes)
    .map(([k, v]) => `${JSON.stringify(k)}: { mode: ${v.mode}${v.remove ? ", remove: true" : ""} }`)
    .join("\n");
  writeFileSync(join(dir, "modes.yml"), `# keep | ephemeral per stack, read by the docker-ops reaper; remove: true takes an ephemeral stack down instead of stopping it.\n# Rewritten by budget.ts mode: comments added here are not kept.\n${body}\n`);
}

// ── facts from the engine ────────────────────────────────────────────────────────────────────────────────────────────

// bounded: an engine that is down or hung must not hold the pass up
const sh = (cmd: string[], timeout = 15_000, env: Record<string, string | undefined> = process.env) => {
  const r = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe", timeout, env });
  return { ok: r.exitCode === 0, out: r.stdout.toString(), err: r.stderr.toString() };
};

/** Start time per running pid, in a fixed locale and zone so a claim compares equal whoever reads it. */
export function processStarts(pids: number[]): Record<number, string> {
  // macOS ps prints nothing at all when one pid in the list is out of range: such a pid cannot be running anyway
  const max = process.platform === "darwin" ? 99_999 : 4_194_304;
  const valid = pids.filter((p) => Number.isInteger(p) && p > 0 && p <= max);
  if (!valid.length) return {};
  const r = sh(["ps", "-o", "pid=,lstart=", "-p", valid.join(",")], 15_000, { ...process.env, LC_ALL: "C", LANG: "C", TZ: "UTC" });
  const out: Record<number, string> = {};
  for (const l of r.out.split("\n")) {
    const m = l.trim().match(/^(\d+)\s+(.+)$/);
    if (m) out[Number(m[1])] = m[2].trim();
  }
  return out;
}

export type KubeConfig = { clusters?: { name: string; cluster?: { server?: string } }[]; contexts?: { name: string; context?: { cluster?: string } }[] };

// shortcut: a cluster in a VM on a private IP (minikube's 192.168.49.2) is not counted as local, since it can't be told
// apart from a LAN server; such a user's namespaces are never reaped.
const LOCAL_HOSTS: Record<string, true> = { "127.0.0.1": true, localhost: true, "0.0.0.0": true, "[::1]": true, "kubernetes.docker.internal": true };

/** Contexts of a `kubectl config view -o json` whose cluster server runs on this machine. */
export function localContexts(kubeconfig: KubeConfig): string[] {
  const servers = new Map((kubeconfig.clusters ?? []).map((c) => [c.name, c.cluster?.server ?? ""]));
  return (kubeconfig.contexts ?? [])
    .filter((c) => {
      const server = servers.get(c.context?.cluster ?? "");
      return !!server && URL.canParse(server) && LOCAL_HOSTS[new URL(server).hostname] === true;
    })
    .map((c) => c.name);
}

/** Running stacks with their containers and `aw.mode` label (a namespace's label comes from the namespace); keep wins over ephemeral. */
export function runningStacks(kubeContext: string): Running[] {
  const ps = sh(["docker", "ps", "--format", '{{.Names}}\t{{.Label "com.docker.compose.project"}}\t{{.Label "io.kubernetes.pod.namespace"}}\t{{.Label "aw.mode"}}']);
  if (!ps.ok) return [];
  const nsLabels: Record<string, string> = {};
  if (kubeContext) {
    const ns = sh(["kubectl", "--context", kubeContext, "get", "namespaces", "-o", "json"]);
    if (ns.ok) {
      // kubectl's own NamespaceList JSON; only name and labels are read, each guarded below
      const list: { items?: { metadata?: { name?: string; labels?: Record<string, string> } }[] } = JSON.parse(ns.out);
      for (const n of list.items ?? []) if (n.metadata?.name) nsLabels[n.metadata.name] = n.metadata.labels?.["aw.mode"] ?? "";
    }
  }
  const stacks: Record<string, Running> = {};
  for (const line of ps.out.split("\n").filter(Boolean)) {
    const [name, project, ns, label] = line.split("\t");
    const stack = project || (ns ? `ns/${ns}` : `ctr/${name}`);
    const r = (stacks[stack] ??= { stack, containers: [], label: ns && !project ? nsLabels[ns] || undefined : undefined });
    r.containers.push(name);
    if (label === "keep" || (label && !r.label)) r.label = label;
  }
  return Object.values(stacks);
}

// ── the reap ─────────────────────────────────────────────────────────────────────────────────────────────────────────

type Settings = { enabled: boolean; graceMs: number; kubeContext: string };

export function settings(dir: string): Settings {
  const b = readYaml<{ kube_context?: string; reaper?: { enabled?: boolean; grace_minutes?: number } }>(join(dir, "budget.yml"), {});
  return { enabled: b.reaper?.enabled === true, graceMs: (b.reaper?.grace_minutes ?? 10) * 60_000, kubeContext: b.kube_context ?? "" };
}

export type LogEntry = { ts: number; stack: string; kind: Action["kind"]; cmd: string[]; done: boolean; error?: string; restore?: string[] };

/** Replica counts of a namespace, as the commands that bring them back. */
function restoreCommands(kubeContext: string, ns: string): string[] {
  const r = sh(["kubectl", "--context", kubeContext, "-n", ns, "get", "deployment,statefulset", "-o", "jsonpath={range .items[*]}{.kind}/{.metadata.name}={.spec.replicas}{'\\n'}{end}"]);
  return r.out
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [obj, n] = l.split("=");
      return `kubectl --context ${kubeContext} -n ${ns} scale ${obj.toLowerCase()} --replicas=${n}`;
    });
}

/** One pass: plan, run (only when enabled), log. Returns what it did or would do and the unmarked stacks. */
export function reap(dir = dockerDir(), now = Date.now()): { actions: LogEntry[]; unmarked: string[] } {
  const s = settings(dir);
  const statePath = join(dir, "reaper.json");
  const state = readYaml<{ orphanedSince?: Record<string, number> }>(statePath, {});
  // the keep-list may be a link; a missing or dangling one may have held a stack, so nothing is acted on
  const keepFile = join(dir, "keep.yml");
  const keepReadable = existsSync(keepFile);
  const keep = keepReadable ? readYaml<Partial<KeepList>>(keepFile, {}) : {};
  const claims = readClaims(dir);
  const starts = processStarts([...new Set(Object.values(claims).flat().map((c) => c.pid))]);
  let localContext = true;
  if (s.kubeContext) {
    const kc = sh(["kubectl", "config", "view", "-o", "json"]);
    localContext = kc.ok && localContexts(JSON.parse(kc.out || "{}")).includes(s.kubeContext);
  }
  const p = plan({
    running: runningStacks(s.kubeContext),
    claims,
    modes: readModes(dir),
    keep: { projects: keep.projects ?? [], containers: keep.containers ?? [] },
    orphanedSince: state.orphanedSince ?? {},
    now,
    graceMs: s.graceMs,
    kubeContext: s.kubeContext,
    localContext,
    startOf: (pid) => starts[pid] ?? null,
  });
  const act = s.enabled && keepReadable;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const kept = keep.containers ?? [];
  const entries = p.actions.map((input): LogEntry => {
    // `down` also removes stopped containers: one on the keep-list turns it into a stop
    const a =
      input.kind === "remove" && input.cmd[0] === "docker" && kept.length && sh(["docker", "ps", "-a", "--filter", `label=com.docker.compose.project=${input.stack}`, "--format", "{{.Names}}"]).out.split("\n").some((n) => kept.includes(n))
        ? { ...input, kind: "stop" as const, cmd: ["docker", "compose", "-p", input.stack, "stop"] }
        : input;
    if (!act) return { ts: now, ...a, done: false };
    const restore = a.kind === "stop" && a.stack.startsWith("ns/") ? restoreCommands(s.kubeContext, a.stack.slice(3)) : undefined;
    const r = sh(a.cmd, 120_000);
    return { ts: now, ...a, done: r.ok, ...(restore?.length ? { restore } : {}), ...(r.ok ? {} : { error: r.err.trim().slice(0, 300) || "timed out" }) };
  });
  // only what was run is logged; a "would" list is returned, not written on every pass
  if (act) for (const e of entries) appendFileSync(join(dir, "reaper.log"), `${JSON.stringify(e)}\n`);
  for (const e of entries) if (e.done) delete p.orphanedSince[e.stack];
  writeFileSync(statePath, JSON.stringify({ orphanedSince: p.orphanedSince }));
  // claims of processes that are gone serve nothing any more
  for (const [stack, cs] of Object.entries(claims)) for (const c of cs) if (starts[c.pid] !== c.pidStart) rmSync(join(claimDir(dir, stack), `${c.pid}.json`), { force: true });
  return { actions: entries, unmarked: p.unmarked };
}

/** Log entries newer than `since` (ms). */
export function logSince(dir: string, since: number): LogEntry[] {
  const file = join(dir, "reaper.log");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((l) => {
      try {
        const e: LogEntry = JSON.parse(l);
        return e.ts > since ? [e] : [];
      } catch {
        return [];
      }
    });
}
