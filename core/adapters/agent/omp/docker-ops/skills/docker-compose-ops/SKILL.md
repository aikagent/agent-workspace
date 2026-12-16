---
name: docker-compose-ops
description: Manage a project's Docker Compose stack — start, stop, restart, rebuild, view logs/status, open a shell, run migrations, and run tests/one-off commands in isolation. Works in ANY project/repo (auto-detects the compose files & services from the current directory). Use whenever the user wants to "start/stop/bring up/tear down the containers", "docker compose up/down", "rebuild the image", "restart the stack/worker", "spin up the app", "show container logs/status", "run the tests in docker", or hits a "port is already allocated" conflict. Handles the gotchas: parallel-stack port conflicts, the Celery worker code-cache, and Docker hangs under memory pressure. The docker-ops agent's toolbox; lifecycle changes go through that agent.
---

# Docker Compose Ops

A generic, project-agnostic wrapper around `docker compose`. It auto-detects the
compose file(s), the service list, and the app service from the **current
directory** (searching upward), so the same commands work in every repo.

Helper script: `scripts/compose-ops.sh` (call it with `bash`, from inside the
target repo — or set `DC_DIR`). Inside omp, `skill://docker-compose-ops` is this
folder, so the path works on every machine:

```bash
SK=skill://docker-compose-ops/scripts/compose-ops.sh
bash "$SK" doctor          # always safe first move — shows what it detected
```

## Two modes — pick the right one

| Mode | When | What it does |
|------|------|--------------|
| **DEV STACK** | The user wants the app *running* (develop, click around, hit the API) | `docker compose up/down/...` under the project's normal name. **Binds host ports** (8000/5432/6379/…), so only one such stack per machine per port set. |
| **ISOLATED** | Run **tests** or a **one-off** command, especially while another stack is already up | `run --rm` under a separate project name with an auto-generated `ports: !reset []` override → **no host ports → never conflicts**. Ephemeral. |

**Default to ISOLATED for tests and one-offs.** It is the fix for
`Error ... Bind for 0.0.0.0:6379 failed: port is already allocated`: instead of
stopping the other stack or juggling port numbers, the isolated run simply
publishes no ports.

## Commands

```bash
SK=skill://docker-compose-ops/scripts/compose-ops.sh

# --- dev stack (host ports) ---
bash "$SK" upd                 # up -d (background)
bash "$SK" up                  # foreground
bash "$SK" down                # stop & remove  (down -v also wipes volumes)
bash "$SK" restart [svc]
bash "$SK" status              # ps
bash "$SK" logs [svc]          # follow, tail 120
bash "$SK" rebuild [svc]       # build --no-cache then up -d
bash "$SK" shell [svc]         # exec bash in the app service
bash "$SK" exec db psql -U postgres -d <database>
bash "$SK" restart-worker      # recreate Celery worker (see gotchas)

# --- isolated (no host ports, ephemeral) ---
bash "$SK" test tests/some/test_file.py -q
bash "$SK" run python manage.py migrate
bash "$SK" run python manage.py showmigrations
bash "$SK" iso-down            # tear down the throwaway project + volumes

# --- maintenance ---
bash "$SK" doctor              # daemon + memory + port holders + config check
bash "$SK" config              # the merged compose config
bash "$SK" nuke                # down -v of BOTH dev and isolated projects
```

Pass extra flags straight through, e.g. `bash "$SK" test -x -k pep`,
`bash "$SK" down -v`, `bash "$SK" logs worker`.

**Destructive wrapper commands don't prompt.** `down -v`, `iso-down`, `nuke`
(all `down -v`: volumes, i.e. data) and `restart-worker` (`rm -sf`) run inside
the script, and approval rules only see the command as typed, so no prompt
fires. Run them only with the engineer's go-ahead for that exact command, or
type the raw command instead so the prompt fires: `docker compose -p <project>
down -v`, `docker compose -p <project> rm -sf <svc>`.

## Memory budget (every start)

`scripts/budget.ts` charges what runs against the VM memory and the engineer's
`~/.agent-workspace/docker/budget.yml`; it only reads (`docker ps/stats/inspect/events`,
`kubectl get`). The docker-ops agent runs it before and after starting anything:

```bash
B=skill://docker-compose-ops/scripts/budget.ts
bun $B status              # what runs, charged against the VM
bun $B check <stack>       # exit 1: no budget, or it does not fit
bun $B watch <stack> 60    # exit 1: it restarted, or anything was OOM-killed
bun $B expired             # stacks past ttl_days or running without a budget
bun $B claim <stack>       # this omp process uses the stack (run right before a start)
bun $B mode <stack> keep   # or ephemeral: what the reaper may do once no session uses it
docker compose config --services | bun $B labels <project> ephemeral   # prints an -f override with the labels
bun $B reap                # one reaper pass: what it did, or would do while reaper.enabled is false
```

A stack is a compose project (`shop`), a Kubernetes namespace (`ns/shop-e2e`) or a
lone container (`ctr/name`).

## Prefer the project's own Makefile when it exists

Many repos already wrap compose in a `Makefile` (`make up-d`, `make down`,
`make pytest TEST_ARGS=...`, `make psql`). If the user names a make target or the
repo clearly standardizes on `make`, use it — it carries project-specific
defaults. Reach for `compose-ops.sh` when:
- there is no Makefile, or
- you need **isolation** (the Makefile's bare `docker compose` will fight a
  running stack for ports), or
- you want the **doctor** diagnostics.

The org's rules (`docker.md`) may name project specifics: compose project names,
services, the app service, override files.

## Overrides (env)

| Var | Meaning |
|-----|---------|
| `DC_DIR` | Force the repo dir instead of auto-detecting from CWD. |
| `APP_SVC` | Force the app/web service (auto-detect prefers `app`,`web`,`api`,…). |
| `COMPOSE_ISO_PROJECT` | Name for the isolated project (default `<dir>-iso`). |

## Gotchas this skill is built to handle

- **Port already allocated.** A second stack (another project, a leftover test
  run, a sibling repo) holds `6379`/`5432`/`5672`/… Use an **isolated** command
  (`test`/`run`) — it binds no host ports. `doctor` lists exactly which PIDs
  hold the project's ports.
- **Two test runs on one stack collide.** Two `run --rm app pytest` under the
  same compose project share one database, and Django's test runner fails with
  "database test_… already exists / is being accessed by other users". These are
  environment artefacts, not test failures. Give each parallel run its own
  project (`COMPOSE_ISO_PROJECT=<task-name>`, or `-p <name>`); reuse one stable
  name per task to keep its database volume between runs.
- **Celery worker serves stale code.** The worker caches imported code at start.
  After editing backend code, `restart-worker` (it does `rm -sf worker && up -d
  worker`, which also avoids the "two workers" duplicate problem a plain
  `restart` can leave).
- **Docker hangs or kills under memory pressure.** Symptoms: `run` hangs with no
  container in `docker ps`, containers stuck in `Created`, `docker kill` times
  out, background output files stay empty for minutes, or the VM kills processes
  ("Out of memory … Stopped task"). Check memory before blaming code: `doctor`
  prints macOS `vm.swapusage`; inside the Docker VM read `/proc/meminfo` from any
  container and per-container `memory.current` / `memory.swap.current` under
  `/sys/fs/cgroup`. Then stop heavy stacks, or restart Docker Desktop / OrbStack.
- **Healthchecks can leak processes.** A healthcheck whose command sometimes
  hangs (e.g. `rabbitmq-diagnostics ping` every 10 s) piles up stuck processes
  until the VM runs out of memory. `docker top <c>` shows them. A lighter check
  (`nc -z localhost <port>`) fixes it; it only applies once the container is
  recreated with that override.
- **A container that never came back.** After a Docker VM restart, containers
  without a restart policy stay `Exited`. Check `docker inspect -f
  '{{.HostConfig.RestartPolicy.Name}}' <c>`; `docker update --restart
  unless-stopped <c>` fixes it on the container, without touching the repo.
- **Leftover isolated stacks.** `run`/`test` leave their (port-less) dependency
  containers up for speed. They can't conflict with anything, but clear them
  with `iso-down` when done, or `nuke` to reset everything.
- **`!reset` requires a recent Compose.** The no-ports override uses the
  `!reset []` merge tag (Docker Compose v2.24+). Modern Docker Desktop and
  OrbStack are fine.
