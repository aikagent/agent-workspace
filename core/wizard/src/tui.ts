/**
 * The ./setup wizard. Screens only: every change goes through the tested functions in workspace.ts, omp.ts, mcp.ts,
 * importer.ts and progress.ts. Progress is saved after each step, so an interrupted setup resumes where it stopped.
 */
import * as p from "@clack/prompts";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { totalmem } from "node:os";
import { join, relative, resolve } from "node:path";
import { readOrgProjects, runImport, scanSource, type Entry } from "./importer";
import { addToOmp, scanServers, toOmp } from "./mcp";
import { CONTEXT_PROMPT, catalog, draft, hasOwnRouting, isJev, jevUsable, judgeChecks, JEV_JUDGE, login, modelRoles, pluginExtensionEntries, proposeRouting, setJevJudge, smoke, usage, usageLines, type Runner } from "./omp";
import { dashboardChecks, dashboardEnabled, dashboardOff, dashboardOn, ternLinkArgs as dashboardLinkArgs, ternLinkCommand as dashboardLinkCommand, ternUnlinkCommand } from "./dashboard";
import { delegationChecks, delegationOff, delegationOn, ternLinkArgs, ternLinkCommand } from "./delegation";
import { datasourcesChecks, loadDataSources, localFile, missingPassPaths, orgsWithDataSources, overrideError, setOverride, showLines, writeGenerated, type DataSources } from "./datasources";
import { readModes, setMode } from "../../adapters/agent/omp/docker-ops/skills/docker-compose-ops/scripts/reaper";
import { budgetFile, budgetUnset, dockerChecks, localContexts, seedBudgets, writeBudget } from "./docker";
import { passChecks, passStore } from "./pass";
import { STEPS, loadProgress, markDone, nextStep, restart, type Step } from "./progress";
import {
  detectOwnRouters,
  findVaults,
  delegationEnabled,
  loadWorkspace,
  newVault,
  orgAdd,
  projectAdd,
  repoDir,
  roleAdd,
  routingLimits,
  routingClear,
  routingOff,
  routingRouter,
  routingSet,
  saveContext,
  saveWorkspace,
  useVault,
  verify,
} from "./workspace";

export interface Ctx {
  root: string;
  core: string;
  callerCwd: string;
  home: string;
  run: Runner;
}

const PAUSED = "Setup paused; run ./setup to continue";
/** Steps that need omp itself; skipped when the engineer uses another agent. */
const OMP_ONLY: Step[] = ["signin", "context", "mcp", "routing", "delegation", "dashboard"];

/** Unwraps a prompt answer; Ctrl+C pauses the setup (progress up to the last finished step is kept). */
function answer<T>(v: T | symbol): T {
  if (p.isCancel(v)) {
    p.cancel(PAUSED);
    process.exit(0);
  }
  return v as T;
}

const yaml = (file: string): unknown => (existsSync(file) ? Bun.YAML.parse(readFileSync(file, "utf8")) : undefined);
const field = (o: unknown, key: string): unknown => (o && typeof o === "object" ? Reflect.get(o, key) : undefined);
const list = (o: unknown, key: string): string[] => {
  const v = field(o, key);
  return Array.isArray(v) ? v.map(String) : [];
};
const subdirs = (dir: string) => (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name) : []);
const usesOmp = (ctx: Ctx) => (loadWorkspace(ctx.root).tools?.agent ?? "omp") === "omp";

/** A typed path: expands ~ and resolves against the folder ./setup was called from; URLs pass through. */
function pathOrUrl(input: string, ctx: Ctx): string {
  const v = input.trim();
  if (v.includes("://") || /^[\w.-]+@[\w.-]+:/.test(v)) return v;
  const expanded = v === "~" ? ctx.home : v.startsWith("~/") ? join(ctx.home, v.slice(2)) : v;
  return resolve(ctx.callerCwd, expanded);
}

/** Steps a user can return to: everything between the always-run checks and the summary. */
const EDITABLE: Step[] = STEPS.slice(STEPS.indexOf("org"), STEPS.indexOf("finish"));

const inside = (child: string, parent: string) => {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/"));
};

async function importScreen(ctx: Ctx): Promise<void> {
  const ws = loadWorkspace(ctx.root);
  if (!ws.orgs.length) return p.log.info("Importing needs an organisation repo; skipped. Add one, then run ./setup and pick this step.");
  if (!answer(await p.confirm({ message: "Do you have an existing folder of projects to import? (it is copied; the folder itself is never changed)", initialValue: false }))) return;
  const typed = answer(
    await p.text({
      message: "Folder with your projects",
      placeholder: "e.g. ~/Code",
      validate: (v) => {
        const full = v?.trim() ? pathOrUrl(v, ctx) : "";
        return full && existsSync(full) && statSync(full).isDirectory() ? undefined : "Not a folder";
      },
    }),
  );
  const typedPath = pathOrUrl(typed, ctx);
  const src = realpathSync(typedPath);
  const root = realpathSync(ctx.root);
  if (inside(src, root)) throw new Error(`${src} is inside this workspace; pick the folder you work in today`);
  const org = ws.orgs.length === 1 ? ws.orgs[0].id : (answer(await p.select({ message: "Import into which organisation?", options: ws.orgs.map((o) => ({ value: o.id, label: o.id })) })) as string);
  const orgDir = join(ctx.root, "orgs", org);

  // Never copy the workspace into itself, also through a symlinked entry; broken links have nothing to copy.
  const found = scanSource(src, readOrgProjects(orgDir));
  const broken = found.filter((e) => !existsSync(e.path));
  if (broken.length) p.log.warn(`Broken links left out: ${broken.map((e) => e.name).join(", ")}`);
  const entries = found.filter((e) => {
    if (!existsSync(e.path)) return false;
    const real = realpathSync(e.path);
    return !inside(root, real) && !inside(real, root);
  });
  if (!entries.length) return p.log.info(`${src} is empty.`);
  const what = (e: Entry) =>
    e.worktreeOf ? `worktree of ${e.worktreeOf}` : e.kind === "data" ? "data" : e.projectId ? `project → ${org}/${e.projectId}` : "project (new)";
  p.note(entries.map((e) => `${e.name} · ${what(e)}`).join("\n"), `Found in ${src.replace(ctx.home, "~")}`);

  const dirs = entries.filter((e) => existsSync(e.path) && statSync(e.path).isDirectory());
  const asProjects = answer(
    await p.multiselect({
      message: "Import these as projects (one agent workspace each)",
      options: dirs.map((e) => ({ value: e.name, label: e.name, hint: what(e) })),
      initialValues: dirs.filter((e) => e.kind === "project").map((e) => e.name),
      required: false,
    }),
  );
  const rest = entries.filter((e) => !asProjects.includes(e.name));
  const asData = rest.length
    ? answer(
        await p.multiselect({
          message: "Copy these to data/ (unticked ones are left out)",
          options: rest.map((e) => ({ value: e.name, label: e.name })),
          initialValues: rest.map((e) => e.name),
          required: false,
        }),
      )
    : [];
  const chosen: Entry[] = [
    ...entries.filter((e) => asProjects.includes(e.name)).map((e) => ({ ...e, kind: "project" as const })),
    ...entries.filter((e) => asData.includes(e.name)).map((e) => ({ ...e, kind: "data" as const, worktreeOf: undefined })),
  ];
  if (!chosen.length) return;
  const orphans = chosen.filter((e) => e.kind === "project" && e.worktreeOf && !asProjects.includes(e.worktreeOf));
  if (orphans.length) {
    p.log.warn(`${orphans.map((e) => e.name).join(", ")}: git worktree of a repo you are not importing; its copy will be disconnected from git (.git → .git.copied) so it cannot change the original.`);
  }
  if (!answer(await p.confirm({ message: `Copy ${asProjects.length} projects and ${asData.length} data entries from ${src.replace(ctx.home, "~")}? Nothing there is changed.` }))) return;

  p.log.step("Copying (large folders can take a few minutes)…");
  const srcAliases = typedPath === src ? [] : [typedPath];
  const report = runImport({ root: ctx.root, org, src, srcAliases, home: ctx.home, run: ctx.run }, chosen, () => {});
  const short = (f: string) => f.replace(`${ctx.root}/`, "");
  p.log.success(`Copied ${report.copied.length} (${chosen.length - report.copied.length} were already here). Git worktree links re-pointed: ${report.worktrees.fixed}; symlinks re-pointed: ${report.links.fixed}.`);
  const list = (items: string[], title: string) => items.length && p.note(items.map(short).join("\n"), title);
  list(report.newProjects, "New projects in your org checkout: commit them to the org repo through its review");
  if (report.paths.rewritten.length) p.log.info(`Local config files re-pointed to the copies: ${report.paths.rewritten.length}`);
  list(report.paths.tracked, "Tracked files still naming the old folder (left as they are; change them in the repo if needed)");
  list(report.paths.stillNaming, "Local files still naming the old folder (paths into entries you did not import)");
  list(report.worktrees.disconnected, "Disconnected from git (their repository was not imported): .git renamed to .git.copied");
  list(report.worktrees.outside, "Worktree records for folders that were not imported (inside the copies' own .git, harmless)");
  list(report.links.outside, "Symlinks still pointing into the old folder (their target was not imported)");
  for (const v of report.venvs) {
    const say = {
      rebuilt: "rebuilt",
      failed: "rebuild failed; the old one is kept as .copied",
      renamed: "no uv.lock or requirements.txt: kept as .copied, recreate it",
      kept: "left as is",
      "names-source": "its requirements still name the old folder: kept as .copied, fix them and recreate it",
    };
    p.log.info(`Python environment ${short(v.venv)}: ${say[v.result]}`);
  }
  for (const f of report.failed) p.log.warn(`${f.ref}: ${f.error}. Retry with ./setup project add ${f.ref}`);
}

/** Runs one screen; marks the step done only when it completes. A failure offers a retry or pauses the setup. */
async function step(ctx: Ctx, id: Step): Promise<void> {
  if (OMP_ONLY.includes(id) && !usesOmp(ctx)) return markDone(ctx.root, id);
  for (;;) {
    try {
      await SCREENS[id](ctx);
      markDone(ctx.root, id);
      return;
    } catch (e) {
      p.log.error((e as Error).message);
      if (!answer(await p.confirm({ message: "Try this step again?" }))) {
        p.cancel(PAUSED);
        process.exit(0);
      }
    }
  }
}

async function tools(ctx: Ctx): Promise<void> {
  const found = Object.fromEntries(["git", "omp", "tern", "pass"].map((t) => [t, Bun.which(t) !== null]));
  p.log.info(Object.entries(found).map(([t, ok]) => `${ok ? "✓" : "·"} ${t}${ok ? "" : " (not found)"}`).join("\n"));
  if (!found.git) throw new Error("git is required; install it and run ./setup again");

  const ws = loadWorkspace(ctx.root);
  let agent = ws.tools?.agent;
  if (!agent) {
    const pick = answer(
      await p.select({
        message: "Which agent will you use?",
        options: [
          { value: "omp", label: "omp", hint: "recommended: full setup" },
          { value: "other", label: "Another agent", hint: "workspace only: no sign-in, drafting, MCP import or routing" },
        ],
        initialValue: "omp",
      }),
    );
    agent = pick === "omp" ? "omp" : answer(await p.text({ message: "Agent name", placeholder: "e.g. claude, codex" })).trim() || "other";
  }
  if (agent === "omp" && !found.omp) {
    if (!answer(await p.confirm({ message: "omp is not installed. Install it with: curl -fsSL https://omp.sh/install | sh ?" }))) {
      throw new Error("omp is required for the full setup");
    }
    if (ctx.run("sh", ["-c", "curl -fsSL https://omp.sh/install | sh"], { cwd: ctx.root, inherit: true }).status !== 0) throw new Error("omp install failed");
    // The installer puts omp in $PI_INSTALL_DIR or ~/.local/bin and only prints a PATH hint; make it visible to this run.
    process.env.PATH = `${process.env.PI_INSTALL_DIR ?? join(ctx.home, ".local", "bin")}:${process.env.PATH}`;
    if (!Bun.which("omp", { PATH: process.env.PATH })) {
      throw new Error("omp was installed but is not on PATH; add its folder (default ~/.local/bin) to PATH and run ./setup again");
    }
  }
  // Re-checked on every run, so installing pass later switches new MCP secrets to pass.
  const usePass = found.pass && passStore(ctx.home, process.env) !== undefined;
  if (!usePass) {
    p.log.warn(
      found.pass
        ? "pass is installed but its store is not set up: run pass init <gpg-id>. Until then, MCP secrets become environment variables."
        : "pass is not installed (brew install pass, or apt install pass, then pass init <gpg-id>). Until then, MCP secrets become environment variables.",
    );
  }
  saveWorkspace(ctx.root, { ...ws, tools: { ...ws.tools, terminal: found.tern ? "tern" : "plain", secrets: usePass ? "pass" : "env", agent } });
}

// No p.spinner() around blocking child processes: it never animates (the event loop is blocked) and its raw terminal
// mode turns Ctrl+C and git/ssh password prompts into plain characters. A log line before the call keeps both working.
async function signin(ctx: Ctx): Promise<void> {
  p.log.step("Checking that omp can reach a model…");
  if (smoke(ctx.run, ctx.root)) return p.log.success("omp answered");
  p.log.warn("No working provider yet. Sign in with omp (it shows its own provider list).");
  login(ctx.run, ctx.root);
  p.log.step("Checking again…");
  if (!smoke(ctx.run, ctx.root)) throw new Error("Sign-in did not work; run `omp login`, then ./setup again");
  p.log.success("omp answered");
}

async function org(ctx: Ctx): Promise<void> {
  const orgs = loadWorkspace(ctx.root).orgs;
  if (orgs.length) p.log.info(`Organisations: ${orgs.map((o) => o.id).join(", ")}`);
  const choice = answer(
    await p.select({
      message: "Organisation repo",
      options: [
        ...(orgs.length ? [{ value: "keep", label: "Keep" }] : []),
        { value: "add", label: orgs.length ? "Add another" : "Add one", hint: "a private repo made from core/templates/org" },
        ...(orgs.length ? [] : [{ value: "skip", label: "Skip", hint: "no projects until you add one" }]),
      ],
      initialValue: orgs.length ? "keep" : "add",
    }),
  );
  if (choice !== "add") return;
  const url = answer(await p.text({ message: "Git URL or local path of the org repo", validate: (v) => (v?.trim() ? undefined : "Required") }));
  p.log.success(`Added org ${orgAdd(ctx.root, pathOrUrl(url, ctx), ctx.core)}`);
}

async function projects(ctx: Ctx): Promise<void> {
  const ws = loadWorkspace(ctx.root);
  for (const o of ws.orgs) {
    const dir = join(ctx.root, "orgs", o.id, "projects");
    const offered = subdirs(dir).filter((id) => existsSync(join(dir, id, "project.yml"))).sort();
    const added = ws.projects.filter((x) => x.org === o.id).map((x) => x.id);
    if (added.length) p.log.info(`${o.id}: already added ${added.join(", ")}`);
    const rest = offered.filter((id) => !added.includes(id));
    if (!rest.length) continue;
    const picked = answer(
      await p.multiselect({
        message: `${o.id}: which projects do you work on?`,
        options: rest.map((id) => ({ value: id, label: String(field(yaml(join(dir, id, "project.yml")), "name") ?? id), hint: id })),
        required: false,
      }),
    );
    const said = { cloned: "cloned", present: "already there, left as is", created: "created empty (no url: put its files there)" };
    for (const id of picked) {
      p.log.step(`Setting up ${o.id}/${id}…`);
      const { repos } = projectAdd(ctx.root, `${o.id}/${id}`);
      p.log.success(`${o.id}/${id}: ${repos.map((r) => `${r.name} ${said[r.status]}`).join(", ")}`);
    }
  }
}

/** Role ids available to a project at core, org and project level, with the first description found. */
function roleOptions(ctx: Ctx, orgId: string, project: string): { value: string; label: string; hint?: string }[] {
  const dirs = [join(ctx.root, "orgs", orgId, "projects", project, "roles"), join(ctx.root, "orgs", orgId, "roles"), join(ctx.core, "workflow", "roles")];
  const ids = [...new Set(dirs.flatMap((d) => subdirs(d).filter((id) => existsSync(join(d, id, "role.yml")))))].sort();
  return ids.map((id) => {
    const desc = dirs.map((d) => field(yaml(join(d, id, "role.yml")), "description")).find((x) => typeof x === "string") as string | undefined;
    return { value: id, label: id, hint: desc };
  });
}

async function roles(ctx: Ctx): Promise<void> {
  for (const proj of loadWorkspace(ctx.root).projects) {
    const ref = `${proj.org}/${proj.id}`;
    const options = roleOptions(ctx, proj.org, proj.id).filter((o) => !proj.roles.includes(o.value));
    if (proj.roles.length) p.log.info(`${ref}: agents ${proj.roles.join(", ")}`);
    if (!options.length) continue;
    const picked = answer(await p.multiselect({ message: `${ref}: which agents do you want?`, options, required: false }));
    for (const r of picked) {
      try {
        roleAdd(ctx.root, ctx.core, ref, r);
        p.log.success(`${ref}: ${r} agent generated`);
      } catch (e) {
        p.log.warn(`${ref}: ${r} refused: ${(e as Error).message}`);
      }
    }
  }
}

async function context(ctx: Ctx): Promise<void> {
  const { done } = loadProgress(ctx.root);
  for (const proj of loadWorkspace(ctx.root).projects) {
    const ref = `${proj.org}/${proj.id}`;
    if (done.includes(`context:${ref}`)) continue;
    const file = join(ctx.root, "orgs", proj.org, "projects", proj.id, "context.md");
    const current = existsSync(file) ? readFileSync(file, "utf8").trim() : "";
    const lines = current ? current.split("\n").length : 0;
    // Org context is curated and reviewed in the org repo: keep it unless the engineer asks to replace it.
    if (current) p.note(current.split("\n").slice(0, 8).join("\n") + (lines > 8 ? `\n… (${lines} lines)` : ""), `Current context.md for ${ref}`);
    const ask = current ? `Draft a new context for ${ref} with omp?` : `Draft context for ${ref} with omp?`;
    if (!answer(await p.confirm({ message: `${ask} (it reads the repo; nothing is saved without your yes)`, initialValue: !current }))) {
      markDone(ctx.root, `context:${ref}`);
      continue;
    }
    p.log.step(`omp is reading ${proj.name} (up to 2 minutes)…`);
    const text = draft(ctx.run, ctx.core, repoDir(ctx.root, ref), CONTEXT_PROMPT);
    if (!text) {
      p.log.warn(`No draft for ${ref} (omp failed or timed out); try again later from this step`);
      continue;
    }
    p.note(text, `Draft context.md for ${ref}`);
    const save = current ? `Replace the current context.md (${lines} lines) with this draft?` : "Save it?";
    if (answer(await p.confirm({ message: save, initialValue: !current }))) {
      saveContext(ctx.root, ctx.core, ref, text);
      p.log.success(`Saved ${file}; agents refreshed. Commit it to the org repo through its review.`);
    }
    markDone(ctx.root, `context:${ref}`);
  }
}

async function mcp(ctx: Ctx): Promise<void> {
  const ws = loadWorkspace(ctx.root);
  const ompFile = join(ctx.home, ".omp", "agent", "mcp.json");
  const inOmp = Object.keys((field(existsSync(ompFile) ? JSON.parse(readFileSync(ompFile, "utf8")) : {}, "mcpServers") ?? {}) as object);
  const orgDirs = ws.orgs.map((o) => join(ctx.root, "orgs", o.id, "mcp"));
  const blocked = orgDirs.flatMap((d) => list(yaml(join(d, "block.yml")), "servers")).map((g) => new RegExp(`^${g.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`));
  const allowed = orgDirs.flatMap((d) => list(yaml(join(d, "allow.yml")), "servers"));
  const found = scanServers(ctx.home);
  if (!found.length) return p.log.info("No MCP servers found in other agents' configs.");

  const status = (name: string) =>
    inOmp.includes(name) ? "already in omp" : blocked.some((re) => re.test(name)) ? "blocked by your org" : allowed.length && !allowed.includes(name) ? "not in your org's allow list" : "can be added";
  p.note(found.map((f) => `${f.name} · ${f.source.replace(ctx.home, "~")} · ${status(f.name)}`).join("\n"), "MCP servers in other agents");
  const candidates = found.filter((f, i) => found.findIndex((g) => g.name === f.name) === i && !inOmp.includes(f.name) && !blocked.some((re) => re.test(f.name)));
  if (!candidates.length) return;
  const picked = answer(
    await p.multiselect({
      message: "Add which ones to omp? (secrets are written as references, never copied)",
      options: candidates.map((f) => ({ value: f.name, label: f.name, hint: status(f.name) })),
      required: false,
    }),
  );
  if (!picked.length) return;
  const secrets = ws.tools?.secrets === "pass" ? "pass" : "env";
  const folder = `work/${ws.orgs[0]?.id ? `${ws.orgs[0].id}/` : ""}mcp`;
  const prefix = secrets === "pass" ? answer(await p.text({ message: "pass folder for these secrets (<folder>/<server>/<key>)", initialValue: folder })).trim() || folder : "";
  const later: string[] = [];
  for (const name of picked) {
    const f = candidates.find((c) => c.name === name);
    if (!f) continue;
    const imported = toOmp(name, f.entry, secrets, prefix);
    if ("skip" in imported) {
      p.log.warn(`${name}: skipped, it ${imported.skip}`);
      continue;
    }
    p.note(JSON.stringify(imported.entry, null, 2), `${name} for ${ompFile.replace(ctx.home, "~")}`);
    if (!answer(await p.confirm({ message: `Add ${name} to omp?` }))) continue;
    addToOmp(ompFile, name, imported.entry);
    p.log.success(`Added ${name}`);
    for (const s of imported.store) {
      if (secrets === "env") {
        later.push(`export ${s.ref}='<full value>'`);
        continue;
      }
      // pass prompts for the value itself (hidden, typed twice); the wizard never sees it.
      if (s.note) p.log.info(`${s.ref}: ${s.note}`);
      const now = answer(await p.confirm({ message: `Store ${s.ref} in pass now?`, initialValue: true }));
      if (now && ctx.run("pass", ["insert", s.ref], { cwd: ctx.root, inherit: true }).status === 0) p.log.success(`Stored ${s.ref}`);
      else later.push(`pass insert ${s.ref}${s.note ? `   # ${s.note}` : ""}`);
    }
  }
  if (later.length) p.note(later.join("\n"), secrets === "pass" ? "Still to store in pass" : "Set these environment variables (e.g. in your shell profile)");
}

async function routing(ctx: Ctx): Promise<void> {
  // Asked, never assumed: jev is a paid OpenRouter model. Skipped when jev is already the judge and usable.
  if (!(isJev(modelRoles(ctx.run, ctx.root).judge ?? "") && jevUsable(ctx.run, ctx.root))) {
    p.log.info(`omp's judge model ranks find results and runs judged rules. omp is tuned for TypeSafe jev (${JEV_JUDGE}), a paid OpenRouter model.`);
    if (answer(await p.confirm({ message: "Use TypeSafe jev as your omp judge model? (needs an OpenRouter account: omp opens OpenRouter's sign-in in your browser; sets modelRoles.judge in ~/.omp/agent/config.yml, other roles kept)", initialValue: false }))) {
      if (!jevUsable(ctx.run, ctx.root)) login(ctx.run, ctx.root, "openrouter");
      if (!jevUsable(ctx.run, ctx.root)) p.log.warn("OpenRouter is not signed in yet, so the judge is unchanged; run omp login openrouter, then ./setup routing");
      else if (setJevJudge(ctx.run, ctx.root)) p.log.success("Judge set to TypeSafe jev");
      else p.log.warn(`That failed; set it by hand: omp config set modelRoles '{…, "judge": "${JEV_JUDGE}"}'`);
    }
  }
  const reports = usage(ctx.run, ctx.root);
  if (reports?.length) {
    p.note(Object.entries(usageLines(reports)).map(([k, v]) => `${k}: ${v.join(", ")}`).join("\n"), "Usage per provider");
  } else p.log.info("omp reports no usage for your providers, so usage-based routing has nothing to go on.");

  const current = loadWorkspace(ctx.root).routing;
  const deps = { run: ctx.run, agentDir: join(ctx.home, ".omp", "agent") };
  const own = hasOwnRouting(ctx.run, ctx.root, join(ctx.home, ".omp", "agent"));
  const choice = answer(
    await p.select({
      message: "Model routing for project agents",
      options: current
        ? [
            { value: "keep", label: "Keep the current routing" },
            { value: "set", label: "Change it" },
            { value: "off", label: "Turn it off", hint: "agents use your own omp setup" },
          ]
        : [
            { value: "keep", label: own ? "Keep my setup (routing off)" : "Leave it off", hint: own ? "your omp already has fallback chains or a router" : "agents use your omp defaults" },
            { value: "set", label: "Set up usage-based routing", hint: own ? "yours is switched off for project agents, or used instead of the workspace's" : "switch provider before a limit is reached" },
          ],
      initialValue: current || own || !reports?.length ? "keep" : "set",
    }),
  );
  // The engineer's own routers keep their place in the list; newly detected ones join them.
  const askRouter = async () => {
    const candidates = detectOwnRouters([join(deps.agentDir, "extensions")], pluginExtensionEntries(ctx.run, ctx.root));
    if (!candidates.length) return;
    const names = candidates.join(", ");
    const router = answer(
      await p.select({
        message: `You already route subagents with ${names}. Which router should project agents use?`,
        options: [
          { value: "workspace", label: "The workspace's router", hint: `yours (${names}) is switched off for project agents only` },
          { value: "own", label: "Yours", hint: "no workspace router for project agents" },
        ],
        initialValue: "workspace",
      }),
    );
    const recorded = loadWorkspace(ctx.root).routing?.ownRouters ?? [];
    routingRouter(ctx.root, ctx.core, router, [...new Set([...recorded, ...candidates])], deps);
  };
  if (choice === "off") {
    routingOff(ctx.root, ctx.core, deps);
    return p.log.success("Routing off; agents regenerated");
  }
  if (choice === "keep") {
    if (current && current.ownRouters === undefined) await askRouter();
    return;
  }
  if (choice !== "set") return;

  const proposal = proposeRouting(reports ?? [], modelRoles(ctx.run, ctx.root), ["default", "task", "slow", "smol"], catalog(ctx.run, ctx.root));
  for (const role of ["default", "task", "slow", "smol"]) {
    const models = answer(
      await p.text({
        message: `Models for ${role}, in order (comma-separated; empty = not routed)`,
        initialValue: (current?.roles[role] ?? proposal[role] ?? []).join(", "),
      }),
    )
      .split(",")
      .map((m) => m.trim())
      .filter(Boolean);
    if (models.length) routingSet(ctx.root, ctx.core, role, models, deps);
    else routingClear(ctx.root, ctx.core, role, deps);
  }
  if (!loadWorkspace(ctx.root).routing) return;
  const r = loadWorkspace(ctx.root).routing;
  if (answer(await p.confirm({ message: `Change the thresholds (skip a provider at ${r?.short}% of its short window, ${r?.week}% of its weekly)?`, initialValue: false }))) {
    const num = async (message: string, v: number) => Number(answer(await p.text({ message, initialValue: String(v) })));
    routingLimits(ctx.root, ctx.core, await num("Short-window limit (%)", r?.short ?? 95), await num("Weekly limit (%)", r?.week ?? 80), deps);
  }
  await askRouter();
  p.log.success("Routing set; agents regenerated");
}

async function delegation(ctx: Ctx): Promise<void> {
  p.note(
    "Main (omp in the workspace root) can hand work to your project agents: it asks them questions, delegates tasks and dispatches them,\nand each agent runs in its own Tern pane. Agents launch with one extra omp extension; nothing is written into ~/.omp.",
    "Delegation",
  );
  if (!Bun.which("omp") || !Bun.which("tern")) return p.log.info("Delegation needs both omp and Tern, and one is not installed; turn it on later with ./setup delegation on");
  const saved = loadWorkspace(ctx.root).delegation;
  const on = answer(await p.confirm({ message: "Turn on delegation from Main to project agents?", initialValue: saved === undefined ? true : delegationEnabled(loadWorkspace(ctx.root)) }));
  if (!on) return delegationOff(ctx.root, ctx.core);
  delegationOn(ctx.root, ctx.core);
  p.log.info(`Tern plugin: ${ternLinkCommand(ctx.core)}`);
  if (answer(await p.confirm({ message: "Run it now?", initialValue: true }))) {
    if (ctx.run("tern", ternLinkArgs(ctx.core), { cwd: ctx.root }).status !== 0) p.log.warn(`That failed; run: ${ternLinkCommand(ctx.core)}`);
  } else p.log.warn(`Verify stays red until you run: ${ternLinkCommand(ctx.core)}`);
}

async function dashboard(ctx: Ctx): Promise<void> {
  p.note(
    "A live screen inside Tern, \"Agents board\": every omp agent on this machine with its state, subagents and delegations, the roles and subagent types,\nand your providers' usage limits with the routing settings. Click an agent to focus its pane. It only reads; the one thing it can run is ./setup routing limits, after you confirm.",
    "Agents board",
  );
  if (!Bun.which("omp") || !Bun.which("tern")) return p.log.info("The agents board needs both omp and Tern, and one is not installed; turn it on later with ./setup dashboard on");
  const on = answer(await p.confirm({ message: "Turn on the agents board?", initialValue: dashboardEnabled(ctx.home) || !loadProgress(ctx.root).done.includes("dashboard") }));
  if (!on) {
    dashboardOff(ctx.home);
    if (ctx.run("tern", ["plugin", "list", "--json"], { cwd: ctx.root }).stdout.includes("agents-board")) p.log.info(`To remove the Tern plugin too: ${ternUnlinkCommand}`);
    return;
  }
  dashboardOn(ctx.home, process.execPath, Bun.which);
  p.log.info(`Tern plugin: ${dashboardLinkCommand(ctx.core)}`);
  if (answer(await p.confirm({ message: "Run it now?", initialValue: true }))) {
    if (ctx.run("tern", dashboardLinkArgs(ctx.core), { cwd: ctx.root }).status !== 0) p.log.warn(`That failed; run: ${dashboardLinkCommand(ctx.core)}`);
  } else p.log.warn(`Verify stays red until you run: ${dashboardLinkCommand(ctx.core)}`);
}

async function vault(ctx: Ctx): Promise<void> {
  const notes = loadWorkspace(ctx.root).notes;
  if (notes?.kind === "vault") p.log.info(`Vault: ${notes.path}`);
  const found = findVaults(ctx.home);
  const choice = answer(
    await p.select({
      message: "Notes vault",
      options: [
        ...(notes?.kind === "vault" ? [{ value: "keep", label: "Keep" }] : []),
        ...found.map((v) => ({ value: `use:${v}`, label: v.replace(ctx.home, "~") })),
        { value: "path", label: "Type a path" },
        { value: "new", label: "Create a new one", hint: "default folders: Decisions, People, Projects, …" },
        { value: "none", label: "No vault" },
      ],
      initialValue: notes?.kind === "vault" ? "keep" : found.length ? `use:${found[0]}` : "none",
    }),
  );
  if (choice === "keep") return;
  if (choice === "none") {
    const ws = loadWorkspace(ctx.root);
    return saveWorkspace(ctx.root, { ...ws, notes: { kind: "none" } });
  }
  const typed = choice.startsWith("use:") ? choice.slice(4) : answer(await p.text({ message: "Vault folder", validate: (v) => (v?.trim() ? undefined : "Required") }));
  const used = choice === "new" ? newVault(ctx.root, typed, ctx.core, ctx.callerCwd) : useVault(ctx.root, typed, ctx.callerCwd, ctx.core);
  p.note(Object.entries(used.folders ?? {}).map(([k, v]) => `${k} → ${v}`).join("\n") || "no matching folders", `Vault ${used.path}`);
}

/** The value a data-source field has now (merged view), for the override prompt. */
function currentValue(ds: DataSources, kind: "site" | "datasource", id: string, field: string): string {
  if (kind === "site") {
    const probe = ds.sites.find((s) => s.id === id)?.probe;
    return String(field === "probe.port" ? probe?.port : probe?.host);
  }
  const d = ds.datasources[id];
  return (field.startsWith("hosts.") ? d?.hosts[field.slice(6)] : d?.[field as "engine" | "database" | "account" | "password"]) ?? "";
}

async function datasources(ctx: Ctx): Promise<void> {
  const orgs = orgsWithDataSources(ctx.root);
  if (!orgs.length) return p.log.info("No data sources declared by your orgs.");
  for (const org of orgs) {
    for (;;) {
      const ds = loadDataSources(ctx.root, ctx.home, org)!;
      p.note(showLines(ds).join("\n"), `Data sources · ${org}`);
      const choice = answer(
        await p.select({
          message: `Data sources for ${org}`,
          options: [
            { value: "use", label: "Use as is", hint: "write ~/.agent-workspace/datasources" },
            { value: "override", label: "Override a value", hint: "kept on this machine only" },
            { value: "skip", label: "Skip" },
          ],
        }),
      );
      if (choice === "skip") break;
      if (choice === "override") {
        const target = answer(
          await p.select({
            message: "Which one?",
            options: [...ds.sites.map((s) => ({ value: `site:${s.id}`, label: `site ${s.id}` })), ...Object.keys(ds.datasources).map((n) => ({ value: `datasource:${n}`, label: n }))],
          }),
        ) as string;
        const [kind, id] = target.split(":") as ["site" | "datasource", string];
        const fields = kind === "site" ? ["probe.host", "probe.port"] : ["engine", "database", "account", "password", ...ds.sites.map((s) => `hosts.${s.id}`)];
        const field = answer(await p.select({ message: "Which field?", options: fields.map((f) => ({ value: f, label: f === "password" ? "password (pass path, e.g. work/acme/db/svc)" : f })) })) as string;
        const now = currentValue(ds, kind, id, field);
        const value = answer(
          await p.text({
            message: field === "password" ? `New pass path for ${id} (the path in pass, never the password)` : `New ${field} for ${id}`,
            placeholder: now,
            validate: (v) => overrideError(field, v ?? ""),
          }),
        );
        const file = localFile(ctx.home);
        const before = existsSync(file) ? readFileSync(file, "utf8") : undefined;
        setOverride(ctx.home, org, kind, id, field, value);
        try {
          loadDataSources(ctx.root, ctx.home, org);
        } catch (e) {
          if (before === undefined) rmSync(file, { force: true });
          else writeFileSync(file, before);
          p.log.error(e instanceof Error ? e.message : String(e));
        }
        continue;
      }
      const later: string[] = [];
      const missing = [...new Set(missingPassPaths(ds, ctx.home, process.env))];
      const havePass = passStore(ctx.home, process.env) !== undefined;
      if (missing.length && !havePass) p.log.warn("pass is not set up: install it and run pass init <gpg-id>");
      for (const path of missing) {
        if (!havePass) {
          later.push(`pass insert ${path}`);
          continue;
        }
        const now = answer(await p.confirm({ message: `pass has no ${path}. Store it now? (you type it into pass)` }));
        if (now && ctx.run("pass", ["insert", path], { cwd: ctx.root, inherit: true }).status === 0) p.log.success(`Stored ${path}`);
        else later.push(`pass insert ${path}`);
      }
      if (later.length) p.note(later.join("\n"), "Run later");
      p.log.success(`Wrote ${writeGenerated(ctx.core, ctx.home, org, ds).replace(ctx.home, "~")}`);
      break;
    }
  }
}

async function verifyScreen(ctx: Ctx): Promise<void> {
  for (;;) {
    const checks = [...verify(ctx.root), ...(usesOmp(ctx) ? judgeChecks(ctx.run, ctx.root) : []), ...delegationChecks(ctx.root, ctx.core, ctx.home, ctx.run), ...dashboardChecks(ctx.root, ctx.core, ctx.home, ctx.run), ...dockerChecks(ctx.root, ctx.core, ctx.home), ...passChecks(ctx.home, process.env), ...datasourcesChecks(ctx.root, ctx.core, ctx.home, process.env)];
    p.note(checks.map((c) => `${c.ok ? "✓" : "✗"} ${c.check}${c.ok || !c.detail ? "" : ` — ${c.detail}`}`).join("\n"), "Verify");
    if (checks.every((c) => c.ok)) return;
    const back = answer(
      await p.select({
        message: "Some checks failed. Go back to a step?",
        options: [{ value: "continue", label: "Continue anyway" }, ...EDITABLE.filter((s) => s !== "verify").map((s) => ({ value: s, label: s }))],
        initialValue: "continue",
      }),
    );
    if (back === "continue") return;
    await step(ctx, back as Step);
  }
}

async function finish(ctx: Ctx): Promise<void> {
  const ws = loadWorkspace(ctx.root);
  const agents = ws.projects.flatMap((x) => x.roles.map((r) => `${x.org}/${x.id}/${r}`));
  const launch = (a: string) => String(field(field(yaml(join(ctx.root, "agents", a, "agent.yml")), "launch"), "omp") ?? "");
  p.note(
    [
      `Organisations: ${ws.orgs.map((o) => o.id).join(", ") || "none"}`,
      `Projects: ${ws.projects.map((x) => `${x.org}/${x.id}`).join(", ") || "none"}`,
      `Routing: ${ws.routing ? Object.keys(ws.routing.roles).join(", ") : "off"}`,
      `Delegation: ${delegationEnabled(ws) ? "on" : "off"}`,
      `Agents board: ${dashboardEnabled(ctx.home) ? "on" : "off"}`,
      `Vault: ${ws.notes?.kind === "vault" ? ws.notes.path : "none"}`,
    ].join("\n"),
    "Your workspace",
  );
  if (agents.length) {
    p.note(
      agents.map((a) => (usesOmp(ctx) ? `${a}\n  ${launch(a)}` : `${a}: open your agent in its cwd with role.md (agents/${a}/)`)).join("\n"),
      "Start a project agent",
    );
  }
}

/** The VM memory budget docker-ops admits every local stack against; writes only ~/.agent-workspace/docker/budget.yml. */
async function docker(ctx: Ctx): Promise<void> {
  const info = ctx.run("docker", ["info", "--format", "{{.OperatingSystem}}\t{{.MemTotal}}"], { cwd: ctx.root, timeoutMs: 20000 });
  if (info.status !== 0) return p.log.info("No Docker engine answers; skipped. Start it, then run ./setup and pick this step.");
  const [engine, bytes] = info.stdout.trim().split("\t");
  const vmMib = Math.floor(Number(bytes) / 1048576);
  const shown = budgetFile(ctx.home).replace(ctx.home, "~");
  p.note(
    [
      `Engine ${engine}: its VM has ${vmMib} MiB; this machine has ${Math.floor(totalmem() / 1048576)} MiB.`,
      "Every container and the local Kubernetes cluster share that VM. docker-ops starts a stack only when it has a",
      `budget in ${shown} and fits next to what already runs, so one stack can't get every project's processes killed.`,
    ].join("\n"),
    "Local containers",
  );
  // Rewriting it would drop budgets and ttl_days the engineer or docker-ops added since.
  if (!budgetUnset(ctx.home)) {
    p.log.info(`${shown} is already set up; kept as it is (edit it directly to change it).`);
    return markStacks(ctx);
  }

  const kube = ctx.run("kubectl", ["config", "view", "-o", "json"], { cwd: ctx.root, timeoutMs: 20000 });
  const contexts = kube.status === 0 ? localContexts(JSON.parse(kube.stdout || "{}")) : [];
  const kube_context = contexts.length
    ? (answer(
        await p.select({
          message: "Which local Kubernetes cluster may docker-ops use? (only clusters on this machine are listed)",
          options: [...contexts.map((c) => ({ value: c, label: c })), { value: "", label: "None", hint: "no Kubernetes" }],
          initialValue: contexts[0],
        }),
      ) as string)
    : "";

  const reserve = answer(
    await p.text({
      message: "MiB kept free in the VM for start-up spikes",
      initialValue: "2048",
      validate: (v) => (/^\d+$/.test(v ?? "") && Number(v) < vmMib ? undefined : `a whole number below ${vmMib}`),
    }),
  );

  const budgets: Record<string, number> = {};
  const ps = ctx.run("docker", ["ps", "--format", '{{.Names}}\t{{.Label "com.docker.compose.project"}}\t{{.Label "io.kubernetes.pod.namespace"}}'], { cwd: ctx.root, timeoutMs: 20000 });
  const stats = ctx.run("docker", ["stats", "--no-stream", "--format", "{{.Name}}\t{{.MemUsage}}"], { cwd: ctx.root, timeoutMs: 60000 });
  const seeds = ps.status === 0 && stats.status === 0 ? seedBudgets(ps.stdout.split("\n").filter(Boolean), stats.stdout.split("\n").filter(Boolean)) : {};
  if (Object.keys(seeds).length && answer(await p.confirm({ message: `Give the ${Object.keys(seeds).length} stacks running now a budget? (their current use, rounded up; you confirm each)`, initialValue: false }))) {
    for (const [stack, mib] of Object.entries(seeds)) {
      const v = answer(await p.text({ message: `Budget for ${stack} in MiB (empty: none, docker-ops asks at its next start)`, initialValue: String(mib), validate: (x) => (!x || /^\d+$/.test(x) ? undefined : "a whole number, or empty") }));
      if (v) budgets[stack] = Number(v);
    }
  }

  const reaper = answer(
    await p.confirm({
      message: "Turn the reaper on? It stops stacks marked ephemeral 10 minutes after no session uses them (never keep or unmarked ones, never compose volumes). Off: it only reports.",
      initialValue: false,
    }),
  );

  writeBudget(ctx.home, join(ctx.core, "adapters", "agent", "omp", "docker-ops", "budget.template.yml"), { reserve_mib: Number(reserve), kube_context, budgets, reaper });
  p.log.success(`Wrote ${shown}`);
  await markStacks(ctx);
  p.note(
    "The VM size is the engine's own setting, and changing it restarts every container: OrbStack `orb config set memory_mib <MiB>`, Colima `colima start --memory <GiB>`, Docker Desktop Settings → Resources.",
    "VM memory",
  );
}

/** Sessions started outside the workspace load the reaper only through a user loader in omp's own extensions folder. */
async function offerUserLoader(ctx: Ctx): Promise<void> {
  const entry = join(ctx.core, "adapters", "agent", "omp", "docker-ops", "index.ts");
  const loader = join(ctx.home, ".omp", "agent", "extensions", "docker-ops.ts");
  if (existsSync(loader) && readFileSync(loader, "utf8").includes(entry)) return;
  if (existsSync(loader)) return p.log.warn(`${loader} exists but does not load ${entry}; left as it is.`);
  const add = answer(await p.confirm({ message: `Load the reaper in omp sessions started outside the workspace too? (writes ${loader.replace(ctx.home, "~")})`, initialValue: true }));
  if (!add) return;
  mkdirSync(join(loader, ".."), { recursive: true });
  writeFileSync(loader, `export { default } from ${JSON.stringify(entry)};\n`);
  p.log.success(`Wrote ${loader.replace(ctx.home, "~")}`);
}

/** keep or ephemeral for each running stack that has no mode yet (modes.yml, read by the reaper). */
async function markStacks(ctx: Ctx): Promise<void> {
  const dir = join(ctx.home, ".agent-workspace", "docker");
  await offerUserLoader(ctx);
  const modes = readModes(dir);
  const keepList = existsSync(join(dir, "keep.yml")) ? ((Bun.YAML.parse(readFileSync(join(dir, "keep.yml"), "utf8")) as { projects?: string[] } | null)?.projects ?? []) : [];
  const ps = ctx.run("docker", ["ps", "--format", '{{.Names}}\t{{.Label "com.docker.compose.project"}}\t{{.Label "io.kubernetes.pod.namespace"}}\t{{.Label "aw.mode"}}'], { cwd: ctx.root, timeoutMs: 20000 });
  if (ps.status !== 0) return;
  const labels: Record<string, string> = {};
  for (const l of ps.stdout.split("\n").filter(Boolean)) {
    const [n, proj, ns, label] = l.split("\t");
    const s = proj || (ns ? `ns/${ns}` : `ctr/${n}`);
    labels[s] = label === "keep" || !labels[s] ? (label ?? "") : labels[s];
  }
  const system = ["ns/kube-system", "ns/kube-public", "ns/kube-node-lease", "ns/default"];
  const stacks = Object.keys(labels).filter((s) => !modes[s] && !keepList.includes(s) && !system.includes(s));
  if (!stacks.length) return;
  // nothing selected keeps everything: a stack is only ever made stoppable on purpose; a stack labelled ephemeral starts selected
  const ephemeral = answer(
    await p.multiselect({
      message: "Which running stacks may the reaper stop once no session uses them? (the others are kept; space to toggle)",
      options: stacks.map((s) => ({ value: s, label: s, ...(labels[s] ? { hint: `labelled ${labels[s]}` } : {}) })),
      initialValues: stacks.filter((s) => labels[s] === "ephemeral"),
      required: false,
    }),
  ) as string[];
  for (const s of stacks) setMode(dir, s, ephemeral.includes(s) ? "ephemeral" : "keep");
  p.log.success(`Marked ${ephemeral.length} ephemeral, ${stacks.length - ephemeral.length} keep in ${join(dir, "modes.yml").replace(ctx.home, "~")}`);
}

const SCREENS: Record<Step, (ctx: Ctx) => Promise<void>> = {
  tools,
  signin,
  org,
  import: importScreen,
  projects,
  roles,
  context,
  mcp,
  routing,
  delegation,
  dashboard,
  vault,
  datasources,
  docker,
  verify: verifyScreen,
  finish,
};

async function walk(ctx: Ctx, from: Step): Promise<void> {
  for (const s of STEPS.slice(STEPS.indexOf(from))) await step(ctx, s);
}

async function launchMain(ctx: Ctx): Promise<void> {
  if (!usesOmp(ctx)) return p.outro(`Open your agent in ${ctx.root}.`);
  if (answer(await p.confirm({ message: "Launch the Main session now? (./omp in the workspace root)", initialValue: true }))) {
    p.outro("Starting omp");
    ctx.run(join(ctx.root, "omp"), [], { cwd: ctx.root, inherit: true });
  } else p.outro(`Start it later with: cd ${ctx.root} && ./omp`);
}

export async function runWizard(ctx: Ctx): Promise<void> {
  p.intro("agent-workspace setup");
  await step(ctx, "tools");
  await step(ctx, "signin");

  const started = loadProgress(ctx.root).done.some((d) => d !== "tools" && d !== "signin");
  if (!started) {
    await walk(ctx, "org");
    return launchMain(ctx);
  }
  for (;;) {
    const next = nextStep(ctx.root);
    const choice = answer(
      await p.select({
        message: next ? "Your setup was interrupted" : "Your workspace is set up",
        options: next
          ? [
              { value: "resume", label: `Resume at ${next}` },
              { value: "all", label: "Go through all steps again", hint: "keeps everything set up" },
              { value: "pick", label: "Pick one step" },
              { value: "exit", label: "Exit" },
            ]
          : [
              { value: "pick", label: "Change one step" },
              { value: "all", label: "Go through all steps again", hint: "keeps everything set up" },
              { value: "launch", label: "Launch the Main session" },
              { value: "exit", label: "Exit" },
            ],
        initialValue: next ? "resume" : "pick",
      }),
    );
    if (choice === "exit") return p.outro("Bye");
    if (choice === "launch") return launchMain(ctx);
    if (choice === "resume" && next) {
      await walk(ctx, next);
      return launchMain(ctx);
    }
    if (choice === "all") {
      restart(ctx.root);
      await walk(ctx, "org");
      return launchMain(ctx);
    }
    const picked = answer(await p.select({ message: "Which step?", options: EDITABLE.map((s) => ({ value: s, label: s })) }));
    await step(ctx, picked as Step);
  }
}

/** Runs one wizard step on its own (./setup datasources); progress is recorded as usual. */
export async function runSingleStep(ctx: Ctx, id: Step): Promise<void> {
  p.intro(`agent-workspace setup · ${id}`);
  await step(ctx, id);
  p.outro("Done.");
}
