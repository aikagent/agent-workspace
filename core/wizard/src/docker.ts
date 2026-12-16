import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseMib, unitOf } from "../../adapters/agent/omp/docker-ops/skills/docker-compose-ops/scripts/budget";
export { localContexts } from "../../adapters/agent/omp/docker-ops/skills/docker-compose-ops/scripts/reaper";
import { dockerDir, settings } from "../../adapters/agent/omp/docker-ops/skills/docker-compose-ops/scripts/reaper";
import { dockerOpsPackage, loadWorkspace, shq, type Check } from "./workspace";

/** The engineer's keep-list; may be a link to a file they already keep elsewhere. */
export const keepListFile = (home: string): string => join(home, ".agent-workspace", "docker", "keep.yml");
/** The VM memory budget docker-ops admits stacks against. */
export const budgetFile = (home: string): string => join(home, ".agent-workspace", "docker", "budget.yml");

/** Proposed budgets from `docker ps` (name, project, namespace) and `docker stats` (name, usage) lines: each stack's use, rounded up to 256 MiB. */
export function seedBudgets(ps: string[], stats: string[]): Record<string, number> {
  const unit = new Map(ps.map((l) => { const [name, proj, ns] = l.split("\t"); return [name, unitOf(name, proj ?? "", ns ?? "")]; }));
  const used: Record<string, number> = {};
  for (const l of stats) {
    const [name, mem] = l.split("\t");
    const u = unit.get(name) ?? `ctr/${name}`;
    used[u] = (used[u] ?? 0) + parseMib(mem ?? "");
  }
  return Object.fromEntries(Object.entries(used).map(([u, mib]) => [u, Math.max(256, Math.ceil(mib / 256) * 256)]));
}

/** Writes the budget file from the template, keeping its comments. */
export function writeBudget(home: string, template: string, v: { reserve_mib: number; kube_context: string; budgets: Record<string, number>; reaper: boolean }): void {
  const entries = Object.entries(v.budgets).map(([k, mib]) => `  ${JSON.stringify(k)}: { memory_mib: ${mib} }`);
  const text = readFileSync(template, "utf8")
    .replace(/^reserve_mib: \d+/m, `reserve_mib: ${v.reserve_mib}`)
    .replace(/^kube_context: ""/m, `kube_context: ${JSON.stringify(v.kube_context)}`)
    .replace(/^reaper: \{ enabled: false/m, `reaper: { enabled: ${v.reaper}`)
    .replace(/^budgets: \{\}/m, entries.length ? "budgets:" : "budgets: {}");
  mkdirSync(join(budgetFile(home), ".."), { recursive: true, mode: 0o700 });
  writeFileSync(budgetFile(home), entries.length ? `${text}${entries.join("\n")}\n` : text);
}

/** No file yet, or still the template's empty one (no context, no budgets). */
export function budgetUnset(home: string): boolean {
  if (!existsSync(budgetFile(home))) return true;
  const b = Bun.YAML.parse(readFileSync(budgetFile(home), "utf8")) as { kube_context?: string; budgets?: object } | null;
  return !b?.kube_context && Object.keys(b?.budgets ?? {}).length === 0;
}

/**
 * Checks for `verify`: the package, every agent launched with it, the keep-list (created from the template when
 * missing), and that a personal ~/.omp copy of the agent or skill is a link to this one rather than a second copy.
 */
export function dockerChecks(root: string, core: string, home: string): Check[] {
  const pkg = dockerOpsPackage(core);
  const agent = join(pkg, "agents", "docker-ops.md");
  const skill = join(pkg, "skills", "docker-compose-ops");
  const parts = [join(pkg, "index.ts"), agent, join(skill, "SKILL.md"), join(skill, "scripts", "compose-ops.sh"), join(skill, "scripts", "budget.ts")];
  const checks: Check[] = [{ check: "docker-ops package present", ok: parts.every((p) => existsSync(p)), detail: pkg }];

  const ext = `-e ${shq(pkg)}`;
  const ws = loadWorkspace(root);
  for (const p of ws.projects) {
    for (const r of p.roles) {
      const file = join(root, "agents", p.org, p.id, r, "agent.yml");
      const ok = existsSync(file) && readFileSync(file, "utf8").includes(ext);
      checks.push({ check: `agent ${p.org}/${p.id}/${r} launches with docker-ops`, ok, detail: `run: ./setup role add ${p.org}/${p.id} ${r}` });
    }
  }

  // the Main session loads <root>/.omp/extensions/docker-ops.ts; a session started anywhere else needs the user loader
  const entry = join(pkg, "index.ts");
  const userLoader = join(home, ".omp", "agent", "extensions", "docker-ops.ts");
  let reaperOn = false;
  try {
    reaperOn = settings(dockerDir(home)).enabled;
  } catch {
    // an unreadable budget file is reported by its own check below
  }
  checks.push({
    check: "docker-ops reaper in sessions outside the workspace",
    ok: !reaperOn || (existsSync(userLoader) && readFileSync(userLoader, "utf8").includes(entry)),
    detail: `add ${userLoader} with: export { default } from ${JSON.stringify(entry)};`,
  });

  checks.push(
    yamlFileCheck(keepListFile(home), join(pkg, "keep.template.yml"), "docker keep-list readable", "a YAML mapping (projects, containers, images, volumes, thresholds)", () => true),
    yamlFileCheck(
      budgetFile(home),
      join(pkg, "budget.template.yml"),
      "docker memory budget readable",
      "a YAML mapping with reserve_mib (a number) and budgets (a mapping)",
      (m) => typeof m.reserve_mib === "number" && m.budgets !== null && typeof m.budgets === "object" && !Array.isArray(m.budgets),
    ),
  );

  // docker-ops reads org notes from this folder, so they reach it from sessions outside the workspace too.
  const orgRulesDir = join(home, ".agent-workspace", "docker", "org-rules");
  for (const o of ws.orgs) {
    const rules = join(root, "orgs", o.id, "rules", "docker.md");
    if (!existsSync(rules)) continue;
    const link = join(orgRulesDir, `${o.id}.md`);
    if (!existsSync(link) || realpathSync(link) !== realpathSync(rules)) {
      mkdirSync(orgRulesDir, { recursive: true, mode: 0o700 });
      rmSync(link, { force: true });
      symlinkSync(rules, link);
    }
    checks.push({ check: `org ${o.id} Docker rules linked`, ok: realpathSync(link) === realpathSync(rules), detail: link });
  }

  for (const [own, target] of [
    [join(".omp", "agent", "agents", "docker-ops.md"), agent],
    [join(".omp", "agent", "skills", "docker-compose-ops"), skill],
  ]) {
    const path = join(home, own);
    if (!isPresent(path)) continue;
    const ok = existsSync(path) && realpathSync(path) === realpathSync(target);
    // The old copy moves out of ~/.omp: left beside the link (e.g. a .bak folder in skills/) it would still load.
    const old = join(home, ".agent-workspace", "docker", "old");
    const fix = `mkdir -p ${shq(old)} && mv ${shq(path)} ${shq(old)}/ && ln -s ${shq(target)} ${shq(path)}`;
    checks.push({ check: `~/${own} is the workspace docker-ops`, ok, detail: `a second copy; replace it with a link: ${fix}` });
  }
  return checks;
}

/** Present as a file or a link, broken or not. */
function isPresent(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** A personal YAML file docker-ops reads: created from its template when missing, never overwritten. */
function yamlFileCheck(file: string, template: string, check: string, shape: string, valid: (m: Record<string, unknown>) => boolean): Check {
  if (isPresent(file) && !existsSync(file)) return { check, ok: false, detail: `${file} is a broken link` };
  if (!existsSync(file)) {
    mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
    copyFileSync(template, file);
  }
  try {
    const parsed: unknown = Bun.YAML.parse(readFileSync(file, "utf8"));
    const ok = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) && valid(parsed as Record<string, unknown>);
    return { check, ok, detail: `${file} must be ${shape}` };
  } catch (e) {
    return { check, ok: false, detail: `${file}: ${(e as Error).message}` };
  }
}
