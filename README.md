<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/logo-dark.png">
    <img src="docs/brand/logo-light.png" alt="agent-workspace" width="320">
  </picture>
</p>

<p align="center"><b>A workspace of AI agents for the projects you work on.</b><br>
<a href="https://aikagent.github.io/agent-workspace/">User guide</a> · <a href="#quick-start">Quick start</a> · <a href="LICENSE">MIT</a></p>

Clone this repo, run `./setup`, and get an AI-assisted engineering workflow for the projects you work on: one agent per project and role, each with your team's rules, the project's context and only the tools its role allows. A terminal wizard sets everything up.

This repo holds **only structure and the generic workflow**. Your team's data lives in its own private org repo; your personal choices stay on your machine. Nothing is shared back.

<p align="center"><img src="docs/images/agents-board-table.png" alt="The agents board in Tern: agents grouped by project with their subagents and delegations, alerts, provider limits and routing" width="100%"></p>
<p align="center"><sub>The agents board (sample data): every agent, its subagents and delegations, what needs you, and how much of each provider's limits is left.</sub></p>

**User guide:** https://aikagent.github.io/agent-workspace/ (source: [`docs/index.html`](docs/index.html)).

## Quick start

```sh
git clone git@github.com:aikagent/agent-workspace.git
cd agent-workspace
./setup
```

**You need:** [bun](https://bun.sh) and git. The wizard installs [omp](https://omp.sh) if it is missing (after your yes). [pass](https://www.passwordstore.org/) is recommended for secrets; Tern is optional. Your team lead gives you the URL of your org repo (see [Set up your org repo](#set-up-your-org-repo)).

## The wizard

| # | Step | What happens |
|---|---|---|
| 1 | Tools | Checks git, omp, tern and pass; asks which agent you use (omp recommended); offers to install omp; warns if pass is missing or not initialised. Runs every time. |
| 2 | Sign-in | One-line smoke test; if no model answers, `omp login` opens its provider picker. Runs every time. |
| 3 | Organisation | Clones your team's org repo into `orgs/<id>/`, or skip. |
| 4 | Import | Optional: asks whether you already have a folder of projects. Each entry is proposed as a project (matched to an org project by folder name or git remote, or new) or as data; you adjust, confirm, and everything chosen is copied (see [Import an existing workspace](#import-an-existing-workspace)). |
| 5 | Projects | Pick from the org's projects. Clones each repo, or creates an empty folder for a repo without a url. Existing folders are left as they are. |
| 6 | Agents | Pick roles per project; each becomes a generated agent. A role that loosens its parent is refused, with the reason. |
| 7 | Project context | omp reads each repo headless and read-only and drafts `context.md`. You see the draft and decide; an existing org file is kept unless you replace it. |
| 8 | MCP servers | Finds servers configured for Claude Code, Cursor, Gemini, Windsurf, VS Code, OpenCode and Codex, converts them to omp's format and stores their secrets with pass. |
| 9 | Model routing | Shows each provider's usage; keeps your own setup if omp already routes, otherwise proposes an ordered model list per role. If you already route subagents with your own extension, asks which router project agents should use. |
| 10 | Delegation | Explains Main→project-agent delegation; on by default when omp and Tern are found. Turns it on, then asks before linking the Tern plugin. |
| 11 | Agents board | Explains the board (see [Agents board](#agents-board)); on by default when omp and Tern are found. Turns it on, then asks before linking the Tern plugin. |
| 12 | Notes vault | Uses a vault it finds, one you type, a new one with default folders, or none. Only the folder mapping is recorded. |
| 13 | Data sources | Only when your org repo has `datasources.yml`: shows its sites (main, DR, …) and databases, lets you override a value on this machine, offers `pass insert` for each password path pass doesn't have yet (or lists the commands to run later when pass isn't set up), then writes `~/.agent-workspace/datasources/` for project scripts (see [Data sources](#data-sources)). |
| 14 | Local containers | Only when a Docker engine answers: shows the engine and its VM memory, then writes `~/.agent-workspace/docker/budget.yml`, which docker-ops admits every stack against. You pick the local Kubernetes cluster docker-ops may use (only clusters whose server runs on this machine are listed, or none), the memory kept free for start-up spikes, and optionally a budget for each stack running now (its current use, rounded up; you confirm each). A file that already names a cluster or a budget is kept as it is (edit it directly). The VM size itself stays the engine's setting; the step prints the command. |
| 15 | Verify | ✓/✗ for tools, orgs, projects, agents, vault folders, delegation (loader, Tern plugin, launch commands), the agents board (tool paths, Tern plugin), docker-ops (package, launch commands, keep-list, memory budget, no second personal copy), org words in this repo, every pass reference and the data sources (the org file is valid, the generated file is up to date, the library copy is current, pass has each password path; each site's probe is shown for information). A ✗ offers to go back to that step. |
| 16 | Finish | Lists your agents with their launch commands and offers to start the **Main session**: `./omp` in this folder. |

**Resume:** progress is saved after each step. If you stop (Ctrl+C), close the terminal or a step fails, the next `./setup` offers *Resume at &lt;step&gt;*. On a finished workspace it offers *Change one step*, *Go through all steps again* (keeps everything set up) or *Launch the Main session*.

**Your yes:** every write outside this folder (your omp MCP config, pass entries) happens only after you confirm it.

## Import an existing workspace

Switching from a folder you already work in (say `~/Code`)? The wizard's Import step brings it over without touching it:
- **Copies only.** Nothing in the source folder is written, moved or deleted. On macOS the copies are APFS clones (instant, no extra disk until a file changes); on Linux, `cp --reflink=auto`.
- **Projects** go to `projects/<org>/<project>/<repo>`; a checkout matched by git remote goes into that repo's folder, and the project's other repos are cloned as usual. A folder the org doesn't know yet becomes a new project in your local org checkout (commit it to the org repo through its review). Git worktrees living next to a repo go next to its copy. **Data** (backups, loose files) goes to `data/`, which git ignores. Two entries that would land in the same folder are refused.
- **Uncommitted work and worktrees come along.** Worktree links are re-pointed so no copy shares a repository with the original; a worktree whose repository you don't import is disconnected (`.git` → `.git.copied`). Absolute symlinks into the source are re-pointed too, and a symlinked entry is copied as a real folder.
- **Paths:** source paths (as typed and resolved) in local config files the copies' git doesn't track (`.env`, `settings.local.json`, `requirements.txt`, …) are rewritten to the copies; tracked files, and files still naming entries you left out, are listed.
- **Python environments** in the copies are rebuilt with uv (the copied one is kept as `<name>.copied`), so installing in a copy never changes the original. An environment whose requirements still name the source is left for you to recreate.
- **Re-runnable:** a resumed or repeated import copies only what's missing and finishes the fixes for copies an interrupted run made. It needs an organisation repo.

Agents for the imported projects are set up in the next steps, as usual.

## After setup

- **Main session:** run `./omp` in this folder (it keeps the session in `~/.agent-workspace/sessions/main/`; see [Where sessions live](#agents-board)). It follows the workflow rules in [`AGENTS.md`](AGENTS.md).
- **A project agent:** with delegation on, ask the Main session to delegate (see [Delegation](#delegation)). Or run the `launch.omp` command from `agents/<org>/<project>/<role>/agent.yml`; with another agent, open it in the agent's `cwd` and give it `role.md` as the first message.
- **Keep it healthy:** `./setup verify` after changes; `./setup` to add a project or agent; `git pull` for tool updates (dependencies refresh on the next run).

## Secrets

Secrets go to pass. When the wizard adds an MCP server, every token or key becomes a `!pass show work/<org>/mcp/<server>/<key>` reference in omp's config, and the wizard runs `pass insert` so you type the value straight into pass; it never sees, prints or copies it. A server with a field that could hold a secret but that the wizard does not know (an OAuth block, for example) is skipped, with the reason. `./setup verify` checks that every referenced entry exists, by name only.

Without pass (or before `pass init <gpg-id>`), the wizard warns on every run and uses environment variable names instead. Provider sign-in stays with `omp login`, which keeps its own credentials.

## Data sources

An org can declare its databases once in `orgs/<org>/datasources.yml` (see `core/templates/org/datasources.example.yml`): the sites it runs (for example `main` and `dr`, reached through different VPNs), one probe per site, and per database the host on each site, the database name, the account and the pass path of its password. The wizard writes `~/.agent-workspace/datasources/<org>.env` and `datasource.sh` next to it. A project script (in bash) then asks for an endpoint:

```bash
DS="$HOME/.agent-workspace/datasources/datasource.sh"
if [ -f "$DS" ]; then
    source "$DS"
    ds_resolve ledger acme || exit $?                  # refused: nothing answers, or no host on this site; never fall back
    PASSWORD="$(ds_password ledger acme)" || exit $?   # from pass; exits 4 if the lookup fails
    # use "$DS_HOST" "$DS_PORT" "$DS_DB" "$DS_USER" "$PASSWORD"
else
    : # agent-workspace not installed: use the project's own settings
fi
```

The site is detected at query time: the first site, in the declared order, whose probe answers. `DB_SITE=<site>` forces one. When no site answers, or the site has no host for that database, nothing runs. Project scripts pass their org; `DS_ORG_DEFAULT` is for your own shell. Your own overrides stay in `~/.agent-workspace/datasources.local.yml`.

| Exit | Meaning |
|---|---|
| 1 | The generated env file is missing |
| 2 | Unknown data source or unknown `DB_SITE`, several orgs and no `DS_ORG_DEFAULT`, or (`ds_password`) the data source has no password path |
| 3 | No site answers, the chosen site has no host for it, or `nc` is not installed |
| 4 | The password lookup in pass failed |

The answer is cached for 60 s. After switching VPN, run `bash -c 'source ~/.agent-workspace/datasources/datasource.sh && ds_forget'` (with several orgs: `ds_forget <org>` for each), or set `DB_SITE=<site>` (no cache), or wait 60 s.

## Commands

| Command | Does |
|---|---|
| `./setup` | The wizard (resumes where it stopped; run it again to change one step) |
| `./setup check` | Shows which tools are installed |
| `./setup org add <git-url>` | Clones an org repo into `orgs/<id>/` |
| `./setup project add <org>/<project>` | Sets up the project's repos in `projects/<org>/<name>/`: clones each one, or creates an empty folder for a repo without a url; existing folders are left as they are |
| `./setup role add <org>/<project> <role>` | Resolves the role (core → org → project) and writes the agent to `agents/<org>/<project>/<role>/`: `role.md` (context, rules, instructions), `overlay.yml` (tool approvals and MCP isolation for omp; shell commands run without asking except those in `core/workflow/destructive-commands.yml` and the org's `destructive-commands.yml`; your own omp settings, such as a global bash prompt, still apply), `agent.yml` (launch command and model) |
| `./setup vault find` / `use <path>` / `new <path>` | Uses an existing notes vault, or creates one with the default structure |
| `./setup delegation on` / `off` / `show` | Lets Main hand work to project agents (adds the delegation extension to every agent launch); `show` lists the checks |
| `./setup worklog on` / `off` / `show` | Agents end each reply with `status: done\|waiting\|working · next: …`, which the board's Sessions view shows as the agent's own status (adds the worklog extension to every agent launch); `show` lists the checks |
| `./setup dashboard on` / `off` / `show` | Turns the agents board on (records the paths of bun, omp and tern in `~/.agent-workspace/dashboard/config.json`; prints the `tern plugin link` command) or off; `show` lists the checks |
| `./setup datasources [show\|regen\|status]` | Run the data-source step; show the merged view; rewrite the generated files after a `git pull` of the org repo; say which site answers now |
| `./setup routing show` / `set <role> <provider/model>…` / `limits <short%> <week%>` / `router workspace\|own [--own <name>…]` / `off` | Shows your providers' usage and the routing (including which router project agents use); sets the models per omp model role for usage-based routing; picks the subagent router (regenerates the agents) |
| `./setup verify` | Checks everything on disk, including pass references |

## Three levels of roles

A role is defined in **core**, can be specialised by your **org** (`orgs/<org>/roles/`) and again by a **project** (`orgs/<org>/projects/<project>/roles/`). Each level points to its parent with `extends:`, and a project role cannot skip an org role of the same id. Lower levels can only tighten: add denied or prompted tools, read-only paths and must-not rules, turn writes off, or narrow MCP servers. A role that tries to loosen its parent is refused.

| Core role | Does | Model tier (omp) |
|---|---|---|
| `dev` | Changes code in one project, test first, with evidence for every acceptance criterion | `@default` |
| `support` | Read-only investigation that answers a question with evidence | `@task` |
| `reviewer` | Read-only review of a change against standards and against its spec | `@slow` |
| `ops` | Runs approved project scripts and reports their output; changes no files | `@task` |

Set `models:` in `workspace.yml` to pick other models per tier.

On omp, denied and prompted tools are enforced by the generated `overlay.yml` (a read-only role also denies edit, write and ast_edit). The overlay also stops the agent from loading the repo's own MCP config (`.mcp.json` and the like), which the org's MCP lists do not cover; agents get only your user-level MCP servers. Must-not rules, read-only paths and MCP lists are written into `role.md` as instructions. On other agents, everything is instructions.

## Delegation

The Main session hands a bounded task to a project agent and gets the result back in the same conversation, with evidence for every acceptance criterion.

| From Main | Does |
|---|---|
| `delegate_project(project, role?, objective, criteria, mustNot, …)` | Waits for the result. Without `role`, goes to `dev` |
| `ask_project(project, role?, question)` | Answer only, no edits; without `role`, goes to `support` |
| `dispatch_project(…)` | Fire and forget; `/delegations` lists results later |
| `/delegate <project>[:<role>] …`, `/ask`, `/dispatch`, `/projects`, `/delegations` | The same as commands |

- **On screen (Tern):** Main stays on the left. Each agent opens as a split on the right, stacked top to bottom, and Main keeps focus. When it finishes it is parked and keeps its conversation; the next task for the same role goes to it. Clicking Tern's notification that an agent finished opens it again; it stays open until its next task.
- **Questions and approvals:** an agent asks through `request_decision`, answered in a dialog in Main; tool approvals show in the agent's split.
- **Roles still apply:** agents start with their own `role.md` and `overlay.yml`. A second writing role on the same checkout waits in the queue; read-only roles run alongside. Only Main marks a criterion met; the agent's result is cross-checked against its transcript and mismatches come back as warnings.

**Turning it on.** The wizard's Delegation step (on by default when omp and Tern are found), or `./setup delegation on`, sets `delegation: on` in `workspace.yml` and adds the delegation extension (`core/adapters/agent/omp/delegation/`, loaded with `omp -e`) to every agent launch, including agents added or imported later. Main loads it from `.omp/extensions/delegation.ts` when `omp` starts in this folder. The Tern plugin (`core/adapters/terminal/tern/delegation/`) is linked once with `tern plugin link <core>/adapters/terminal/tern/delegation`; the wizard shows the command and asks first. Nothing is written into `~/.omp`. Runtime files live in `~/.agent-workspace/` (`delegation/` mailbox, `sessions/` per agent). `./setup verify` checks the loader, the plugin, every launch command and the runtime folder.

## Agents board

A live screen inside Tern, opened from the palette as **Agents board** (and when Tern starts): every omp agent running on this machine, not only the ones generated here, and every session started from this workspace.

- **Table and cards:** per agent its project and role, state (working, waiting for you, idle), last message, the subagents it runs (running, done, failed, with type and model) and the delegations it has open. Group by project or by state. Click an agent to see its details; *focus* jumps to its Tern pane, and an agent that is not running starts in a new tab from its `agent.yml`.
- **Roles and types:** your roles with their model tier and where they are staffed, every subagent type omp can spawn with its runs in the last 7 days, and a timeline of the last two hours.
- **Alerts:** an agent waiting for you, a subagent running over 20 minutes, one omp session open in several panes, a provider near or past its skip threshold.
- **Provider limits:** per provider one meter per window length with the skip threshold and an even-pace mark, and the routing settings. *Save* asks first, then runs `./setup routing limits <short> <week>`; that is the only workspace setting the board can change.
- **Sessions:** every omp session started from the workspace in the last 1, 7 or 30 days, open or closed, grouped as needs you now → waiting on you → agent says done → working → no summary, longest waiting first, each with the next step from its latest recap. *⏎ focus* jumps to its pane, *⏎ resume* opens a closed one in a new tab, *✓ done* hides it until you send it a new prompt, *? classify* asks your `@smol` model to sort its recap (only when clicked; the recap is all it sends), and *⏭ next waiting* jumps to the session that has waited longest. Done marks and classify results stay in `~/.agent-workspace/dashboard/`.

**Where sessions live.** Start Main and hand-run sessions with `./omp` instead of `omp`: it runs omp with its sessions in `~/.agent-workspace/sessions/main/` (workspace root) or `~/.agent-workspace/sessions/<org>.<project>/` (inside `projects/<org>/<project>/`). Role agents and delegations use `~/.agent-workspace/sessions/<org>.<project>.<role>/` through `--session-dir` in their launch line; agents generated before this release need `./setup role add` (or any regenerating command) once, and `./setup verify` lists the ones that do. omp's own session picker no longer lists these sessions; the board does. Sessions started with plain `omp` stay in `~/.omp/agent/sessions`, and the board still lists the ones whose folder is inside the workspace.

<p><img src="docs/images/agents-board-cards.png" alt="Cards view: one card per agent with its model, question or last message, subagents and delegations" width="49%"> <img src="docs/images/agents-board-roles.png" alt="Roles and types view: roles and where they are staffed, subagent types with 7-day runs, and a two-hour subagent timeline" width="49%"></p>
<p><sub>Sample data. Cards · Roles and types with the two-hour timeline. The table view is at the top of this README.</sub></p>

**Turning it on.** The wizard's Agents board step (on by default when omp and Tern are found), or `./setup dashboard on`, records the absolute paths of bun, omp and tern in `~/.agent-workspace/dashboard/config.json` (Tern.app's PATH has none of them) and prints `tern plugin link <core>/adapters/terminal/tern/dashboard`, which the wizard offers to run. The workspace root is taken from where the plugin lives. Logs and caches stay in `~/.agent-workspace/dashboard/`, never in the plugin folder (Tern reloads a plugin when a file in its folder changes). `./setup dashboard off` removes the config; the plugin then shows how to turn it back on. A collector (`collect.ts`, run with bun every 5 s while the board is open) reads omp's session files, Tern's pane list, `agents/` and the delegation mailbox; nothing is written outside `~/.agent-workspace/dashboard/`.

## Docker

Stacks also stop when the work is over: docker-ops marks each stack `keep` or `ephemeral` and claims it for the omp session that started it, and its extension stops `ephemeral` stacks 10 minutes after no session uses them (turn on with `reaper.enabled` in the budget file; until then it only reports). Say "keep X" to docker-ops, or mark stacks in the Local containers step. Design: `docs/specs/docker-ops-reaper.md`.

One `docker-ops` agent runs Docker, Docker Compose and the local Kubernetes cluster (only the context named in your budget file) for every project. Before it starts anything it admits the stack against the VM's memory: a stack needs a budget in `~/.agent-workspace/docker/budget.yml`, its memory limits must fit that budget, and `budget.ts check` refuses it when it does not fit next to what already runs; after the start, `budget.ts watch` catches restarts and OOM kills. Everything shares one VM, so one stack that outgrows it would otherwise get every project's processes killed. It also does: start, stop, rebuild, logs, isolated test runs, read-only diagnosis of memory, healthcheck and restart problems, port conflicts, worktree stacks and keep-list cleanup. Agents hand Docker work to it. Destructive commands ask you: in project agents through their `overlay.yml`, and in the Main session through the committed `.omp/config.yml`, which prompts only for the commands the agent treats as destructive (`down -v`, `rm`, `rmi`, `kill`, prune, `kubectl delete`, `helm uninstall`), so routine stop/restart/down stay free for docker-ops run from Main. A subagent that can't show the prompt returns them under `NEEDS PARENT:` for the session in your tab. Fixes stay in Docker (`docker update`, one recreated container, an override under `~/.config/docker-overrides/<compose-project>/`), never in the repo.

It ships in `core/adapters/agent/omp/docker-ops/`: the agent, its `docker-compose-ops` skill (the `compose-ops.sh` wrapper: `doctor`, dev stack, isolated `test`/`run` with no host ports), the `budget.ts` memory check, a keep-list template and a budget template. Every agent launch loads the folder with `omp -e`, and the Main session gets it from `.omp/agents/` and `.omp/skills/`. Your keep-list lives in `~/.agent-workspace/docker/keep.yml` and your memory budget in `~/.agent-workspace/docker/budget.yml`; `./setup verify` creates each from its template when it is missing (make it a link if you already keep one elsewhere). An org's stack specifics (project names, services, overrides, known problems) go in its `rules/docker.md`. If you keep a personal copy in `~/.omp/agent/agents/docker-ops.md` or `~/.omp/agent/skills/docker-compose-ops`, link it to the workspace one so there is a single agent; `./setup verify` flags a separate copy.

## Model routing

Off by default: project agents then use your own omp setup. `./setup routing set <role> <provider/model> …` lists, for one omp model role, the models to use in order, across the providers you are signed in to. With routing on:
- **Subagents** get their model from a router (`core/adapters/agent/omp/usage-router/`, loaded with `omp -e`): a provider is skipped at 95% of its short window (e.g. 5 hours) or 80% of its weekly window, and among the rest the one whose short window resets soonest goes first, since that quota expires unused otherwise. A provider with several accounts stays in while one of them is under the limits; providers that report no usage are skipped. Change the thresholds with `./setup routing limits`.
- **The agent's own session** starts on your model for its role and moves down the role's list, in the order you gave: on a provider error such as a usage limit, and before a request once the provider's most-used window has less than `100 − short`% left (omp's `retry.fallbackChains` and usage-aware fallback, written to `overlay.yml`). Your other global fallback chains stay as they are.

**Your own router:** if an omp extension of yours already routes subagents (its source hooks `before_subagent_spawn`), the wizard and `./setup routing set` detect it. With `routing.router: workspace` (the default, `./setup routing router workspace`) it is switched off for project agents only — your Main session and everything outside agent-workspace keep it — via `disabledExtensions` in each agent's `overlay.yml`, which starts from your own disabled entries so they stay disabled. With `./setup routing router own`, project agents launch without the workspace router and yours picks their subagent models; the fallback chains above still cover the agent's own session. Name routers the scan misses with `./setup routing router workspace --own <name>…` — `--own` replaces the list, so list every router to switch off, the detected ones included. `./setup routing show` prints the current choice.

## Set up your org repo

For team leads. Copy `core/templates/org/` into a new private repo and fill it in:

| File | Holds |
|---|---|
| `org.yml` | id, name, code hosts with their pull-request tool, tracker |
| `AGENTS.md`, `rules/*.md` | Team rules, written into every agent's `role.md` |
| `projects/<id>/` | `project.yml` (repos, default repo, test commands), `context.md`, `glossary.md`, optional `roles/` |
| `roles/` | Org versions of core roles (tighten only) |
| `mcp/allow.yml`, `mcp/block.yml` | MCP servers roles may use, and ones never offered (globs allowed) |
| `destructive-commands.yml` (optional) | A YAML list of command patterns for your own tools (e.g. your code host's CLI) that agents must ask about before running; added to `core/workflow/destructive-commands.yml`, never replacing it |
| `denywords.txt` | Words that must never appear in this public repo; `./setup verify` checks them |

Share its URL with your team; each engineer adds it in the wizard's Organisation step (or with `./setup org add <url>`).

## Layout

```
setup                   entry point
AGENTS.md               workflow rules every agent here follows
docs/index.html         the user guide
.omp/extensions/        the Main session's delegation loader (omp loads it when started in this folder)
.omp/agents/, .omp/skills/   links to the docker-ops agent and skill for the Main session
.omp/config.yml        the Main session's prompts for destructive Docker commands
core/
  workflow/roles/       core roles: dev, support, reviewer, ops
  adapters/agent/       how generated agents run on omp (overlays, usage router, docker-ops) or any other agent
  adapters/terminal/    the Tern plugins: delegation (opens and places delegated agents) and the agents board
  templates/org/        start your org repo from this
  templates/notes/      default notes vault structure
  templates/workspace.example.yml
  wizard/cli.ts         the ./setup commands
  wizard/src/           wizard screens (tui.ts), omp calls, workspace import, MCP import, pass, progress, workspace logic
  wizard/test/          tests
orgs/       (gitignored) your org repos
projects/   (gitignored) your project folders
agents/     (gitignored) generated project agents
data/       (gitignored) non-project folders and files brought in by the Import step
workspace.yml (gitignored) your choices and the wizard's progress
```

## Status

Early, released as [v0.3.x](CHANGELOG.md). Works today: the setup wizard with resume; org, project, role, vault, routing, delegation, dashboard, worklog and data-source commands; role resolution with tighten-only checks; MCP import with pass; shell commands that run freely except destructive ones, which ask; usage-based routing, with the choice of the workspace router or your own; delegation from the Main session to project agents in Tern; the agents board in Tern, with a Sessions view and the `./omp` launcher; one docker-ops agent for every project; org-declared database sites found at query time. Planned: org skills, more agent adapters, terminals other than Tern.

## Develop

```sh
bun test core/wizard/test
AGENT_WORKSPACE_ROOT=/tmp/ws ./setup …   # run the commands against another workspace folder
```

## License

MIT, see [LICENSE](LICENSE).
