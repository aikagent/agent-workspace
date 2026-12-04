import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { detectOwnRouters, findVaults, loadWorkspace, newVault, orgAdd, projectAdd, roleAdd, roleSlug, routingClear, routingLimits, routingOff, routingRouter, routingSet, saveContext, saveWorkspace, sessionsDir, useVault, verify } from "../src/workspace";
import type { Runner } from "../src/omp";
import { worklogOff, worklogOn } from "../src/worklog";

const CORE = join(import.meta.dir, "..", "..");
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { stdio: "ignore" });

function repo(dir: string, files: Record<string, string>): string {
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "init");
  return dir;
}

let tmp: string;
let root: string;

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "aw-")));
  root = join(tmp, "ws");
  mkdirSync(root);
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

/** An org repo built from the template, with one project "example" whose repo is a local git repo. */
function orgRepo(name: string, extra: Record<string, string> = {}): string {
  const src = join(tmp, `${name}-src`);
  cpSync(join(CORE, "templates", "org"), src, { recursive: true });
  const app = repo(join(tmp, `${name}-app`), { "README.md": name });
  writeFileSync(join(src, "org.yml"), `id: ${name}\nname: ${name}\n`);
  writeFileSync(
    join(src, "projects", "example", "project.yml"),
    `id: example\nname: example-project\nrepos:\n  - { name: app, url: "${app}", default: true }\ntest: { app: "true" }\n`,
  );
  for (const [file, text] of Object.entries(extra)) {
    mkdirSync(join(src, file, ".."), { recursive: true });
    writeFileSync(join(src, file), text);
  }
  return repo(src, {});
}

type Agent = { writes: boolean; cwd: string; launch: { omp: string } };
const readYaml = <T>(file: string) => Bun.YAML.parse(readFileSync(file, "utf8")) as T;

describe("orgAdd and projectAdd", () => {
  test("clones the org under its id and the project under projects/<org>/<name>/, and records both", () => {
    expect(orgAdd(root, orgRepo("acme"), CORE)).toBe("acme");
    expect(projectAdd(root, "acme/example")).toEqual({ dir: join(root, "projects", "acme", "example-project", "app"), repos: [{ name: "app", status: "cloned" }] });
    expect(existsSync(join(root, "projects", "acme", "example-project", "app", "README.md"))).toBe(true);
    const ws = loadWorkspace(root);
    expect(ws.orgs.map((o) => o.id)).toEqual(["acme"]);
    expect(ws.projects).toEqual([{ org: "acme", id: "example", name: "example-project", roles: [] }]);
  });

  test("two orgs with the same project id get separate checkouts", () => {
    orgAdd(root, orgRepo("acme"), CORE);
    orgAdd(root, orgRepo("beta"), CORE);
    expect(projectAdd(root, "acme/example").dir).not.toBe(projectAdd(root, "beta/example").dir);
    expect(readFileSync(join(root, "projects", "beta", "example-project", "app", "README.md"), "utf8")).toBe("beta");
  });

  test("adding the same project twice changes nothing", () => {
    orgAdd(root, orgRepo("acme"), CORE);
    projectAdd(root, "acme/example");
    expect(projectAdd(root, "acme/example").repos).toEqual([{ name: "app", status: "present" }]);
    expect(loadWorkspace(root).projects.length).toBe(1);
  });

  test("a repo without a url is a folder the engineer provides: created empty, never cloned", () => {
    orgAdd(root, orgRepo("acme", { "projects/stack/project.yml": "id: stack\nname: stack\nrepos:\n  - { name: compose }\n" }), CORE);
    const added = projectAdd(root, "acme/stack");
    expect(added).toEqual({ dir: join(root, "projects", "acme", "stack", "compose"), repos: [{ name: "compose", status: "created" }] });
    expect(existsSync(added.dir)).toBe(true);
    expect(existsSync(join(added.dir, ".git"))).toBe(false);
  });

  test("an empty url is refused rather than treated as a folder to provide", () => {
    orgAdd(root, orgRepo("acme", { "projects/bad/project.yml": 'id: bad\nname: bad\nrepos:\n  - { name: app, url: "" }\n' }), CORE);
    expect(() => projectAdd(root, "acme/bad")).toThrow("has an empty url");
  });

  test("an unknown project names the ones that exist", () => {
    orgAdd(root, orgRepo("acme"), CORE);
    expect(() => projectAdd(root, "acme/nope")).toThrow('project "nope" not found in org acme; known: example');
  });

  test("names from the org repo cannot escape the workspace", () => {
    orgAdd(root, orgRepo("acme", { "projects/bad/project.yml": 'id: bad\nname: "../../escape"\nrepos:\n  - { name: app, url: "x" }\n' }), CORE);
    expect(() => projectAdd(root, "acme/bad")).toThrow('project name "../../escape" must be letters, digits, dots, dashes or underscores');
    expect(() => projectAdd(root, "../x")).toThrow('org "..": must be lowercase letters, digits and dashes');
  });
});

describe("roleAdd", () => {
  test("a read-only role denies every file-writing tool and carries its rules and context in role.md", () => {
    orgAdd(root, orgRepo("acme", { "projects/example/context.md": "Example context.\n" }), CORE);
    const repoDir = projectAdd(root, "acme/example").dir;
    roleAdd(root, CORE, "acme/example", "support");
    const dir = join(root, "agents", "acme", "example", "support");
    expect(readYaml<Agent>(join(dir, "agent.yml")).cwd).toBe(repoDir);
    expect(readYaml<{ tools: { approval: Record<string, string> } }>(join(dir, "overlay.yml")).tools.approval).toEqual({
      eval: "prompt",
      edit: "deny",
      write: "deny",
      ast_edit: "deny",
    });
    const md = readFileSync(join(dir, "role.md"), "utf8");
    expect(md).toContain("Example context.");
    expect(md).toContain("- no file changes");
    expect(execFileSync("git", ["-C", repoDir, "status", "--porcelain"], { encoding: "utf8" })).toBe("");
  });

  test("a project that makes dev read-only gets a read-only overlay", () => {
    orgAdd(root, orgRepo("acme", { "projects/example/roles/dev/role.yml": "id: dev\nextends: core:dev\nwrites: false\nreadOnlyPaths: [vendor]\n" }), CORE);
    projectAdd(root, "acme/example");
    roleAdd(root, CORE, "acme/example", "dev");
    const dir = join(root, "agents", "acme", "example", "dev");
    expect(readYaml<{ tools: { approval: Record<string, string> } }>(join(dir, "overlay.yml")).tools.approval.write).toBe("deny");
    const md = readFileSync(join(dir, "role.md"), "utf8");
    expect(md).toContain("- vendor");
    expect(md).not.toContain("<!-- project:dev -->");
  });

  test("every agent ignores the project repo's own MCP config (the org's MCP lists do not cover it)", () => {
    orgAdd(root, orgRepo("acme"), CORE);
    projectAdd(root, "acme/example");
    for (const r of ["dev", "support"]) {
      roleAdd(root, CORE, "acme/example", r);
      const overlay = readYaml<{ mcp?: { enableProjectConfig?: boolean } }>(join(root, "agents", "acme", "example", r, "overlay.yml"));
      expect(overlay.mcp?.enableProjectConfig).toBe(false);
    }
  });

  // omp's bash.patterns matching: `*` is a wildcard, whitespace runs collapse, the rule covers the whole segment.
  const prompts = (rules: { match: string; approval: string }[], command: string) =>
    rules.some(
      (r) =>
        r.approval === "prompt" &&
        new RegExp(`^${r.match.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(command),
    );
  const bashRules = (role: string) =>
    readYaml<{ bash?: { patterns?: { match: string; approval: string }[] } }>(join(root, "agents", "acme", "example", role, "overlay.yml")).bash
      ?.patterns ?? [];

  test("every agent runs ordinary commands freely but must ask before destructive ones", () => {
    orgAdd(root, orgRepo("acme"), CORE);
    projectAdd(root, "acme/example");
    for (const r of ["dev", "support", "ops", "reviewer"]) {
      roleAdd(root, CORE, "acme/example", r);
      const overlay = readYaml<{ tools: { approval: Record<string, string> } }>(join(root, "agents", "acme", "example", r, "overlay.yml"));
      expect(overlay.tools.approval.bash).toBeUndefined();
      // eval can start shells the bash patterns never see, so it always asks.
      expect(overlay.tools.approval.eval).toBe("prompt");
      const rules = bashRules(r);
      for (const cmd of [
        "rm -rf build", "xargs rm -f", "git push origin dev", "git -C repo push -f", "git reset --hard HEAD~1", "git -C repo branch -D x",
        "git checkout .", "git checkout HEAD -- src/app.ts", "git switch --discard-changes main", "kubectl delete pod x", "kubectl rollout restart deploy/api",
        "gh pr merge 3", "gh api repos/o/r/issues/1/comments -f body=hi", "gh issue close 4", "gh workflow run deploy.yml", "terraform destroy -auto-approve",
        "helm un rel", "docker push reg/app:1", "npm publish", "psql -c update users set a = 1", "psql -c drop database app", "redis-cli FLUSHALL",
        "git commit -am wip", "git -C repo commit -m x",
      ])
        expect(prompts(rules, cmd)).toBe(true);
      for (const cmd of [
        "git status", "git -C repo log --oneline -5", "git checkout main", "git checkout -b x", "git switch main", "git stash push -m wip",
        "gh issue view 12", "kubectl rollout status deploy/api", "kubectl get pods -o wide", "helm list", "terraform plan", "pytest -q", "ls -la",
      ])
        expect(prompts(rules, cmd)).toBe(false);
    }
  });

  test("an org adds its own destructive commands to the core list, which still applies", () => {
    orgAdd(root, orgRepo("acme", { "destructive-commands.yml": '- "acme-tool deploy*"\n- "rm *"\n' }), CORE);
    projectAdd(root, "acme/example");
    roleAdd(root, CORE, "acme/example", "dev");
    const rules = bashRules("dev");
    expect(prompts(rules, "acme-tool deploy prod")).toBe(true);
    expect(prompts(rules, "git push origin dev")).toBe(true);
    expect(prompts(rules, "acme-tool status")).toBe(false);
    expect(rules.filter((r) => r.match === "rm *")).toHaveLength(1);
  });

  test("a malformed org destructive list is refused rather than silently dropped", () => {
    orgAdd(root, orgRepo("acme", { "destructive-commands.yml": "patterns:\n  - \"acme-tool deploy*\"\n" }), CORE);
    projectAdd(root, "acme/example");
    expect(() => roleAdd(root, CORE, "acme/example", "dev")).toThrow("must be a list of command patterns");
  });

  test("a read-only role keeps MCP tools callable on omp (xd:// devices go through write)", () => {
    orgAdd(root, orgRepo("acme"), CORE);
    projectAdd(root, "acme/example");
    roleAdd(root, CORE, "acme/example", "support");
    roleAdd(root, CORE, "acme/example", "dev");
    const overlay = (r: string) => readYaml<{ tools: { xdev?: boolean } }>(join(root, "agents", "acme", "example", r, "overlay.yml")).tools;
    expect(overlay("support").xdev).toBe(false);
    expect(overlay("dev").xdev).toBeUndefined();
  });

  test("role.md carries the org's rules and code hosts", () => {
    orgAdd(
      root,
      orgRepo("acme", {
        "org.yml": "id: acme\nname: Acme\nhosts:\n  - { match: git.acme.test, prTool: glab }\ntracker: jira\n",
        "rules/db.md": "Read-only database access through the wrappers.\n",
      }),
      CORE,
    );
    projectAdd(root, "acme/example");
    roleAdd(root, CORE, "acme/example", "dev");
    const md = readFileSync(join(root, "agents", "acme", "example", "dev", "role.md"), "utf8");
    expect(md).toContain("Read-only database access through the wrappers.");
    expect(md).toContain("git.acme.test → glab");
    expect(md).toContain("Tracker: jira");
  });

  test("the launch command uses absolute paths and the role's model tier", () => {
    orgAdd(root, orgRepo("acme"), CORE);
    const repoDir = projectAdd(root, "acme/example").dir;
    roleAdd(root, CORE, "acme/example", "dev");
    const dir = join(root, "agents", "acme", "example", "dev");
    expect(readYaml<Agent>(join(dir, "agent.yml")).launch.omp).toBe(
      `omp --cwd '${repoDir}' --append-system-prompt '${join(dir, "role.md")}' --config '${join(dir, "overlay.yml")}' --session-dir '${join(homedir(), ".agent-workspace", "sessions", "acme.example.dev")}' -e '${join(CORE, "adapters", "agent", "omp", "docker-ops")}' --model '@default'`,
    );
  });

  test("every role keeps its sessions in its own workspace folder", () => {
    orgAdd(root, orgRepo("acme"), CORE);
    projectAdd(root, "acme/example");
    roleAdd(root, CORE, "acme/example", "support");
    expect(roleSlug("acme", "example", "support")).toBe("acme.example.support");
    expect(readYaml<Agent>(join(root, "agents", "acme", "example", "support", "agent.yml")).launch.omp).toContain(
      `--session-dir '${join(sessionsDir(homedir()), "acme.example.support")}'`,
    );
  });

  test("verify flags an agent generated before sessions moved to the workspace", () => {
    orgAdd(root, orgRepo("acme"), CORE);
    projectAdd(root, "acme/example");
    roleAdd(root, CORE, "acme/example", "dev");
    const name = "agent acme/example/dev keeps sessions in the workspace";
    expect(verify(root).find((c) => c.check === name)?.ok).toBe(true);
    const file = join(root, "agents", "acme", "example", "dev", "agent.yml");
    writeFileSync(file, readFileSync(file, "utf8").replace(/ --session-dir '[^']*'/, ""));
    expect(verify(root).find((c) => c.check === name)?.ok).toBe(false);
  });

  test("worklog on adds the extension to every agent launch, off removes it", () => {
    orgAdd(root, orgRepo("acme"), CORE);
    projectAdd(root, "acme/example");
    roleAdd(root, CORE, "acme/example", "dev");
    const ext = `-e '${join(CORE, "adapters", "agent", "omp", "worklog", "index.ts")}'`;
    const launch = () => readYaml<Agent>(join(root, "agents", "acme", "example", "dev", "agent.yml")).launch.omp;
    worklogOn(root, CORE);
    expect(launch()).toContain(ext);
    worklogOff(root, CORE);
    expect(launch()).not.toContain(ext);
  });

  test("a tier without a model in workspace.yml uses the agent's matching model role", () => {
    orgAdd(root, orgRepo("acme"), CORE);
    projectAdd(root, "acme/example");
    const launch = (r: string) => readYaml<Agent>(join(root, "agents", "acme", "example", r, "agent.yml")).launch.omp;
    roleAdd(root, CORE, "acme/example", "reviewer");
    roleAdd(root, CORE, "acme/example", "support");
    expect(launch("reviewer")).toEndWith("--model '@slow'");
    expect(launch("support")).toEndWith("--model '@task'");
    writeFileSync(join(root, "workspace.yml"), Bun.YAML.stringify({ ...loadWorkspace(root), models: { task: "acme-ai/small" } }));
    roleAdd(root, CORE, "acme/example", "support");
    expect(launch("support")).toEndWith("--model 'acme-ai/small'");
  });

  test("an unknown model tier without a model in workspace.yml is refused", () => {
    orgAdd(root, orgRepo("acme", { "roles/dev/role.yml": "id: dev\nextends: core:dev\nmodel: { tier: fast }\n" }), CORE);
    projectAdd(root, "acme/example");
    expect(() => roleAdd(root, CORE, "acme/example", "dev")).toThrow('model tier "fast" is not default, task or review');
    writeFileSync(join(root, "workspace.yml"), Bun.YAML.stringify({ ...loadWorkspace(root), models: { fast: "acme-ai/fast" } }));
    expect(roleAdd(root, CORE, "acme/example", "dev").id).toBe("dev");
  });

  test("an org role that loosens its core role is refused", () => {
    orgAdd(root, orgRepo("acme", { "roles/support/role.yml": "id: support\nextends: core:support\nwrites: true\n" }), CORE);
    projectAdd(root, "acme/example");
    expect(() => roleAdd(root, CORE, "acme/example", "support")).toThrow("cannot set writes: true");
  });

  test("a role may only use MCP servers the org allows and never a blocked one", () => {
    orgAdd(
      root,
      orgRepo("acme", {
        "mcp/allow.yml": "servers: [github, prod-db]\n",
        "mcp/block.yml": 'servers: ["*-db"]\n',
        "roles/support/role.yml": "id: support\nextends: core:support\nmcp: [prod-db]\n",
        "roles/dev/role.yml": "id: dev\nextends: core:dev\nmcp: [chat]\n",
      }),
      CORE,
    );
    projectAdd(root, "acme/example");
    expect(() => roleAdd(root, CORE, "acme/example", "support")).toThrow("prod-db is blocked by org acme");
    expect(() => roleAdd(root, CORE, "acme/example", "dev")).toThrow("chat is not in org acme's MCP allow list");
  });
});

describe("vault", () => {
  test("finds existing vaults and maps their folders", () => {
    const home = join(tmp, "home");
    mkdirSync(join(home, "Documents", "Brain", ".obsidian"), { recursive: true });
    mkdirSync(join(home, "Documents", "Brain", "Decisions"));
    mkdirSync(join(home, "Documents", "Brain", "People"));
    expect(findVaults(home)).toEqual([join(home, "Documents", "Brain")]);
    const notes = useVault(root, join(home, "Documents", "Brain"), tmp, CORE);
    expect(notes.folders).toMatchObject({ decisions: "Decisions", people: "People" });
    expect(notes.folders.projects).toBeUndefined();
  });

  test("a new vault gets the default structure and nothing existing is overwritten", () => {
    const path = join(tmp, "Notes");
    mkdirSync(path);
    writeFileSync(join(path, "_index.md"), "mine");
    newVault(root, "Notes", CORE, tmp);
    expect(readFileSync(join(path, "_index.md"), "utf8")).toBe("mine");
    expect(existsSync(join(path, "Decisions", "README.md"))).toBe(true);
  });

  test("a vault inside the workspace or the tool folder is refused", () => {
    expect(() => newVault(root, join(root, "notes"), CORE, tmp)).toThrow("is inside the tool folder");
    expect(() => newVault(root, join(CORE, "..", "Notes"), CORE, tmp)).toThrow("is inside the tool folder");
  });
});

describe("verify", () => {
  test("reports a registered project whose folder is missing", () => {
    orgAdd(root, orgRepo("acme"), CORE);
    projectAdd(root, "acme/example");
    rmSync(join(root, "projects", "acme"), { recursive: true });
    expect(verify(root).filter((c) => !c.ok).map((c) => c.check)).toContain("project acme/example present");
  });

  test("an empty workspace says that nothing is set up yet", () => {
    const check = verify(root).find((c) => c.check === "at least one project set up");
    expect(check?.ok).toBe(false);
    expect(check?.detail).toBe("nothing configured yet; run ./setup");
    orgAdd(root, orgRepo("acme"), CORE);
    expect(verify(root).find((c) => c.check === "at least one project set up")?.detail).toContain("./setup project add acme/<project>");
  });

  test("flags org deny words found in the tool repo's tracked files", () => {
    repo(root, { "README.md": "built for Initech" });
    orgAdd(root, orgRepo("acme", { "denywords.txt": "# words\ninitech\n" }), CORE);
    const check = verify(root).find((c) => c.check === "no org acme words in the tool repo");
    expect(check?.ok).toBe(false);
    expect(check?.detail).toContain("README.md");
  });

  test("a tracked file deleted locally does not break the deny-word check", () => {
    repo(root, { "README.md": "fine", "gone.md": "fine" });
    rmSync(join(root, "gone.md"));
    orgAdd(root, orgRepo("acme", { "denywords.txt": "initech\n" }), CORE);
    expect(verify(root).find((c) => c.check === "no org acme words in the tool repo")?.ok).toBe(true);
  });

  test("a tracked link to a folder does not break the deny-word check", () => {
    repo(root, { "README.md": "fine", "pkg/skill/SKILL.md": "fine" });
    symlinkSync("pkg/skill", join(root, "linked-skill"));
    git(root, "add", "-A");
    git(root, "commit", "-qm", "link");
    orgAdd(root, orgRepo("acme", { "denywords.txt": "initech\n" }), CORE);
    expect(verify(root).find((c) => c.check === "no org acme words in the tool repo")?.ok).toBe(true);
  });
});

describe("saveContext", () => {
  test("writes the org project's context.md and refreshes that project's agents", () => {
    orgAdd(root, orgRepo("acme"), CORE);
    projectAdd(root, "acme/example");
    roleAdd(root, CORE, "acme/example", "dev");
    const file = saveContext(root, CORE, "acme/example", "# Example\nBuild with make.");
    expect(file).toBe(join(root, "orgs", "acme", "projects", "example", "context.md"));
    expect(readFileSync(file, "utf8")).toBe("# Example\nBuild with make.\n");
    expect(readFileSync(join(root, "agents", "acme", "example", "dev", "role.md"), "utf8")).toContain("Build with make.");
  });
});

describe("routing", () => {
  type Overlay = { retry?: { usageAwareFallback: boolean; usageReservePct: number; fallbackChains: Record<string, string[]> }; disabledExtensions?: string[] };
  const agentDir = () => join(root, "agents", "acme", "example", "support");
  const launch = (role = "support") => readYaml<Agent>(join(root, "agents", "acme", "example", role, "agent.yml")).launch.omp;
  const overlay = (role = "support") => readYaml<Overlay>(join(root, "agents", "acme", "example", role, "overlay.yml"));
  /** No real omp and no real home: detection finds nothing and `omp config get` fails. */
  const noOmp: Runner = () => ({ status: 1, stdout: "" });
  const deps = () => ({ run: noOmp, agentDir: join(tmp, "no-omp") });

  test("turning routing on regenerates existing agents with the router and limit fallback", () => {
    orgAdd(root, orgRepo("acme"), CORE);
    projectAdd(root, "acme/example");
    roleAdd(root, CORE, "acme/example", "support");
    routingSet(root, CORE, "task", ["a/one", "b/two"], deps());
    const o = overlay();
    expect(o.retry).toEqual({
      usageAwareFallback: true,
      usageReservePolicy: "auto",
      usageReservePct: 5,
      fallbackChains: { task: ["a/one", "b/two"] },
    } as Overlay["retry"]);
    expect(o.disabledExtensions).toBeUndefined();
    expect(launch()).toStartWith(`AGENT_WORKSPACE_ROUTING='${join(root, "agents", "routing.json")}' omp `);
    expect(launch()).toContain(`-e '${join(CORE, "adapters", "agent", "omp", "usage-router", "index.ts")}'`);
    expect(readYaml<unknown>(join(root, "agents", "routing.json"))).toEqual({ short: 95, week: 80, roles: { task: ["a/one", "b/two"] } });

    routingLimits(root, CORE, 90, 70, deps());
    expect(overlay().retry?.usageReservePct).toBe(10);
    expect(readYaml<{ week: number }>(join(root, "agents", "routing.json")).week).toBe(70);
  });

  test("turning routing off restores the plain agent", () => {
    orgAdd(root, orgRepo("acme"), CORE);
    projectAdd(root, "acme/example");
    roleAdd(root, CORE, "acme/example", "support");
    const plain = readFileSync(join(agentDir(), "agent.yml"), "utf8");
    routingSet(root, CORE, "task", ["a/one"], deps());
    routingOff(root, CORE, deps());
    expect(readFileSync(join(agentDir(), "agent.yml"), "utf8")).toBe(plain);
    expect(overlay().retry).toBeUndefined();
    expect(loadWorkspace(root).routing).toBeUndefined();
  });

  test("clearing one role keeps the others; clearing the last one turns routing off", () => {
    routingSet(root, CORE, "task", ["a/one"], deps());
    routingSet(root, CORE, "smol", ["a/small"], deps());
    routingClear(root, CORE, "task", deps());
    expect(loadWorkspace(root).routing?.roles).toEqual({ smol: ["a/small"] });
    routingClear(root, CORE, "smol", deps());
    expect(loadWorkspace(root).routing).toBeUndefined();
    routingClear(root, CORE, "smol", deps());
    expect(loadWorkspace(root).routing).toBeUndefined();
  });

  test("models must be provider/model and limits whole percentages", () => {
    expect(() => routingSet(root, CORE, "task", ["sonnet"], deps())).toThrow('model "sonnet" must be <provider>/<model>');
    expect(() => routingSet(root, CORE, "task", [], deps())).toThrow("at least one model");
    expect(() => routingSet(root, CORE, "Task", ["a/one"], deps())).toThrow('role "Task"');
    expect(() => routingLimits(root, CORE, 0, 80, deps())).toThrow("between 1 and 100");
  });

  test("router workspace switches the engineer's own router off for project agents only", () => {
    orgAdd(root, orgRepo("acme"), CORE);
    projectAdd(root, "acme/example");
    roleAdd(root, CORE, "acme/example", "support");
    routingSet(root, CORE, "task", ["a/one"], deps());
    routingRouter(root, CORE, "workspace", ["usage-router"], deps());
    expect(overlay().disabledExtensions).toEqual(["extension-module:usage-router"]);
    expect(launch()).toContain(`-e '${join(CORE, "adapters", "agent", "omp", "usage-router", "index.ts")}'`);
    expect(launch()).toStartWith("AGENT_WORKSPACE_ROUTING=");
  });

  test("the engineer's existing disabled extensions are copied into the overlay before the router names, without duplicates", () => {
    orgAdd(root, orgRepo("acme"), CORE);
    projectAdd(root, "acme/example");
    roleAdd(root, CORE, "acme/example", "support");
    const run: Runner = (_cmd, args) =>
      args[0] === "config" ? { status: 0, stdout: "- extension-module:other\n- extension-module:usage-router\n" } : { status: 1, stdout: "" };
    const d = { run, agentDir: join(tmp, "no-omp") };
    routingSet(root, CORE, "task", ["a/one"], d);
    routingRouter(root, CORE, "workspace", ["usage-router"], d);
    expect(overlay().disabledExtensions).toEqual(["extension-module:other", "extension-module:usage-router"]);
  });

  test("router own drops the workspace router from the launch but keeps the fallback chains", () => {
    orgAdd(root, orgRepo("acme"), CORE);
    projectAdd(root, "acme/example");
    roleAdd(root, CORE, "acme/example", "support");
    routingSet(root, CORE, "task", ["a/one"], deps());
    routingRouter(root, CORE, "own", ["usage-router"], deps());
    expect(launch()).not.toContain("usage-router");
    expect(launch()).not.toContain("AGENT_WORKSPACE_ROUTING");
    expect(overlay().disabledExtensions).toBeUndefined();
    expect(overlay().retry?.fallbackChains).toEqual({ task: ["a/one"] });
  });

  test("detectOwnRouters finds ambient modules and plugin entries hooking before_subagent_spawn, named like omp", () => {
    const ambient = join(tmp, "agent", "extensions");
    mkdirSync(join(ambient, "my-router"), { recursive: true });
    writeFileSync(join(ambient, "my-router", "index.ts"), "export default { before_subagent_spawn() {} }");
    writeFileSync(join(ambient, "single.js"), "// hooks before_subagent_spawn");
    writeFileSync(join(ambient, "plain.ts"), "export default {}");
    // Plugin entries from the manifest: a file and a folder (expanded to its index).
    mkdirSync(join(tmp, "plugin", "folder-router"), { recursive: true });
    const pluginFile = join(tmp, "plugin", "plug-router.ts");
    writeFileSync(pluginFile, "on('before_subagent_spawn', pick)");
    writeFileSync(join(tmp, "plugin", "folder-router", "index.js"), "// before_subagent_spawn");
    expect(detectOwnRouters([ambient], [pluginFile, join(tmp, "plugin", "folder-router")])).toEqual(["folder-router", "my-router", "plug-router", "single"]);
    expect(detectOwnRouters([join(tmp, "missing")])).toEqual([]);
  });

  test("detectOwnRouters follows symlinked extension folders and skips dangling entries", () => {
    const real = join(tmp, "real-router");
    mkdirSync(real, { recursive: true });
    writeFileSync(join(real, "index.ts"), "// before_subagent_spawn");
    const ambient = join(tmp, "agent", "extensions");
    mkdirSync(ambient, { recursive: true });
    symlinkSync(real, join(ambient, "linked-router"));
    symlinkSync(join(tmp, "gone"), join(ambient, "dangling.ts"));
    symlinkSync(join(tmp, "gone-dir"), join(ambient, "dangling-dir"));
    expect(detectOwnRouters([ambient])).toEqual(["linked-router"]);
  });

  test("routing set records the detected own routers when ownRouters is unset, and keeps them after", () => {
    const ambient = join(tmp, "agent", "extensions");
    mkdirSync(ambient, { recursive: true });
    writeFileSync(join(ambient, "my-router.ts"), "// before_subagent_spawn");
    const d = { run: noOmp, agentDir: join(tmp, "agent") };
    expect(routingSet(root, CORE, "task", ["a/one"], d).ownRouters).toEqual(["my-router"]);
    expect(routingSet(root, CORE, "smol", ["a/small"], d).ownRouters).toEqual(["my-router"]);
    expect(loadWorkspace(root).routing?.ownRouters).toEqual(["my-router"]);
  });

  test("a bad router value and a non-list ownRouters are refused", () => {
    orgAdd(root, orgRepo("acme"), CORE);
    projectAdd(root, "acme/example");
    roleAdd(root, CORE, "acme/example", "support");
    routingSet(root, CORE, "task", ["a/one"], deps());
    expect(() => routingRouter(root, CORE, "sometimes", undefined, deps())).toThrow('router must be workspace or own, got "sometimes"');
    const ws = loadWorkspace(root);
    (ws.routing as { ownRouters: unknown }).ownRouters = "usage-router";
    saveWorkspace(root, ws);
    expect(() => routingRouter(root, CORE, "workspace", undefined, deps())).toThrow("ownRouters must be a list");
    expect(() => roleAdd(root, CORE, "acme/example", "support", deps())).toThrow("ownRouters must be a list");
  });

  test("switching the router regenerates every agent", () => {
    orgAdd(root, orgRepo("acme"), CORE);
    projectAdd(root, "acme/example");
    roleAdd(root, CORE, "acme/example", "support");
    roleAdd(root, CORE, "acme/example", "dev");
    routingSet(root, CORE, "task", ["a/one"], deps());
    routingRouter(root, CORE, "own", undefined, deps());
    expect(launch("support")).not.toContain("usage-router");
    expect(launch("dev")).not.toContain("usage-router");
    routingRouter(root, CORE, "workspace", undefined, deps());
    expect(launch("support")).toContain("usage-router");
    expect(launch("dev")).toContain("usage-router");
  });

  test("verify's router-own check matches the workspace router, not a project path mentioning usage-router", () => {
    orgAdd(root, orgRepo("acme", { "projects/usage-router/project.yml": "id: usage-router\nname: usage-router\nrepos:\n  - { name: app }\n" }), CORE);
    projectAdd(root, "acme/usage-router");
    roleAdd(root, CORE, "acme/usage-router", "support");
    routingSet(root, CORE, "task", ["a/one"], deps());
    routingRouter(root, CORE, "own", undefined, deps());
    const agentFile = join(root, "agents", "acme", "usage-router", "support", "agent.yml");
    expect(readYaml<Agent>(agentFile).launch.omp).toContain("projects/acme/usage-router"); // the project folder, not the router
    const checks = verify(root).filter((c) => c.check.includes("workspace router"));
    expect(checks.length).toBeGreaterThan(0);
    expect(checks.every((c) => c.ok)).toBe(true);
  });
});
