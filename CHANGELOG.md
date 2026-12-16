# Changelog

## Unreleased

### docker-ops reaper: stacks stop when no session uses them
- Stacks are marked `keep` or `ephemeral`: `modes.yml` (`budget.ts mode <stack> keep|ephemeral`, any time), the keep-list, or the `aw.mode` label docker-ops sets when it creates a stack (`budget.ts labels`). Unmarked stacks are never stopped; the next session asks about each once.
- docker-ops claims every stack for its omp process before starting it (`budget.ts claim`); the claim lives as long as the process.
- The docker-ops extension reaps at session start, in a child process so a hung Docker never holds omp up (stacks whose claiming process is gone, which covers crashes and reboots), and when the omp process exits (claims released, then a detached pass after `reaper.grace_minutes`, default 10): `ephemeral` stacks are stopped, or taken down without `-v` with `remove: true`; only `e2e-` namespaces on a local cluster are ever deleted (with their PVCs); compose volumes never. A stopped namespace's replica counts are logged with the commands that restore them. Off by default (`reaper.enabled` in the budget file): it only reports until turned on, and it acts on nothing while the keep-list is missing.
- Loaded in the Main session by `.omp/extensions/docker-ops.ts`; the wizard offers the user loader for sessions outside the workspace and `./setup verify` reports it. The wizard's Local containers step turns the reaper on and marks running stacks (nothing selected keeps everything).
- `budget.ts watch` flags `restart: always`, which undoes a stop at the next engine restart.

### docker-ops runs the local Kubernetes cluster and admits every stack against the VM memory
- docker-ops now also runs `kubectl`/`helm` on the local cluster only: the context named by `kube_context` in the budget file, namespaces the task names, never `kube-system`, `default` or another cluster.
- Every start goes through admission: a budget per stack in `~/.agent-workspace/docker/budget.yml` (compose project, `ns/<namespace>` or `ctr/<container>`), declared memory limits within that budget, `budget.ts check` before (refuses a stack that does not fit next to what runs, keeping `reserve_mib` free), `budget.ts watch` after (restarts and OOM kills), and `budget.ts expired` for stacks past their `ttl_days` or running without a budget.
- `./setup verify` creates the budget file from `budget.template.yml` when it is missing.
- New wizard step **Local containers** (before Verify): picks the local cluster context (only servers on this machine are offered), the reserve, and optional budgets seeded from what runs now. A workspace that already finished setup reaches it through "Change one step".

## v0.3.0 — 2026-12-08

### Data sources (#19)
- An org can declare its database sites (main, DR, …) and endpoints once in `datasources.yml`; see `core/templates/org/datasources.example.yml`.
- A wizard step after the vault, only when the org has `datasources.yml`, and `./setup datasources` (or `regen`, without questions) write `~/.agent-workspace/datasources/`; `show` and `status` only print.
- Project scripts source `datasource.sh` and call `ds_resolve` and `ds_password` to reach the site that answers now; `DB_SITE` forces one; a refusal exits 1-4.
- `./setup verify` checks the org file, the generated files, the library copy and the pass entries, and lists which site answers.

### Agents board (#17, #18)
- Sessions view: every workspace session, open or closed, with a work status, the recap's next step, jump or resume, done marks and on-demand classify.
- `./omp` launcher: Main and hand-run sessions are stored in `~/.agent-workspace/sessions/`; role launches add `--session-dir` there, and delegation reuses it. Regenerate existing agents once so hand-started agents use it too (`./setup verify` lists them); delegation adds the folder itself for agents not regenerated yet, so delegated agents keep resuming their last session after a plain `git pull`.
- `./setup worklog on|off|show`: agents end each reply with a status line the board reads.
- The collector no longer stops on a stray file (such as omp's `.project-move.lock`) next to the session folders.

### One docker-ops agent in the workspace (#16)
- The `docker-ops` agent and its `docker-compose-ops` skill ship in `core/adapters/agent/omp/docker-ops/`. Every agent launch loads them with `omp -e`; the Main session gets them through `.omp/agents/` and `.omp/skills/`. Existing agents pick it up when regenerated: `./setup role add <org>/<project> <role>` for each (`./setup verify` lists the ones still missing it).
- The agent keeps every action it had (lifecycle, NEEDS PARENT handoff, worktree overrides, keep-list, maintenance) and adds: read-only diagnosis first, fixes in Docker never in the repo, overrides under `~/.config/docker-overrides/<project>/`, a check for vanished overrides before `compose up`, and no escalating an approved command (e.g. to `kill -9`) without a new go-ahead.
- The skill adds the parallel test run, memory-pressure, healthcheck-leak and missing-restart-policy gotchas; `compose-ops.sh doctor` no longer writes a temporary file into the repo.
- The keep-list moves to `~/.agent-workspace/docker/keep.yml`, created from `keep.template.yml` by `./setup verify` when missing.
- `./setup verify` checks the package, every launch command, the keep-list, and flags a personal `~/.omp` copy that is not a link to the workspace one (its hint moves the old copy to `~/.agent-workspace/docker/old/`).
- Fix: the org-word check no longer crashes on a tracked link to a folder (`EISDIR`).
- The Main session prompts for destructive Docker commands through a committed `.omp/config.yml` (Docker only, so docker-ops run from Main can still stop and restart freely).
- Org Docker notes reach docker-ops from any folder: `./setup verify` links each `orgs/<org>/rules/docker.md` into `~/.agent-workspace/docker/org-rules/<org>.md`.

### Docs (#14, #15)
- Guide: tighter limits section and the org template's skills line.
- README status for v0.2.x.

## v0.2.2 — 2026-11-30

### Docs (#11)
- User guide brought up to date with v0.1.0–v0.2.1: 14 wizard steps with the new Agents board step, the choice between the workspace router and your own, a new Agents board section with screenshots, destructive commands that ask first, the `routing router` and `dashboard` commands, and the org repo's optional `destructive-commands.yml`. The section dock now fits on smaller screens.

### Repository (#12)
- `main` is protected: changes land only through a pull request approved by the code owner; force pushes and deletion are blocked.

## v0.2.1 — 2026-11-30

### Fixes (#9)
- Agents board: role badges show a coloured hexagon; they rendered as plain squares because Tern's CSS has no `clip-path`.
- Agents board: cards sit in two columns instead of one full-width column (Tern's CSS has no `repeat(auto-fill, minmax())`).

## v0.2.0 — 2026-11-30

### Agents board (#7)
A live "mission control" tab in Tern for every omp agent on the machine: what each is doing, its subagents and delegations, roles and subagent types, provider limits against the routing thresholds, and the routing limits you can change from the board.

- Turn it on with `./setup dashboard on`, then link the Tern plugin once (the command is printed). `./setup dashboard off|show`, a `./setup verify` check and a wizard step (when Tern is installed) come with it.
- Click an agent to focus its pane; an agent that is not running starts in a new tab. Palette command "Agents board" reopens it.
- Logs and caches live in `~/.agent-workspace/dashboard/`.

## v0.1.0 — 2026-11-27

### Choose your subagent router (#5)
If you already route subagent models with an omp extension of your own, project agents no longer run two routers at once.

- `routing.router: workspace` (default): project agents use the workspace router; yours is switched off for project agents only. Your Main session and the rest of your omp setup are untouched.
- `routing.router: own`: project agents use your router; the workspace still writes the fallback chains for the agent's own session.
- The wizard spots an existing router (ambient extensions and npm plugins using `before_subagent_spawn`) and asks which one to use.
- `./setup routing router workspace|own [--own <name>…]`, `./setup routing show`, and `./setup verify` checks.

**Upgrade:** `git pull`, then `./setup routing router workspace` (or `own`) and restart your project agents.

### Also in this release
- Agents run ordinary shell commands freely; destructive ones ask (#4).
- Delegation from the Main session to project agents (#3).
- Import an existing workspace from the wizard (#2).
