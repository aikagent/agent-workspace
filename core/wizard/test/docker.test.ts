import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dockerChecks } from "../src/docker";
import { orgAdd, projectAdd, roleAdd } from "../src/workspace";

const CORE = join(import.meta.dir, "..", "..");
const PKG = join(CORE, "adapters", "agent", "omp", "docker-ops");
let tmp: string;
let root: string;
let home: string;

const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...a], { stdio: "ignore" });
const agentFile = () => join(root, "agents", "acme", "shop", "support", "agent.yml");
const keepFile = () => join(home, ".agent-workspace", "docker", "keep.yml");
const find = (part: string) => dockerChecks(root, CORE, home).find((c) => c.check.includes(part));

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "aw-")));
  root = join(tmp, "ws");
  home = join(tmp, "home");
  mkdirSync(root);
  mkdirSync(home);
  const org = join(tmp, "org");
  mkdirSync(join(org, "projects", "shop"), { recursive: true });
  writeFileSync(join(org, "org.yml"), "id: acme\n");
  writeFileSync(join(org, "projects", "shop", "project.yml"), "id: shop\nname: Shop\nrepos:\n  - { name: app }\n");
  git(org, "init", "-q", "-b", "main");
  git(org, "add", "-A");
  git(org, "commit", "-qm", "i");
  orgAdd(root, org, CORE);
  projectAdd(root, "acme/shop");
  roleAdd(root, CORE, "acme/shop", "support");
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe("docker-ops in every agent", () => {
  test("every generated agent launches with the docker-ops package", () => {
    expect(readFileSync(agentFile(), "utf8")).toContain(`-e '${PKG}'`);
    expect(find("acme/shop/support launches with docker-ops")?.ok).toBe(true);
  });

  test("an agent generated without it is flagged", () => {
    writeFileSync(agentFile(), readFileSync(agentFile(), "utf8").replace(` -e '${PKG}'`, ""));
    expect(find("acme/shop/support launches with docker-ops")?.ok).toBe(false);
  });

  test("the package with its agent, skill and script is present", () => {
    expect(find("docker-ops package present")?.ok).toBe(true);
  });
});

describe("the docker keep-list", () => {
  test("a missing keep-list is created from the template, with nothing kept", () => {
    expect(existsSync(keepFile())).toBe(false);
    expect(find("keep-list")?.ok).toBe(true);
    expect(readFileSync(keepFile(), "utf8")).toBe(readFileSync(join(PKG, "keep.template.yml"), "utf8"));
  });

  test("a keep-list linked to the engineer's own file is used as is", () => {
    const own = join(home, "my-keep.yml");
    writeFileSync(own, "projects: [langfuse]\ncontainers: []\nimages: []\nvolumes: []\nthresholds: { stopped_container_days: 14 }\n");
    mkdirSync(join(keepFile(), ".."), { recursive: true });
    symlinkSync(own, keepFile());
    expect(find("keep-list")?.ok).toBe(true);
    expect(readFileSync(own, "utf8")).toContain("langfuse");
  });

  test("a broken link is reported, not replaced", () => {
    mkdirSync(join(keepFile(), ".."), { recursive: true });
    symlinkSync(join(home, "gone.yml"), keepFile());
    expect(find("keep-list")?.ok).toBe(false);
    expect(lstatSync(keepFile()).isSymbolicLink()).toBe(true);
    expect(existsSync(join(home, "gone.yml"))).toBe(false);
  });

  test("a keep-list that is not a YAML mapping is reported", () => {
    mkdirSync(join(keepFile(), ".."), { recursive: true });
    writeFileSync(keepFile(), "- just\n- a list\n");
    expect(find("keep-list")?.ok).toBe(false);
  });
});

describe("the docker memory budget", () => {
  const budgetFile = () => join(home, ".agent-workspace", "docker", "budget.yml");

  test("a missing budget file is created from the template", () => {
    expect(find("budget")?.ok).toBe(true);
    expect(readFileSync(budgetFile(), "utf8")).toBe(readFileSync(join(PKG, "budget.template.yml"), "utf8"));
  });

  test("an existing budget file is kept as it is", () => {
    mkdirSync(join(budgetFile(), ".."), { recursive: true });
    writeFileSync(budgetFile(), "reserve_mib: 1024\nbudgets: { shop: { memory_mib: 512 } }\n");
    expect(find("budget")?.ok).toBe(true);
    expect(readFileSync(budgetFile(), "utf8")).toContain("shop");
  });

  test("a budget file without reserve_mib and budgets is reported", () => {
    mkdirSync(join(budgetFile(), ".."), { recursive: true });
    writeFileSync(budgetFile(), "projects: []\n");
    expect(find("budget")?.ok).toBe(false);
  });
});

describe("the reaper loaders", () => {
  test("the Main session loader is part of the workspace and points at the core package", () => {
    const loader = join(CORE, "..", ".omp", "extensions", "docker-ops.ts");
    expect(readFileSync(loader, "utf8")).toContain("core/adapters/agent/omp/docker-ops/index.ts");
  });

  test("sessions outside the workspace: with the reaper on, a missing user loader is reported with what to add", () => {
    mkdirSync(join(home, ".agent-workspace", "docker"), { recursive: true });
    writeFileSync(join(home, ".agent-workspace", "docker", "budget.yml"), "reserve_mib: 1024\nreaper: { enabled: true }\nbudgets: {}\n");
    const c = find("reaper in sessions outside the workspace");
    expect(c?.ok).toBe(false);
    expect(c?.detail).toContain(join(PKG, "index.ts"));
  });

  test("with the reaper off, no user loader is needed", () => {
    expect(find("reaper in sessions outside the workspace")?.ok).toBe(true);
  });

  test("a user loader that points at the package passes", () => {
    mkdirSync(join(home, ".omp", "agent", "extensions"), { recursive: true });
    writeFileSync(join(home, ".omp", "agent", "extensions", "docker-ops.ts"), `export { default } from ${JSON.stringify(join(PKG, "index.ts"))};\n`);
    expect(find("reaper in sessions outside the workspace")?.ok).toBe(true);
  });
});

describe("one docker-ops on the machine", () => {
  const ownAgent = () => join(home, ".omp", "agent", "agents", "docker-ops.md");
  const ownSkill = () => join(home, ".omp", "agent", "skills", "docker-compose-ops");

  test("no personal copy: no check line", () => {
    expect(dockerChecks(root, CORE, home).some((c) => c.check.includes("~/.omp"))).toBe(false);
  });

  test("a personal copy that is a separate file is flagged as a second docker-ops", () => {
    mkdirSync(join(ownAgent(), ".."), { recursive: true });
    writeFileSync(ownAgent(), "---\nname: docker-ops\n---\nold\n");
    const c = find("~/.omp/agent/agents/docker-ops.md");
    expect(c?.ok).toBe(false);
    expect(c?.detail).toContain(join(PKG, "agents", "docker-ops.md"));
  });

  test("following the hint for a personal skill folder makes it the workspace copy", () => {
    mkdirSync(join(ownSkill(), "scripts"), { recursive: true });
    writeFileSync(join(ownSkill(), "SKILL.md"), "---\nname: docker-compose-ops\n---\nold\n");
    const hint = find("~/.omp/agent/skills/docker-compose-ops")?.detail ?? "";
    execFileSync("sh", ["-c", hint.slice(hint.indexOf(": ") + 2)]);
    expect(find("~/.omp/agent/skills/docker-compose-ops")?.ok).toBe(true);
  });

  test("personal paths linked to the workspace copy pass", () => {
    mkdirSync(join(ownAgent(), ".."), { recursive: true });
    mkdirSync(join(ownSkill(), ".."), { recursive: true });
    symlinkSync(join(PKG, "agents", "docker-ops.md"), ownAgent());
    symlinkSync(join(PKG, "skills", "docker-compose-ops"), ownSkill());
    expect(find("~/.omp/agent/agents/docker-ops.md")?.ok).toBe(true);
    expect(find("~/.omp/agent/skills/docker-compose-ops")?.ok).toBe(true);
  });
});

describe("the Main session's Docker prompts (.omp/config.yml)", () => {
  // omp matching: `*` wildcard, whole command, whitespace runs collapsed.
  const rules = (Bun.YAML.parse(readFileSync(join(CORE, "..", ".omp", "config.yml"), "utf8")) as { bash: { patterns: { match: string; approval: string }[] } }).bash.patterns;
  const prompts = (cmd: string) =>
    rules.some((r) => r.approval === "prompt" && new RegExp(`^${r.match.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`).test(cmd));

  test("destructive Docker commands prompt", () => {
    for (const cmd of [
      "docker compose -p shop down -v",
      "docker compose down --volumes",
      "docker rm -f x",
      "docker compose -p p rm -sf worker",
      "docker rmi img:1",
      "docker kill x",
      "docker system prune -f",
      "docker builder prune --filter until=168h",
      "docker volume rm v",
      "docker network rm n",
    ])
      expect(prompts(cmd)).toBe(true);
  });

  test("deleting from the local cluster prompts, now that docker-ops runs Kubernetes", () => {
    for (const cmd of ["kubectl --context orbstack delete namespace shop-e2e", "timeout 60 kubectl delete ns x", "helm --kube-context kind-dev uninstall vault -n v"])
      expect(prompts(cmd)).toBe(true);
    for (const cmd of ["kubectl --context kind-dev get pods -A", "kubectl logs x"]) expect(prompts(cmd)).toBe(false);
  });

  test("routine Docker commands the agent may run without asking do not prompt", () => {
    for (const cmd of ["docker stop x", "docker restart x", "docker compose -p p down", "docker compose up -d", "docker start x", "docker update --restart unless-stopped x"])
      expect(prompts(cmd)).toBe(false);
  });
});

describe("org Docker rules reachable from any folder", () => {
  const linkFile = () => join(home, ".agent-workspace", "docker", "org-rules", "acme.md");

  test("an org's rules/docker.md is linked under ~/.agent-workspace/docker/org-rules", () => {
    mkdirSync(join(root, "orgs", "acme", "rules"), { recursive: true });
    writeFileSync(join(root, "orgs", "acme", "rules", "docker.md"), "## Docker\n- acme stack notes\n");
    expect(find("org acme Docker rules linked")?.ok).toBe(true);
    expect(readFileSync(linkFile(), "utf8")).toContain("acme stack notes");
  });

  test("an org without Docker rules gets no link", () => {
    rmSync(join(root, "orgs", "acme", "rules", "docker.md"), { force: true });
    expect(find("org acme Docker rules")).toBeUndefined();
    expect(existsSync(linkFile())).toBe(false);
  });
});
