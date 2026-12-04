import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { dockerOpsPackage, loadWorkspace, shq, type Check } from "./workspace";

/** The engineer's keep-list; may be a link to a file they already keep elsewhere. */
export const keepListFile = (home: string): string => join(home, ".agent-workspace", "docker", "keep.yml");

/**
 * Checks for `verify`: the package, every agent launched with it, the keep-list (created from the template when
 * missing), and that a personal ~/.omp copy of the agent or skill is a link to this one rather than a second copy.
 */
export function dockerChecks(root: string, core: string, home: string): Check[] {
  const pkg = dockerOpsPackage(core);
  const agent = join(pkg, "agents", "docker-ops.md");
  const skill = join(pkg, "skills", "docker-compose-ops");
  const parts = [join(pkg, "index.ts"), agent, join(skill, "SKILL.md"), join(skill, "scripts", "compose-ops.sh")];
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

  checks.push(keepListCheck(home, join(pkg, "keep.template.yml")));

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

function keepListCheck(home: string, template: string): Check {
  const file = keepListFile(home);
  const check = "docker keep-list readable";
  if (isPresent(file) && !existsSync(file)) return { check, ok: false, detail: `${file} is a broken link` };
  if (!existsSync(file)) {
    mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
    copyFileSync(template, file);
  }
  try {
    const parsed: unknown = Bun.YAML.parse(readFileSync(file, "utf8"));
    const ok = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
    return { check, ok, detail: `${file} must be a YAML mapping (projects, containers, images, volumes, thresholds)` };
  } catch (e) {
    return { check, ok: false, detail: `${file}: ${(e as Error).message}` };
  }
}
