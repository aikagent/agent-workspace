#!/usr/bin/env bun
/**
 * Memory budget of the local container VM (read-only: runs only docker/kubectl reads).
 *   bun budget.ts status                    what runs, charged against the VM
 *   bun budget.ts check <stack>...          exit 1 when one of the stacks has no budget or they do not fit together
 *   bun budget.ts watch <stack> [s] [since] exit 1 when nothing of <stack> runs, it restarts within s seconds (default 60),
 *                                           or anything was OOM-killed since `since` (unix seconds taken before the start)
 *   bun budget.ts expired                   running stacks past their ttl_days, or with no budget
 * A stack is a compose project, `ns/<namespace>` or `ctr/<container>`; budgets live in ~/.agent-workspace/docker/budget.yml,
 * where a key may end in `*` (e.g. `ns/e2e-*`) for names that change every run.
 */
import { $ } from "bun";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type Budget = { reserve_mib: number; kube_context?: string; budgets: Record<string, { memory_mib: number; ttl_days?: number }> };
export type Usage = { unit: string; memMib: number };
type Row = { unit: string; charged: number; source: string };

const UNITS: Record<string, number> = { B: 1 / 1048576, KiB: 1 / 1024, kB: 1 / 1024, MiB: 1, MB: 1, GiB: 1024, GB: 1024 };

/** The used half of a `docker stats` MemUsage cell, e.g. "1.5GiB / 11.73GiB" → 1536. */
export function parseMib(cell: string): number {
  const m = cell.trim().match(/^([\d.]+)\s*([A-Za-z]+)/);
  return m ? Math.round(Number(m[1]) * (UNITS[m[2]] ?? 0)) : 0;
}

export function unitOf(name: string, composeProject: string, namespace: string): string {
  return composeProject || (namespace ? `ns/${namespace}` : `ctr/${name}`);
}

/** The stack's own entry, else the first `prefix*` entry that covers it. */
export function budgetFor(budget: Budget, unit: string) {
  return budget.budgets[unit] ?? Object.entries(budget.budgets).find(([k]) => k.endsWith("*") && unit.startsWith(k.slice(0, -1)))?.[1];
}

/** Charges every running stack but `targets` (at its budget, or its use when higher or unbudgeted) and checks `targets` fit together. */
export function admit(budget: Budget, vmMib: number, usage: Usage[], targets: string[] = []) {
  const used = new Map<string, number>();
  for (const u of usage) used.set(u.unit, (used.get(u.unit) ?? 0) + u.memMib);
  const rows: Row[] = [...used].filter(([unit]) => !targets.includes(unit)).map(([unit, mib]) => {
    const b = budgetFor(budget, unit)?.memory_mib;
    if (b === undefined) return { unit, charged: mib, source: "usage, no budget" };
    return mib > b ? { unit, charged: mib, source: `usage, over budget ${b}` } : { unit, charged: b, source: "budget" };
  });
  const committed = rows.reduce((s, r) => s + r.charged, 0);
  const capacity = vmMib - budget.reserve_mib;
  const missing = targets.filter((t) => !budgetFor(budget, t));
  if (missing.length) return { ok: false, reason: `${missing.join(", ")} has no budget: add it to budget.yml first`, rows, committed, need: 0, capacity };
  const need = targets.reduce((s, t) => s + budgetFor(budget, t)!.memory_mib, 0);
  const ok = committed + need <= capacity;
  const reason = ok ? "fits" : `${targets.join(" + ")} does not fit: ${committed} MiB committed + ${need} MiB needed > ${capacity} MiB (VM ${vmMib} - reserve ${budget.reserve_mib})`;
  return { ok, reason, rows, committed, need, capacity };
}

export function expired(budget: Budget, stacks: { unit: string; since: Date }[], now: Date) {
  const out: { unit: string; ageDays: number; why: string }[] = [];
  for (const s of stacks) {
    const ageDays = Math.floor((now.getTime() - s.since.getTime()) / 86400000);
    const b = budgetFor(budget, s.unit);
    if (!b) out.push({ unit: s.unit, ageDays, why: "running with no budget" });
    else if (b.ttl_days && ageDays >= b.ttl_days) out.push({ unit: s.unit, ageDays, why: `older than its ttl ${b.ttl_days} days` });
  }
  return out;
}

// ---- live reads (the CLI) ----

const lines = (s: string) => s.split("\n").filter(Boolean);

// shortcut: Kubernetes pods count only where they run as Docker containers (OrbStack, Docker Desktop);
// for kind/k3d they count as the node container. Read pods through kubectl if another engine needs it.
async function containers() {
  const ps = lines(await $`docker ps --format ${'{{.Names}}\t{{.Label "com.docker.compose.project"}}\t{{.Label "io.kubernetes.pod.namespace"}}'}`.text());
  return new Map(ps.map((l) => { const [name, proj, ns] = l.split("\t"); return [name, unitOf(name, proj ?? "", ns ?? "")]; }));
}

async function usage(): Promise<Usage[]> {
  const units = await containers();
  return lines(await $`docker stats --no-stream --format ${"{{.Name}}\t{{.MemUsage}}"}`.text()).map((l) => {
    const [name, mem] = l.split("\t");
    return { unit: units.get(name) ?? `ctr/${name}`, memMib: parseMib(mem) };
  });
}

async function restarts(budget: Budget, unit: string): Promise<number> {
  if (unit.startsWith("ns/")) {
    // an empty --context would fall back to kubectl's current context, which may be a remote cluster
    if (!budget.kube_context) throw new Error("kube_context is empty in budget.yml: no Kubernetes");
    const out = await $`kubectl --context ${budget.kube_context} -n ${unit.slice(3)} get pods -o ${"jsonpath={range .items[*].status.containerStatuses[*]}{.restartCount}{'\\n'}{end}"}`.text();
    return lines(out).reduce((s, n) => s + Number(n), 0);
  }
  const names = [...(await containers())].filter(([, u]) => u === unit).map(([n]) => n);
  if (!names.length) return 0;
  return lines(await $`docker inspect -f ${"{{.RestartCount}}"} ${names}`.text()).reduce((s, n) => s + Number(n), 0);
}

async function since(budget: Budget): Promise<{ unit: string; since: Date }[]> {
  const units = await containers();
  const first = new Map<string, Date>();
  if (units.size) for (const l of lines(await $`docker inspect -f ${"{{.Name}}\t{{.Created}}"} ${[...units.keys()]}`.text())) {
    const [name, created] = l.split("\t");
    const unit = units.get(name.replace(/^\//, ""))!;
    const d = new Date(created);
    if (!first.has(unit) || d < first.get(unit)!) first.set(unit, d);
  }
  if (budget.kube_context) {
    const ns = await $`kubectl --context ${budget.kube_context} get ns -o ${"jsonpath={range .items[*]}{.metadata.name}{'\\t'}{.metadata.creationTimestamp}{'\\n'}{end}"}`.text();
    for (const l of lines(ns)) { const [n, t] = l.split("\t"); if (first.has(`ns/${n}`)) first.set(`ns/${n}`, new Date(t)); }
  }
  return [...first].map(([unit, d]) => ({ unit, since: d }));
}

async function main(cmd = "status", ...args: string[]): Promise<number> {
  const budget = Bun.YAML.parse(readFileSync(join(homedir(), ".agent-workspace", "docker", "budget.yml"), "utf8")) as Budget;
  const vmMib = Math.floor(Number((await $`docker info --format ${"{{.MemTotal}}"}`.text()).trim()) / 1048576);
  if (cmd === "status" || cmd === "check") {
    if (cmd === "check" && !args.length) throw new Error("usage: budget.ts check <stack>...");
    const r = admit(budget, vmMib, await usage(), args);
    for (const row of r.rows.sort((a, b) => b.charged - a.charged)) console.log(`${String(row.charged).padStart(6)} MiB  ${row.unit}  (${row.source})`);
    console.log(`committed ${r.committed} MiB of ${r.capacity} MiB (VM ${vmMib} - reserve ${budget.reserve_mib})`);
    if (cmd === "status") return 0;
    console.log(`${r.ok ? "ADMIT" : "REFUSE"} ${args.join(" ")}: ${r.reason}`);
    return r.ok ? 0 : 1;
  }
  if (cmd === "watch") {
    const [stack, secs = "60", startedAt] = args;
    if (!stack) throw new Error("usage: budget.ts watch <stack> [seconds] [since-unix-seconds]");
    const t0 = startedAt ?? String(Math.floor(Date.now() / 1000));
    const before = await restarts(budget, stack);
    await Bun.sleep(Number(secs) * 1000);
    const after = await restarts(budget, stack);
    const running = [...(await containers()).values()].filter((u) => u === stack).length;
    const ooms = lines(await $`docker events --since ${t0} --until ${Math.floor(Date.now() / 1000)} --filter event=oom --format ${"{{.Actor.Attributes.name}}"}`.text());
    console.log(`${stack}: ${running} containers running; restarts ${before} -> ${after} in ${secs}s; OOM kills in the VM since ${t0}: ${ooms.length ? ooms.join(", ") : "none"}`);
    return !running || after > before || ooms.length ? 1 : 0;
  }
  if (cmd === "expired") {
    const rows = expired(budget, await since(budget), new Date());
    for (const r of rows) console.log(`${r.unit}  ${r.ageDays} days  ${r.why}`);
    if (!rows.length) console.log("nothing expired");
    return 0;
  }
  throw new Error(`unknown command ${cmd}: status | check <stack> | watch <stack> [s] | expired`);
}

if (import.meta.main) process.exit(await main(...process.argv.slice(2)));
