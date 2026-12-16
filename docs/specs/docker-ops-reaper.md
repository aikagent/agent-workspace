# docker-ops reaper — design

Status: draft for review · Branch: `feat/docker-ops-reaper`

## Goal

Local stacks stop when the work that started them is over, without the engineer having to remember. Stacks the
engineer wants to keep (shared databases, an observability stack) are never touched.

Success means:

1. A stack docker-ops starts for a session is stopped after the last session using it ends, including when that
   session crashed, was killed, or the machine slept or rebooted.
2. A stack marked keep is never stopped or removed by the reaper, whether it was marked at start or later.
3. A stack with no marking is never stopped silently: the engineer is asked once, and the answer is remembered.
4. Nothing is lost: the reaper only stops (reversible); it never removes containers or namespaces unless the
   engineer turned removal on for throwaway stacks, and it never removes compose volumes (a removed `e2e-` namespace
   takes its PVCs with it).
5. The repo ships code, tests with made-up fixtures and docs only. Claims, marks and the reaper log stay on the
   engineer's machine under `~/.agent-workspace/docker/`.

## How the community handles it (why this shape)

- Testcontainers' Ryuk: every resource gets a per-run session label plus an opt-in `reap=true`; an observer outside
  the test process removes them when the process stops checking in. The cleanup cannot live in the process that dies.
- Dev Containers (`shutdownAction: stopCompose`), `tilt down`, attached `docker compose up`: stop when the owner ends.
- kube-janitor: a TTL or expiry label, a janitor that acts on it.
- All of them: ownership is a label, removal is opt-in, and the default action is the reversible one.

## Decisions

| # | Decision |
|---|---|
| D1 | **Two labels say what a stack is, set when docker-ops creates it:** `aw.mode=ephemeral\|keep` and `aw.project=<project folder name>`. Compose gets them through a generated override file (`labels:` on every service); Kubernetes namespaces through `kubectl label`. Docker cannot change a label on an existing container (`docker update` has no `--label`), so labels are never the only source of truth for the mode (D3). |
| D2 | **Claims say who uses a stack now, keyed by the omp process.** `budget.ts claim <stack>` writes `~/.agent-workspace/docker/claims/<stack>/<pid>.json` (`{pid, pidStart, cwd, since}`) for the omp process it runs under (its parent: omp's bash runs in-process). Subagents run inside the root session's omp process (same pid), so a claim written by docker-ops and one written by the root session are the same claim. `pidStart` is the process start time, so a process id reused by another program is not taken for it. A stack shared by two processes has two claims; it is stopped only when no claim is live. A claim lives as long as the process: a `/new` or resume inside the same tab keeps it. |
| D3 | **Mode file, so keep can be set any time.** `~/.agent-workspace/docker/modes.yml` maps a stack to `keep` or `ephemeral` (plus optional `remove: true` for throwaway test stacks, see D7). It overrides the label. The existing keep-list (`keep.yml` `projects`/`containers`) counts as `keep` and wins over the mode file, so what is already kept stays kept. |
| D4 | **Setting keep.** `budget.ts mode <stack> keep\|ephemeral` writes the mode file; docker-ops runs it when the engineer says "keep X" (or "X is throwaway"). The wizard's Local containers step lists running stacks and lets the engineer mark each. Hand edits to `modes.yml` work too. A stack's mode, in order: keep-list (a kept project is never stopped), mode file, label, else unmarked. |
| D5 | **The reaper is a function in the docker-ops omp extension** (`core/adapters/agent/omp/docker-ops/index.ts`), run at two moments: the root session's `session_start` (reap orphans: claims whose process is gone or whose `pidStart` changed; the pass runs in a child process so a hung engine never blocks omp) and the omp process's `exit` (release this process's claims, then a detached pass). omp 19.7's `session_shutdown` carries no reason, so process exit is the signal that the process is gone; `/new`, `/resume`, `/reload` and `/fork` do not exit it. Running on start is what covers crashes, kills, closed tabs and reboots, where no exit handler runs. Process start times are read with `LC_ALL=C TZ=UTC`, so a claim compares equal whatever the reader's locale or zone. |
| D5a | **Claiming is part of every start, wherever it runs.** docker-ops runs `budget.ts claim <stack>` right before a start, so no other session's pass can stop it in between. When a start is blocked by an approval prompt and handed back with `NEEDS PARENT:`, the hand-back lists `budget.ts claim <stack>`, then the start, then `budget.ts watch …`, and the main session runs all of them. A stack started but never claimed is unmarked-and-unclaimed and only reported (D8). |
| D6 | **What the reaper does to a stack with no live claim:** `ephemeral` → stop (`docker compose -p <p> stop`; Kubernetes: scale the namespace's deployments and statefulsets to 0). `keep` → nothing. Unmarked → nothing, and listed for D8. Containers on the keep-list are skipped even inside an ephemeral stack. |
| D7 | **Removal is opt-in per stack.** Only a stack with `remove: true` in `modes.yml` is removed instead of stopped: `docker compose -p <p> down` without `-v`; for Kubernetes, `kubectl delete namespace` and only for namespaces starting with `e2e-` on a local cluster (which deletes their PVCs). Compose volumes are never removed by the reaper; that stays the keep-list maintenance, which prompts. |
| D8 | **One line in the next session.** The reaper appends what it did to `~/.agent-workspace/docker/reaper.log`. At the next `session_start` the engineer sees one notice: what was stopped (and how to start it again) and which running stacks are unmarked, with `ctx.ui.select` per unmarked stack: keep / ephemeral / ask later. The answer goes to `modes.yml`. |
| D9 | **Exit does not wait.** The exit pass runs detached (`spawn` with `detached`, `unref`): it records the moment the stacks lost their claims, sleeps the grace period, and passes again, so closing a session never waits on `docker compose stop`. An orphan time recorded before a later claim is stale and restarts the grace period. |
| D10 | **The extension is loaded in every session,** not only generated project agents: the Main session by `.omp/extensions/docker-ops.ts`; other sessions by a user loader `~/.omp/agent/extensions/docker-ops.ts`, which the wizard's Local containers step offers to write and `./setup verify` reports when missing. Loaded more than once in a process, its handlers run once per event. |
| D11 | **Restart policy.** `budget.ts watch` (after every start) flags services with `restart: always` and docker-ops proposes `unless-stopped`: with `always`, a reboot or engine restart starts every stopped stack again, which undoes the reaper. |
| D12 | **Policy approval, once.** The reaper's stops run from extension code, not through the bash tool, so per-command approval rules do not apply. The engineer turns the reaper on once in `budget.yml` (`reaper: { enabled: true, grace_minutes: 10 }`); off by default. Until then it only reports (D8) and changes nothing. |

## Flow

```mermaid
sequenceDiagram
  participant S as Session (root)
  participant D as docker-ops (subagent)
  participant R as Reaper (extension)
  participant E as Engine
  S->>D: start stack shop
  D->>E: compose up with aw.mode/aw.project labels
  D->>R: claim shop for root session
  S-->>R: omp process exits (or crash: nothing)
  R->>R: release claim (dead marker); detached pass waits the grace period
  R->>E: compose -p shop stop (ephemeral, grace passed)
  Note over R: next session_start
  R->>S: "Stopped shop at 14:02 (start: docker compose -p shop start)"
```

## Grace period

A stack is reaped only when it has had no live claim for `grace_minutes` (default 10). A session restarted or
resumed within that window claims the stack again before it is stopped, like Ryuk's reconnection timeout.

## Out of scope

- Idle detection by traffic or CPU (Lazytainer/Sablier style): a running session that is idle keeps its stacks.
- Stopping the engine's VM when nothing runs.
- Stacks started outside omp (a plain terminal): no claim, so they are unmarked and only reported.

## Tests (made-up fixtures, no engine needed)

1. Mode resolution order: mode file over keep-list over label; unmarked when none.
2. Claim liveness: same pid with a different start time is dead; a missing process is dead.
3. Reap decisions: ephemeral without live claim past grace → stop; within grace → nothing; keep → nothing;
   unmarked → report only; `remove: true` → down without `-v`; a non-`e2e-` namespace is never deleted.
4. The reaper disabled (`reaper.enabled` false) changes nothing and only reports.
5. Two sessions claim one stack: ending one does not stop it.

The commands the reaper would run are built as data and checked in tests; one live smoke run on a throwaway stack
after building.

## Settled

- Subagents share the root session's process: probed 2026-12-16, a subagent's `$$` and start time equal the root
  session's omp process. Claims are therefore keyed by process (D2).
- `grace_minutes` default: 10.
