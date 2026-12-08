import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { Dirent } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { loadChain, mergeChain, type ResolvedRole } from "./roles";
import { disabledExtensions, pluginExtensionEntries, spawnRunner, type Runner } from "./omp";

export interface Workspace {
  tools?: { agent?: string; terminal?: string; secrets?: string };
  models?: Record<string, string>;
  orgs: { id: string; url: string }[];
  projects: { org: string; id: string; name: string; roles: string[] }[];
  notes?: { kind: "none" | "vault"; path?: string; folders?: Record<string, string> };
  /** Usage-based model routing for project agents (omp). Absent = off: agents use the engineer's own omp setup. */
  routing?: Routing;
  /** Main→project-agent delegation: agents launch with the delegation extension. Absent = off. */
  delegation?: "on" | "off" | boolean;
  /** Agents end each final reply with a `status: … · next: …` line for the agents board. Absent = off. */
  worklog?: "on" | "off" | boolean;
  /** Wizard progress (see progress.ts); ./setup subcommands other than ./setup datasources never change it. */
  setup?: { done: string[]; finished: boolean };
}

/** short/week: percent used at which a provider is skipped; roles: omp model role → models in preference order. */
interface Routing {
  /** Which router picks subagent models for project agents; absent = workspace. */
  router?: "workspace" | "own";
  /** The engineer's own router extension module names, switched off for project agents when router is workspace. */
  ownRouters?: string[];
  short: number;
  week: number;
  roles: Record<string, string[]>;
}

/** Seams for the omp calls routing makes (config get, plugin list); tests inject fakes so no real home is read. */
export interface RoutingDeps {
  run?: Runner;
  agentDir?: string;
}

interface ProjectFile {
  id: string;
  name: string;
  /** No url: a folder the engineer provides (e.g. not a git repo); ./setup only creates it empty. */
  repos: { name: string; url?: string; default?: boolean }[];
  test?: Record<string, string>;
}

const ID = /^[a-z][a-z0-9-]{0,31}$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
/** Tools that write files in omp; a read-only role denies all of them. */
const FILE_WRITERS = ["edit", "write", "ast_edit"];
/** Model role used for a tier when workspace.yml has no model for it (omp: --model @<role>). */
const OMP_TIER_ROLE: Record<string, string> = { default: "@default", task: "@task", review: "@slow" };

const yaml = (file: string): unknown => Bun.YAML.parse(readFileSync(file, "utf8"));
const writeYaml = (file: string, value: unknown) => writeFileSync(file, Bun.YAML.stringify(value, null, 2));
export const shq = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

function checkId(kind: string, value: string): string {
  if (!ID.test(value)) throw new Error(`${kind} "${value}": must be lowercase letters, digits and dashes`);
  return value;
}

function checkName(kind: string, value: unknown): string {
  if (typeof value !== "string" || !NAME.test(value)) {
    throw new Error(`${kind} name "${String(value)}" must be letters, digits, dots, dashes or underscores`);
  }
  return value;
}

function stringList(file: string, key: string): string[] {
  if (!existsSync(file)) return [];
  const parsed = yaml(file);
  const list: unknown = parsed && typeof parsed === "object" ? Reflect.get(parsed, key) : [];
  return Array.isArray(list) ? list.map(String) : [];
}

export function loadWorkspace(root: string): Workspace {
  const file = join(root, "workspace.yml");
  const ws = (existsSync(file) ? yaml(file) ?? {} : {}) as Partial<Workspace>;
  return { ...ws, orgs: ws.orgs ?? [], projects: ws.projects ?? [] };
}

export function saveWorkspace(root: string, ws: Workspace): void {
  writeYaml(join(root, "workspace.yml"), ws);
}

function clone(url: string, dest: string): void {
  execFileSync("git", ["clone", "--quiet", "--", url, dest], { stdio: ["ignore", "ignore", "inherit"] });
}

/** Clones an org repo into orgs/<id> (id read from its org.yml) and records it. Returns the id. */
export function orgAdd(root: string, url: string, core: string): string {
  const staging = join(root, "orgs", `.incoming-${process.pid}`);
  mkdirSync(join(root, "orgs"), { recursive: true });
  rmSync(staging, { recursive: true, force: true });
  clone(url, staging);
  try {
    const orgFile = join(staging, "org.yml");
    if (!existsSync(orgFile)) throw new Error(`${url} has no org.yml; start from ${join(core, "templates", "org")}`);
    const parsed = yaml(orgFile);
    const id = checkId("org", parsed && typeof parsed === "object" && "id" in parsed ? String(parsed.id) : "");
    const dest = join(root, "orgs", id);
    if (existsSync(dest)) throw new Error(`org "${id}" is already in ${dest}`);
    renameSync(staging, dest);
    const ws = loadWorkspace(root);
    ws.orgs = [...ws.orgs.filter((o) => o.id !== id), { id, url }];
    saveWorkspace(root, ws);
    return id;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function parseRef(ref: string): { org: string; project: string } {
  const [org, project, extra] = ref.split("/");
  if (!org || !project || extra !== undefined) throw new Error(`expected <org>/<project>, got "${ref}"`);
  return { org: checkId("org", org), project: checkId("project", project) };
}

function readProject(root: string, org: string, project: string): ProjectFile {
  const dir = join(root, "orgs", org, "projects");
  if (!existsSync(join(root, "orgs", org))) throw new Error(`org "${org}" is not added; run ./setup org add <git-url>`);
  const file = join(dir, project, "project.yml");
  if (!existsSync(file)) {
    const known = existsSync(dir) ? readdirSync(dir).filter((d) => existsSync(join(dir, d, "project.yml"))) : [];
    throw new Error(`project "${project}" not found in org ${org}; known: ${known.join(", ") || "none"}`);
  }
  const p = yaml(file) as ProjectFile;
  checkName("project", p?.name);
  if (!Array.isArray(p.repos) || p.repos.length === 0) throw new Error(`${file}: repos must list at least one repo`);
  for (const r of p.repos) {
    checkName("repo", r?.name);
    if (r.url !== undefined && (typeof r.url !== "string" || !r.url)) throw new Error(`${file}: repo ${r.name} has an empty url; drop the key for a folder you provide`);
  }
  return p;
}

const projectDir = (root: string, org: string, p: ProjectFile) => join(root, "projects", org, p.name);
const defaultRepoDir = (root: string, org: string, p: ProjectFile) =>
  join(projectDir(root, org, p), (p.repos.find((r) => r.default) ?? p.repos[0]).name);

/** The folder a project's agents run in (its default repo). */
export function repoDir(root: string, ref: string): string {
  const { org, project } = parseRef(ref);
  return defaultRepoDir(root, org, readProject(root, org, project));
}

/** Sets up every repo of an org project in projects/<org>/<name>/<repo> (clone, or an empty folder when it has no url) and records it. */
export function projectAdd(root: string, ref: string): { dir: string; repos: { name: string; status: "cloned" | "present" | "created" }[] } {
  const { org, project } = parseRef(ref);
  const p = readProject(root, org, project);
  const repos = p.repos.map((r) => {
    const dest = join(projectDir(root, org, p), r.name);
    if (existsSync(dest)) return { name: r.name, status: "present" as const };
    mkdirSync(projectDir(root, org, p), { recursive: true });
    if (!r.url) {
      mkdirSync(dest);
      return { name: r.name, status: "created" as const };
    }
    clone(r.url, dest);
    return { name: r.name, status: "cloned" as const };
  });
  const ws = loadWorkspace(root);
  if (!ws.projects.some((x) => x.org === org && x.id === project)) {
    ws.projects.push({ org, id: project, name: p.name, roles: [] });
    saveWorkspace(root, ws);
  }
  return { dir: defaultRepoDir(root, org, p), repos };
}

const globToRegex = (glob: string) => new RegExp(`^${glob.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);

function checkMcp(root: string, org: string, role: ResolvedRole): void {
  const mcpDir = join(root, "orgs", org, "mcp");
  const blocked = stringList(join(mcpDir, "block.yml"), "servers").map(globToRegex);
  const allowed = stringList(join(mcpDir, "allow.yml"), "servers");
  for (const server of role.mcp ?? []) {
    if (blocked.some((re) => re.test(server))) throw new Error(`role ${role.id}: ${server} is blocked by org ${org}`);
    if (!allowed.includes(server)) throw new Error(`role ${role.id}: ${server} is not in org ${org}'s MCP allow list`);
  }
}

/** role.md = project context, then the rules the role must follow, then its instructions core → project. */
function renderRoleMd(context: string, role: ResolvedRole): string {
  const list = (title: string, items: string[] | undefined) => (items?.length ? [`## ${title}`, ...items.map((i) => `- ${i}`), ""] : []);
  return [
    context,
    "",
    `# Role: ${role.id}${role.writes ? "" : " (read-only: never modify files)"}`,
    "",
    ...list("Must not", role.mustNot),
    ...list("Never modify these paths", role.readOnlyPaths),
    ...list("MCP servers you may use (no others)", role.mcp),
    ...role.instructions.filter((i) => i.text).flatMap((i) => [`<!-- ${i.origin} -->`, i.text, ""]),
  ].join("\n");
}

/** True only for `delegation: on` (or true); absent, "off" and false are off. */
export const delegationEnabled = (ws: Workspace): boolean => ws.delegation === "on" || ws.delegation === true;

/** The omp extension that lets a project agent answer Main's delegations. */
export const delegationExtension = (core: string): string => join(core, "adapters", "agent", "omp", "delegation", "index.ts");

/** Where every workspace session lives: the ./omp launcher, role launches and delegation all use it. */
export const sessionsDir = (home: string): string => join(home, ".agent-workspace", "sessions");

/** A role's session folder name; the same dot-joining as the delegation plugin's policy.slug. */
export const roleSlug = (org: string, project: string, role: string): string => `${org}.${project}.${role}`;

/** True only for `worklog: on` (or true). */
export const worklogEnabled = (ws: Workspace): boolean => ws.worklog === "on" || ws.worklog === true;

/** The omp extension that asks agents for the status line the sessions view reads. */
export const worklogExtension = (core: string): string => join(core, "adapters", "agent", "omp", "worklog", "index.ts");

/** The docker-ops package (its agents/ and skills/ folders), loaded into every agent with `-e`. */
export const dockerOpsPackage = (core: string): string => join(core, "adapters", "agent", "omp", "docker-ops");

/** omp's module name for an extension file: the file stem, or the parent folder for index.ts|js. */
function routerName(file: string): string {
  const stem = basename(file).replace(/\.(ts|js)$/, "");
  return stem === "index" ? basename(join(file, "..")) : stem;
}

/** Names of extension modules whose source hooks before_subagent_spawn (i.e. they route subagents): ambient modules in
 *  the given extensions folders, plus plugin entry paths (files, or folders expanded to their index.ts|js). */
export function detectOwnRouters(extensionDirs: string[], pluginEntries: string[] = []): string[] {
  const files: string[] = [];
  const indexOf = (dir: string) => ["index.ts", "index.js"].map((f) => join(dir, f)).find(existsSync);
  for (const dir of extensionDirs) {
    if (!existsSync(dir)) continue;
    for (const e of readdirSync(dir)) {
      const full = join(dir, e);
      const stat = statSync(full, { throwIfNoEntry: false }); // follows symlinks; undefined for dangling ones
      if (stat?.isDirectory()) {
        const index = indexOf(full);
        if (index) files.push(index);
      } else if (stat?.isFile() && /^.+\.(ts|js)$/.test(e)) files.push(full);
    }
  }
  for (const entry of pluginEntries) {
    const stat = statSync(entry, { throwIfNoEntry: false });
    if (stat?.isDirectory()) {
      const index = indexOf(entry);
      if (index) files.push(index);
    } else if (stat?.isFile()) files.push(entry);
  }
  const names = files.filter((f) => readFileSync(f, "utf8").includes("before_subagent_spawn")).map(routerName);
  return [...new Set(names)].sort();
}

/** Where the engineer's routers can live: their agent dir's extensions, plus the enabled plugins' extension entries. */
function routerScan(root: string, deps: RoutingDeps): { dirs: string[]; entries: string[] } {
  const agentDir = deps.agentDir ?? join(homedir(), ".omp", "agent");
  return { dirs: [join(agentDir, "extensions")], entries: pluginExtensionEntries(deps.run ?? spawnRunner, root) };
}

function checkRouting(routing: Routing | undefined): void {
  if (!routing) return;
  if (routing.router !== undefined && routing.router !== "workspace" && routing.router !== "own")
    throw new Error(`routing.router must be workspace or own, got "${String(routing.router)}"`);
  if (routing.ownRouters !== undefined && (!Array.isArray(routing.ownRouters) || !routing.ownRouters.every((n) => typeof n === "string")))
    throw new Error("routing.ownRouters must be a list of extension module names");
}

/** Resolves a role for an org project and writes the generated agent under agents/<org>/<project>/<role>/. */
export function roleAdd(root: string, core: string, ref: string, roleId: string, deps: RoutingDeps = {}): ResolvedRole {
  const { org, project } = parseRef(ref);
  checkId("role", roleId);
  const p = readProject(root, org, project);
  const orgDir = join(root, "orgs", org);
  const role = mergeChain(
    loadChain({ core: join(core, "workflow", "roles"), org: join(orgDir, "roles"), project: join(orgDir, "projects", project, "roles") }, roleId),
  );
  checkMcp(root, org, role);

  const orgFile = yaml(join(orgDir, "org.yml"));
  const hosts: unknown = orgFile && typeof orgFile === "object" ? Reflect.get(orgFile, "hosts") : undefined;
  const tracker: unknown = orgFile && typeof orgFile === "object" ? Reflect.get(orgFile, "tracker") : undefined;
  const hostLines = Array.isArray(hosts)
    ? hosts.flatMap((h: unknown) => (h && typeof h === "object" ? [`- ${String(Reflect.get(h, "match"))} → ${String(Reflect.get(h, "prTool"))}`] : []))
    : [];
  const rulesDir = join(orgDir, "rules");
  const ruleFiles = existsSync(rulesDir) ? readdirSync(rulesDir).filter((f) => f.endsWith(".md") && f !== "README.md").sort().map((f) => join(rulesDir, f)) : [];
  const context = [
    ...[join(orgDir, "AGENTS.md"), ...ruleFiles, join(orgDir, "projects", project, "context.md"), join(orgDir, "projects", project, "glossary.md")]
      .filter(existsSync)
      .map((f) => readFileSync(f, "utf8").trim()),
    ...(hostLines.length ? [["## Code hosts (pull-request tool)", ...hostLines].join("\n")] : []),
    ...(typeof tracker === "string" && tracker !== "none" ? [`Tracker: ${tracker}`] : []),
  ].join("\n\n");
  const dir = join(root, "agents", org, project, roleId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "role.md"), renderRoleMd(context, role));

  // eval can start shells the destructive-command patterns never see, so it asks unless a role denies it.
  const approval: Record<string, string> = { eval: "prompt" };
  for (const tool of role.tools.prompt) approval[tool] = "prompt";
  for (const tool of [...role.tools.deny, ...(role.writes ? [] : FILE_WRITERS)]) approval[tool] = "deny";
  // Read-only roles deny `write`; omp routes MCP calls through `write xd://…` unless tools.xdev is off.
  // A repo's own .mcp.json is not covered by the org's MCP allow and block lists, so agents never load it.
  const routing = loadWorkspace(root).routing;
  checkRouting(routing);
  const cwd = defaultRepoDir(root, org, p);
  const routingFile = join(root, "agents", "routing.json");
  if (routing) writeFileSync(routingFile, JSON.stringify(routing, null, 2));
  const workspaceRouter = routing !== undefined && routing.router !== "own";
  // The overlay replaces the engineer's disabledExtensions wholesale, so their entries come first (omp 19.2: arrays replace across layers).
  const ownRouters = workspaceRouter ? (routing.ownRouters ?? []) : [];
  const disabled =
    ownRouters.length === 0
      ? []
      : [...new Set([...disabledExtensions(deps.run ?? spawnRunner, cwd), ...ownRouters.map((n) => `extension-module:${n}`)])];
  // The agent's own session: omp's default fallback walks the role's models on any provider error, usage limits
  // included; the usage-aware preflight switches once the most-used window is within the reserve.
  const retry = routing && {
    usageAwareFallback: true,
    usageReservePolicy: "auto",
    usageReservePct: 100 - routing.short,
    fallbackChains: routing.roles,
  };
  // Every agent runs commands freely except these, which wait for the engineer: core/workflow/destructive-commands.yml
  // plus the org's own destructive-commands.yml (its tools, e.g. a code host CLI), which can only add to the list.
  const orgList = join(orgDir, "destructive-commands.yml");
  const orgDestructive = existsSync(orgList) ? yaml(orgList) : null;
  // An empty or comment-only file is fine; anything else that is not a list of strings would drop the org's rules unseen.
  if (orgDestructive != null && !(Array.isArray(orgDestructive) && orgDestructive.every((p) => typeof p === "string")))
    throw new Error(`${orgList}: must be a list of command patterns (strings)`);
  const destructive = [...new Set([...(yaml(join(core, "workflow", "destructive-commands.yml")) as string[]), ...((orgDestructive as string[] | null) ?? [])])];
  writeYaml(join(dir, "overlay.yml"), {
    tools: { approval, ...(role.writes ? {} : { xdev: false }) },
    bash: { patterns: destructive.map((match) => ({ match, approval: "prompt" })) },
    mcp: { enableProjectConfig: false },
    ...(disabled.length ? { disabledExtensions: disabled } : {}),
    ...(retry ? { retry } : {}),
  });

  const tier = role.model?.tier;
  const model = tier ? (loadWorkspace(root).models?.[tier] ?? OMP_TIER_ROLE[tier]) : undefined;
  if (tier && model === undefined) throw new Error(`role ${role.id}: model tier "${tier}" is not default, task or review; set models.${tier} in workspace.yml`);
  const omp = [
    ...(workspaceRouter ? [`AGENT_WORKSPACE_ROUTING=${shq(routingFile)}`] : []),
    `omp --cwd ${shq(cwd)} --append-system-prompt ${shq(join(dir, "role.md"))} --config ${shq(join(dir, "overlay.yml"))} --session-dir ${shq(join(sessionsDir(homedir()), roleSlug(org, project, roleId)))}`,
    ...(workspaceRouter ? [`-e ${shq(join(core, "adapters", "agent", "omp", "usage-router", "index.ts"))}`] : []),
    ...(delegationEnabled(loadWorkspace(root)) ? [`-e ${shq(delegationExtension(core))}`] : []),
    `-e ${shq(dockerOpsPackage(core))}`,
    ...(worklogEnabled(loadWorkspace(root)) ? [`-e ${shq(worklogExtension(core))}`] : []),
    ...(model ? [`--model ${shq(model)}`] : []),
  ].join(" ");
  const { instructions: _instructions, ...definition } = role;
  writeYaml(join(dir, "agent.yml"), { ...definition, org, project, cwd, test: p.test ?? {}, launch: { omp } });

  const ws = loadWorkspace(root);
  const entry = ws.projects.find((x) => x.org === org && x.id === project);
  if (entry && !entry.roles.includes(roleId)) {
    entry.roles.push(roleId);
    saveWorkspace(root, ws);
  }
  return role;
}

/** Writes an org project's context.md in the local org checkout and regenerates that project's agents. */
export function saveContext(root: string, core: string, ref: string, text: string): string {
  const { org, project } = parseRef(ref);
  readProject(root, org, project);
  const file = join(root, "orgs", org, "projects", project, "context.md");
  writeFileSync(file, `${text.trim()}\n`);
  const entry = loadWorkspace(root).projects.find((p) => p.org === org && p.id === project);
  for (const r of entry?.roles ?? []) roleAdd(root, core, ref, r);
  return file;
}

const DEFAULT_LIMITS = { short: 95, week: 80 };
const MODEL = /^[A-Za-z0-9][\w.-]*\/\S+$/;

/** Records the routing (or removes it) and regenerates every agent so launch commands and overlays follow it. */
function applyRouting(root: string, core: string, routing: Routing | undefined, deps: RoutingDeps = {}): void {
  const ws = loadWorkspace(root);
  if (routing) ws.routing = routing;
  else {
    delete ws.routing;
    rmSync(join(root, "agents", "routing.json"), { force: true });
  }
  saveWorkspace(root, ws);
  for (const p of ws.projects) for (const r of p.roles) roleAdd(root, core, `${p.org}/${p.id}`, r, deps);
}

/** Sets the models, in preference order, for one omp model role (e.g. default, task, slow, smol). Turns routing on. */
export function routingSet(root: string, core: string, role: string, models: string[], deps: RoutingDeps = {}): Routing {
  checkId("role", role);
  if (models.length === 0) throw new Error(`routing ${role}: list at least one model`);
  for (const m of models) if (!MODEL.test(m)) throw new Error(`model "${m}" must be <provider>/<model>`);
  const current = loadWorkspace(root).routing ?? { ...DEFAULT_LIMITS, roles: {} };
  checkRouting(current);
  // First routing on this workspace: note the engineer's own routers so project agents switch them off (router: workspace).
  const scan = current.ownRouters === undefined ? routerScan(root, deps) : { dirs: [], entries: [] };
  const detected = detectOwnRouters(scan.dirs, scan.entries);
  const ownRouters = current.ownRouters ?? (detected.length ? detected : undefined);
  const routing = { ...current, roles: { ...current.roles, [role]: models }, ...(ownRouters ? { ownRouters } : {}) };
  applyRouting(root, core, routing, deps);
  return routing;
}

/** Picks which router chooses subagent models for project agents: the workspace's, or the engineer's own. */
export function routingRouter(root: string, core: string, router: string, own: string[] | undefined, deps: RoutingDeps = {}): Routing {
  if (router !== "workspace" && router !== "own") throw new Error(`router must be workspace or own, got "${router}"`);
  const current = loadWorkspace(root).routing;
  if (!current) throw new Error("routing is off; start with ./setup routing set <role> <model> …");
  checkRouting(current);
  for (const n of own ?? []) checkName("router", n);
  const routing = { ...current, router, ...(own?.length ? { ownRouters: own } : {}) };
  applyRouting(root, core, routing, deps);
  return routing;
}

/** Sets the percent used at which a provider is skipped, for short (under a day) and weekly windows. */
export function routingLimits(root: string, core: string, short: number, week: number, deps: RoutingDeps = {}): Routing {
  for (const v of [short, week]) {
    if (!Number.isInteger(v) || v < 1 || v > 100) throw new Error(`limits must be whole percentages between 1 and 100, got ${v}`);
  }
  const current = loadWorkspace(root).routing;
  if (!current) throw new Error("routing is off; start with ./setup routing set <role> <model> …");
  const routing = { ...current, short, week };
  applyRouting(root, core, routing, deps);
  return routing;
}

/** Turns routing off: agents go back to the engineer's own omp setup. */
export function routingOff(root: string, core: string, deps: RoutingDeps = {}): void {
  applyRouting(root, core, undefined, deps);
}

/** Stops routing one model role; routing turns off when no role is left. */
export function routingClear(root: string, core: string, role: string, deps: RoutingDeps = {}): void {
  const current = loadWorkspace(root).routing;
  if (!current?.roles[role]) return;
  const { [role]: _cleared, ...roles } = current.roles;
  applyRouting(root, core, Object.keys(roles).length ? { ...current, roles } : undefined, deps);
}

const NOTE_KINDS: Record<string, string> = {
  decisions: "decisions",
  people: "people",
  projects: "projects",
  preferences: "preferences",
  followups: "follow-ups",
  inbox: "inbox",
  daily: "daily",
};

/** Folders containing .obsidian/ under home (at most 4 levels deep), plus Obsidian's iCloud folder on macOS. */
export function findVaults(home: string, depth = 4): string[] {
  const found: string[] = [];
  const walk = (dir: string, level: number) => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (entries.some((e) => e.name === ".obsidian" && e.isDirectory())) found.push(dir);
    if (level >= depth) return;
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules" && e.name !== "Library") walk(join(dir, e.name), level + 1);
    }
  };
  walk(home, 0);
  walk(join(home, "Library", "Mobile Documents", "iCloud~md~obsidian", "Documents"), 2);
  return [...new Set(found)].sort();
}

/** Resolves a user-typed path: expands ~, resolves against the caller's folder, refuses the tool folder itself. */
function userPath(root: string, path: string, cwd: string, core: string): string {
  const expanded = path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
  const full = resolve(cwd, expanded);
  for (const folder of [root, join(core, "..")]) {
    const rel = relative(resolve(folder), full);
    if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
      throw new Error(`${full} is inside the tool folder; keep notes outside it (they would end up in the public repo)`);
    }
  }
  return full;
}

/** Uses an existing vault: maps workflow note kinds to its top-level folders by name, records it. Moves nothing. */
export function useVault(root: string, path: string, cwd: string, core: string) {
  const full = userPath(root, path, cwd, core);
  if (!existsSync(full)) throw new Error(`${full} does not exist; use ./setup vault new to create it`);
  const dirs = readdirSync(full, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name);
  const folders: Record<string, string> = {};
  for (const [kind, name] of Object.entries(NOTE_KINDS)) {
    const match = dirs.find((d) => d.toLowerCase() === name);
    if (match) folders[kind] = match;
  }
  if (existsSync(join(full, "_index.md"))) folders.index = "_index.md";
  const notes = { kind: "vault" as const, path: full, folders };
  const ws = loadWorkspace(root);
  ws.notes = notes;
  saveWorkspace(root, ws);
  return notes;
}

/** Creates the default vault structure without overwriting existing files, then uses it. */
export function newVault(root: string, path: string, core: string, cwd: string) {
  const full = userPath(root, path, cwd, core);
  mkdirSync(full, { recursive: true });
  cpSync(join(core, "templates", "notes"), full, { recursive: true, force: false, errorOnExist: false });
  return useVault(root, full, cwd, core);
}

export interface Check {
  check: string;
  ok: boolean;
  detail?: string;
}

/** Files tracked by the tool repo that contain one of an org's deny words (case-insensitive). */
function denyWordHits(root: string, org: string): string[] {
  const words = stringListFromLines(join(root, "orgs", org, "denywords.txt"));
  if (!words.length || !existsSync(join(root, ".git"))) return [];
  const files = execFileSync("git", ["-C", root, "ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean);
  return files.filter((f) => {
    const file = join(root, f);
    // Files only: a tracked link to a folder (e.g. .omp/skills/<skill>) can't be read, and a deleted one has no stat.
    return statSync(file, { throwIfNoEntry: false })?.isFile() && words.some((w) => readFileSync(file, "utf8").toLowerCase().includes(w));
  });
}

function stringListFromLines(file: string): string[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").map((l) => l.trim().toLowerCase()).filter((l) => l && !l.startsWith("#"));
}

/** Checks the workspace on disk: tools, orgs, projects, generated agents, vault, org words in the tool repo. */
export function verify(root: string): Check[] {
  const ws = loadWorkspace(root);
  const checks: Check[] = [];
  for (const tool of ["git", ws.tools?.agent ?? "omp"]) checks.push({ check: `${tool} installed`, ok: Bun.which(tool) !== null });
  if (ws.projects.length === 0) {
    const detail = ws.orgs.length
      ? `no project yet; run ./setup project add ${ws.orgs[0].id}/<project>`
      : "nothing configured yet; run ./setup";
    checks.push({ check: "at least one project set up", ok: false, detail });
  }
  for (const o of ws.orgs) {
    checks.push({ check: `org ${o.id} present`, ok: existsSync(join(root, "orgs", o.id, "org.yml")) });
    const hits = denyWordHits(root, o.id);
    checks.push({ check: `no org ${o.id} words in the tool repo`, ok: hits.length === 0, detail: hits.join(", ") });
  }
  for (const p of ws.projects) {
    let repoDir: string;
    try {
      repoDir = defaultRepoDir(root, p.org, readProject(root, p.org, p.id));
    } catch (e) {
      checks.push({ check: `project ${p.org}/${p.id} defined`, ok: false, detail: (e as Error).message });
      continue;
    }
    checks.push({ check: `project ${p.org}/${p.id} present`, ok: existsSync(repoDir), detail: repoDir });
    for (const r of p.roles) {
      const agentFile = join(root, "agents", p.org, p.id, r, "agent.yml");
      checks.push({ check: `agent ${p.org}/${p.id}/${r} generated`, ok: existsSync(agentFile) });
      if (!existsSync(agentFile)) continue;
      const launch = (yaml(agentFile) as { launch?: { omp?: string } }).launch?.omp ?? "";
      checks.push({ check: `agent ${p.org}/${p.id}/${r} keeps sessions in the workspace`, ok: launch.includes("--session-dir "), detail: `run: ./setup role add ${p.org}/${p.id} ${r}` });
    }
  }
  const routing = ws.routing;
  if (routing && routing.router !== "own") {
    for (const name of routing.ownRouters ?? []) {
      for (const p of ws.projects) {
        for (const r of p.roles) {
          const overlayFile = join(root, "agents", p.org, p.id, r, "overlay.yml");
          if (!existsSync(overlayFile)) continue;
          const disabled = (yaml(overlayFile) as { disabledExtensions?: string[] }).disabledExtensions ?? [];
          checks.push({ check: `agent ${p.org}/${p.id}/${r} switches off ${name}`, ok: disabled.includes(`extension-module:${name}`) });
        }
      }
    }
  }
  if (routing?.router === "own") {
    for (const p of ws.projects) {
      for (const r of p.roles) {
        const agentFile = join(root, "agents", p.org, p.id, r, "agent.yml");
        if (!existsSync(agentFile)) continue;
        const launch = (yaml(agentFile) as { launch?: { omp?: string } }).launch?.omp ?? "";
        // The exact markers roleAdd writes for the workspace router, not any "usage-router" substring (a project folder can be named that).
        const hasRouter = launch.includes("AGENT_WORKSPACE_ROUTING=") || launch.includes("adapters/agent/omp/usage-router/index.ts");
        checks.push({ check: `agent ${p.org}/${p.id}/${r} launch has no workspace router`, ok: !hasRouter });
      }
    }
  }
  if (ws.notes?.kind === "vault" && ws.notes.path) {
    for (const [kind, folder] of Object.entries(ws.notes.folders ?? {})) {
      checks.push({ check: `vault ${kind} (${folder}) exists`, ok: existsSync(join(ws.notes.path, folder)) });
    }
  }
  return checks;
}
