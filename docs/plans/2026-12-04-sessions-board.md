# Sessions board Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show every omp session started from the workspace on the Tern agents board, with a work status, a "next" line, and one click to focus or resume it; store all workspace sessions under `~/.agent-workspace/sessions/`.

**Architecture:** A `./omp` launcher and `--session-dir` in role launches put every workspace session under `~/.agent-workspace/sessions/<slug>/`. The board's collector (`collect.ts`, bun) scans those folders plus the legacy omp folders, parses each file's head and tail through pure TypeScript (`lib/worklog.ts`, `lib/sessions.ts`), and emits `sessions` rows. The Tern plugin (`window.luau`) merges in Tern's live agent state through a pure Luau helper (`lib/sessions.luau`) and renders a new "Sessions" view with jump / done / classify actions. An opt-in omp extension (`worklog`) makes agents end their replies with a `status: … · next: …` line.

**Tech Stack:** Bun + TypeScript (`bun test`), Luau (Tern plugin, `luau` CLI tests), POSIX sh (launcher), omp 19.4.3 extension API.

**Spec:** `docs/specs/sessions-board.md`

## Global Constraints

- The repo receives code, tests with made-up fixtures (`acme`, `shop`, `/w/...` paths) and docs only; no session data, names or machine paths.
- Session folders: `~/.agent-workspace/sessions/<slug>/`, `<slug>` ∈ `main` | `<org>.<project>` | `<org>.<project>.<role>`; folders created with mode 700.
- Local state only in `~/.agent-workspace/dashboard/` (`marks.json`, `classify.json`, `sessions.json`); the plugin never writes inside its own folder.
- No model call unless the engineer clicks **? classify**; classify sends the recap text only, with `--no-session`.
- Every behaviour change starts with a failing test; existing tests that pin the changed launch line are updated in the same task.
- Tests: `bun test core/wizard/test` (package script `bun run test`), `sh core/adapters/terminal/tern/dashboard/tests/run.sh`, `sh core/adapters/terminal/tern/delegation/tests/run.sh`.
- Commits: conventional subject, no AI attribution lines.

## Review Focus

1. **A done mark reopened by background writes.** An idle open session still appends lines (recaps, cache prewarm); a marked session must stay done until a *user prompt* newer than the mark arrives — Task 1 test "a mark survives later non-prompt entries".
2. **Broken lines in the 64 KB tail.** The tail starts mid-line and may hold a half-written last line; both are skipped without losing the other entries — Task 1 test "partial first and last lines are skipped".
3. **Legacy folder look-alikes.** omp's folder names replace `/` with `-`, so `agent-workspace-real` looks like a sub-folder of `agent-workspace`; only sessions whose header `cwd` is the root or below it are listed — Task 5 test "a sibling checkout with a longer name is not listed".
4. **Paths with spaces or quotes in resume commands.** The command typed into the new tab must quote every path — Task 6 test "resume command quotes paths with spaces and quotes".
5. **Declared line variants.** Models wrap the line in backticks or use `-` instead of `·`; anything after the line means it is not the final line — Task 1 tests "declared line tolerates backticks and a dash" and "a status line followed by more text is ignored".

---

### Task 1: Session file parsing and base status (`lib/worklog.ts`)

**Files:**
- Create: `core/adapters/terminal/tern/dashboard/lib/worklog.ts`
- Test: `core/wizard/test/dashboard/worklog.test.ts`

**Interfaces:**
- Produces:
  - `type WorkStatus = "done" | "waiting" | "working"`
  - `interface Facts { id: string; cwd: string; created: number; title: string; exited: boolean; lastPrompt?: number; recap?: { text: string; at: number }; declared?: { status: WorkStatus; next: string; at: number } }`
  - `parseFacts(head: string, tail: string): Facts | null` — `null` when the head has no `session` record.
  - `type Base = { status: "done" | "agent-done" | "waiting" | "in-progress" | "none"; source: "mark" | "declared" | "suggested" | "recap" | "none" }`
  - `baseStatus(f: Facts, mark?: number, suggested?: { recapAt: number; status: WorkStatus }): Base`
  - `nextText(f: Facts): string`
  - `underRoot(cwd: string, root: string): boolean`

- [ ] **Step 1: Write the failing tests**

```ts
// core/wizard/test/dashboard/worklog.test.ts
import { expect, test } from "bun:test";
import { baseStatus, nextText, parseFacts, underRoot, type Facts } from "../../../adapters/terminal/tern/dashboard/lib/worklog";

const j = (o: unknown) => JSON.stringify(o);
const HEAD = [
  j({ type: "title", v: 1, title: "SHOP: Fix the cart", source: "auto", pad: "    " }),
  j({ type: "session", version: 3, id: "s-1", timestamp: "2026-12-01T10:00:00.000Z", cwd: "/w/projects/acme/shop/app" }),
].join("\n");
const user = (ts: string) => j({ type: "message", timestamp: ts, message: { role: "user", content: [{ type: "text", text: "go" }] } });
const said = (ts: string, text: string) => j({ type: "message", timestamp: ts, message: { role: "assistant", content: [{ type: "thinking", thinking: "x" }, { type: "text", text }] } });
const recap = (ts: string, reply: string) => j({ type: "model_usage", timestamp: ts, purpose: "recap", completion: { reply } });
const T = (s: string) => Date.parse(s);

test("head gives id, cwd, created and the title", () => {
  expect(parseFacts(HEAD, "")).toMatchObject({ id: "s-1", cwd: "/w/projects/acme/shop/app", created: T("2026-12-01T10:00:00.000Z"), title: "SHOP: Fix the cart", exited: false });
});

test("no session record means no facts", () => {
  expect(parseFacts(j({ type: "title", title: "x" }), "")).toBeNull();
});

test("tail gives the newest recap, last prompt, exit and a newer title_change", () => {
  const tail = [user("2026-12-01T10:01:00Z"), recap("2026-12-01T10:05:00Z", "old"), user("2026-12-01T11:00:00Z"), recap("2026-12-01T11:05:00Z", "We fixed it. Next: open the PR."),
    j({ type: "title_change", timestamp: "2026-12-01T11:06:00Z", title: "SHOP: Cart fixed" }), j({ type: "custom", customType: "session_exit", data: { kind: "normal" } })].join("\n");
  const f = parseFacts(HEAD, tail)!;
  expect(f.recap).toEqual({ text: "We fixed it. Next: open the PR.", at: T("2026-12-01T11:05:00Z") });
  expect(f.lastPrompt).toBe(T("2026-12-01T11:00:00Z"));
  expect(f.title).toBe("SHOP: Cart fixed");
  expect(f.exited).toBe(true);
});

test("partial first and last lines are skipped", () => {
  const tail = `ype":"model_usage","purpose":"recap","completion":{"reply":"cut"}}\n${recap("2026-12-01T10:05:00Z", "kept")}\n{"type":"message","timesta`;
  expect(parseFacts(HEAD, tail)!.recap?.text).toBe("kept");
});

test("declared line is read from the last line of the newest assistant text", () => {
  const f = parseFacts(HEAD, said("2026-12-01T12:00:00Z", "Done.\n\nstatus: waiting · next: approve the PR"))!;
  expect(f.declared).toEqual({ status: "waiting", next: "approve the PR", at: T("2026-12-01T12:00:00Z") });
});

test("declared line tolerates backticks and a dash", () => {
  expect(parseFacts(HEAD, said("2026-12-01T12:00:00Z", "ok\n`status: done - next: nothing`  "))!.declared?.status).toBe("done");
  expect(parseFacts(HEAD, said("2026-12-01T12:00:00Z", "ok\nstatus: working"))!.declared).toMatchObject({ status: "working", next: "" });
});

test("a status line followed by more text is ignored", () => {
  expect(parseFacts(HEAD, said("2026-12-01T12:00:00Z", "status: done · next: x\nOne more thing."))!.declared).toBeUndefined();
});

const facts = (over: Partial<Facts> = {}): Facts => ({ id: "s", cwd: "/w", created: 0, title: "", exited: false, ...over });

test("status rules: mark, declared, suggested, recap, none", () => {
  const r = { text: "r", at: 100 };
  expect(baseStatus(facts({ recap: r, lastPrompt: 50 }), 90)).toEqual({ status: "done", source: "mark" });
  expect(baseStatus(facts({ recap: r, declared: { status: "done", next: "", at: 120 } }))).toEqual({ status: "agent-done", source: "declared" });
  expect(baseStatus(facts({ recap: r, declared: { status: "working", next: "", at: 80 } }), undefined, { recapAt: 100, status: "working" })).toEqual({ status: "in-progress", source: "suggested" });
  expect(baseStatus(facts({ recap: r }), undefined, { recapAt: 99, status: "done" })).toEqual({ status: "waiting", source: "recap" });
  expect(baseStatus(facts())).toEqual({ status: "none", source: "none" });
});

test("a mark survives later non-prompt entries but not a newer prompt", () => {
  expect(baseStatus(facts({ recap: { text: "r", at: 300 }, lastPrompt: 100 }), 200).status).toBe("done");
  expect(baseStatus(facts({ recap: { text: "r", at: 300 }, lastPrompt: 250 }), 200).status).toBe("waiting");
});

test("next text: declared, else the Next sentence, else the last sentence", () => {
  expect(nextText(facts({ declared: { status: "waiting", next: "send it", at: 1 }, recap: { text: "A. Next: other.", at: 0 } }))).toBe("send it");
  expect(nextText(facts({ recap: { text: "We fixed it. Next: open the PR, then merge. Thanks.", at: 0 } }))).toBe("Next: open the PR, then merge.");
  expect(nextText(facts({ recap: { text: "First part. Last part", at: 0 } }))).toBe("Last part");
  expect(nextText(facts())).toBe("");
});

test("under root: the root itself and below, not a sibling with a longer name", () => {
  expect(underRoot("/w/ws", "/w/ws")).toBe(true);
  expect(underRoot("/w/ws/projects/acme/shop", "/w/ws")).toBe(true);
  expect(underRoot("/w/ws-real", "/w/ws")).toBe(false);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `bun test core/wizard/test/dashboard/worklog.test.ts`
Expected: FAIL — `Cannot find module .../lib/worklog`

- [ ] **Step 3: Write the implementation**

```ts
// core/adapters/terminal/tern/dashboard/lib/worklog.ts
/** What the sessions view needs from one omp session file: pure parsing of its head (first 64 KB) and tail (last 64 KB). */
export type WorkStatus = "done" | "waiting" | "working";

export interface Facts {
  id: string;
  cwd: string;
  created: number;
  title: string;
  exited: boolean;
  /** Newest user prompt in the tail: "new activity" for a done mark. */
  lastPrompt?: number;
  recap?: { text: string; at: number };
  /** The worklog extension's `status: … · next: …` line, when the newest assistant text ends with it. */
  declared?: { status: WorkStatus; next: string; at: number };
}

export type Base = { status: "done" | "agent-done" | "waiting" | "in-progress" | "none"; source: "mark" | "declared" | "suggested" | "recap" | "none" };

const lines = (s: string): any[] =>
  s.split("\n").flatMap((l) => {
    try {
      return [JSON.parse(l)];
    } catch {
      return []; // the tail starts mid-line and the last line may be half-written
    }
  });
const time = (e: { timestamp?: string }) => Date.parse(e.timestamp ?? "") || 0;
const DECLARED = /^`?status:\s*(done|waiting|working)(?:\s*[·\-—]\s*next:\s*(.*?))?`?\s*$/;

export function parseFacts(head: string, tail: string): Facts | null {
  const h = lines(head);
  const s = h.find((e) => e.type === "session");
  if (!s) return null;
  const f: Facts = { id: s.id, cwd: s.cwd ?? "", created: time(s), title: h.find((e) => e.type === "title")?.title ?? "", exited: false };
  for (const e of lines(tail)) {
    if (e.type === "title_change" && e.title) f.title = e.title;
    else if (e.type === "custom" && e.customType === "session_exit") f.exited = true;
    else if (e.type === "model_usage" && e.purpose === "recap" && e.completion?.reply) f.recap = { text: e.completion.reply, at: time(e) };
    else if (e.type === "message" && e.message?.role === "user") f.lastPrompt = time(e);
    else if (e.type === "message" && e.message?.role === "assistant") {
      const text = (e.message.content ?? []).filter((b: { type: string }) => b.type === "text").map((b: { text: string }) => b.text).join("\n");
      if (!text.trim()) continue;
      const last = text.trimEnd().split("\n").pop() ?? "";
      const m = last.match(DECLARED);
      f.declared = m ? { status: m[1] as WorkStatus, next: (m[2] ?? "").trim(), at: time(e) } : undefined;
    }
  }
  return f;
}

const FROM: Record<WorkStatus, Base["status"]> = { done: "agent-done", waiting: "waiting", working: "in-progress" };

/** Spec rules 1 and 4–7; rules 2–3 (Tern's live state) are applied in the plugin. */
export function baseStatus(f: Facts, mark?: number, suggested?: { recapAt: number; status: WorkStatus }): Base {
  if (mark !== undefined && !((f.lastPrompt ?? 0) > mark)) return { status: "done", source: "mark" };
  if (f.declared && (!f.recap || f.declared.at >= f.recap.at)) return { status: FROM[f.declared.status], source: "declared" };
  if (suggested && f.recap && suggested.recapAt === f.recap.at) return { status: FROM[suggested.status], source: "suggested" };
  if (f.recap) return { status: "waiting", source: "recap" };
  return { status: "none", source: "none" };
}

export function nextText(f: Facts): string {
  if (f.declared?.next) return f.declared.next;
  const sentences = (f.recap?.text ?? "").match(/[^.!?]+[.!?]?/g)?.map((x) => x.trim()).filter(Boolean) ?? [];
  return sentences.find((x) => /^next\b/i.test(x)) ?? sentences.pop() ?? "";
}

export const underRoot = (cwd: string, root: string): boolean => cwd === root || cwd.startsWith(`${root}/`);
```

Note on `nextText`: the sentence split keeps "Next: open the PR, then merge." whole because commas do not split.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `bun test core/wizard/test/dashboard/worklog.test.ts`
Expected: PASS (11 tests)

- [ ] **Step 5: Commit**

```bash
git add core/adapters/terminal/tern/dashboard/lib/worklog.ts core/wizard/test/dashboard/worklog.test.ts
git commit -m "feat(board): parse session files for the sessions view"
```

---

### Task 2: The `./omp` launcher

**Files:**
- Create: `omp` (workspace root, executable)
- Test: `core/wizard/test/launcher.test.ts`

**Interfaces:**
- Produces: `<root>/omp [omp args…]` — runs omp with `PI_CODING_AGENT_SESSION_DIR=$HOME/.agent-workspace/sessions/<slug>`; slug rules from spec §1. Env `AGENT_WORKSPACE_OMP` overrides the omp binary.

- [ ] **Step 1: Write the failing tests**

```ts
// core/wizard/test/launcher.test.ts
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const LAUNCHER = join(import.meta.dir, "..", "..", "..", "omp");
let t: string, root: string, home: string, stub: string;

beforeEach(() => {
  t = realpathSync(mkdtempSync(join(tmpdir(), "aw-launch-")));
  root = join(t, "ws");
  home = join(t, "home");
  mkdirSync(join(root, "projects", "acme", "shop", "app"), { recursive: true });
  mkdirSync(home);
  cpSync(LAUNCHER, join(root, "omp"));
  stub = join(t, "fake-omp");
  writeFileSync(stub, '#!/bin/sh\necho "dir=${PI_CODING_AGENT_SESSION_DIR-unset}"\necho "args=$*"\n');
  chmodSync(stub, 0o755);
});
afterEach(() => rmSync(t, { recursive: true, force: true }));

const run = (cwd: string, args: string[] = [], script = join(root, "omp")) => {
  const r = Bun.spawnSync([script, ...args], { cwd, env: { HOME: home, PATH: "/usr/bin:/bin", AGENT_WORKSPACE_OMP: stub } });
  return r.stdout.toString();
};

test("the workspace root is main", () => {
  expect(run(root)).toContain(`dir=${join(home, ".agent-workspace", "sessions", "main")}`);
});

test("inside a project checkout the slug is org.project", () => {
  expect(run(join(root, "projects", "acme", "shop", "app"))).toContain(`dir=${join(home, ".agent-workspace", "sessions", "acme.shop")}`);
});

test("elsewhere inside the root is main; outside the root sets nothing", () => {
  mkdirSync(join(root, "docs"));
  expect(run(join(root, "docs"))).toContain("/sessions/main");
  expect(run(t)).toContain("dir=unset");
});

test("arguments pass through, and an explicit --session-dir wins", () => {
  const out = run(root, ["--session-dir", "/x", "-p", "a b"]);
  expect(out).toContain("dir=unset");
  expect(out).toContain("args=--session-dir /x -p a b");
});

test("works through a symlink and creates the folder", () => {
  symlinkSync(join(root, "omp"), join(t, "link"));
  expect(run(join(root, "projects", "acme", "shop"), [], join(t, "link"))).toContain("/sessions/acme.shop");
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `bun test core/wizard/test/launcher.test.ts`
Expected: FAIL — `ENOENT` copying `omp` (file does not exist)

- [ ] **Step 3: Write the launcher**

```sh
#!/bin/sh
# agent-workspace launcher: runs omp with this workspace's session folder,
# ~/.agent-workspace/sessions/<slug> (main | <org>.<project>), chosen from the current directory.
# Outside the workspace, or when --session-dir is given, omp runs unchanged.
set -e
self=$0
while [ -L "$self" ]; do
  link=$(readlink "$self")
  case $link in /*) self=$link ;; *) self=$(dirname "$self")/$link ;; esac
done
root=$(cd "$(dirname "$self")" && pwd -P)
here=$(pwd -P)
omp=${AGENT_WORKSPACE_OMP:-omp}

for a in "$@"; do
  case $a in --session-dir|--session-dir=*) exec "$omp" "$@" ;; esac
done

case $here in
  "$root") slug=main ;;
  "$root"/projects/*/*)
    rest=${here#"$root"/projects/}
    org=${rest%%/*}
    rest=${rest#*/}
    slug=$org.${rest%%/*}
    ;;
  "$root"/*) slug=main ;;
  *) exec "$omp" "$@" ;;
esac

dir=$HOME/.agent-workspace/sessions/$slug
mkdir -p "$dir"
chmod 700 "$dir"
PI_CODING_AGENT_SESSION_DIR=$dir exec "$omp" "$@"
```

Then: `chmod +x omp`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `bun test core/wizard/test/launcher.test.ts`
Expected: PASS (5 tests)

- [ ] **Step 5: Commit**

```bash
git add omp core/wizard/test/launcher.test.ts
git commit -m "feat: ./omp launcher keeps workspace sessions under ~/.agent-workspace/sessions"
```

---

### Task 3: Role launches carry `--session-dir`

**Files:**
- Modify: `core/wizard/src/workspace.ts` (exports near `delegationExtension` ~line 203; launch array in `roleAdd` ~lines 330–337; `verify` ~line 518)
- Test: `core/wizard/test/workspace.test.ts` (update the exact launch line at ~line 231; add a test)

**Interfaces:**
- Produces:
  - `sessionsDir(home: string): string` → `<home>/.agent-workspace/sessions`
  - `roleSlug(org: string, project: string, role: string): string` → `"<org>.<project>.<role>"`
  - Launch line order: `omp --cwd … --append-system-prompt … --config … --session-dir '<home>/.agent-workspace/sessions/<org>.<project>.<role>'` then the existing `-e …` and `--model …` parts.

- [ ] **Step 1: Write the failing tests**

In `core/wizard/test/workspace.test.ts`, add `import { homedir } from "node:os";` if absent, extend the import from `../src/workspace` with `roleSlug, sessionsDir`, change the expectation at ~line 231 to:

```ts
      `omp --cwd '${repoDir}' --append-system-prompt '${join(dir, "role.md")}' --config '${join(dir, "overlay.yml")}' --session-dir '${join(homedir(), ".agent-workspace", "sessions", "acme.example.dev")}' -e '${join(CORE, "adapters", "agent", "omp", "docker-ops")}' --model '@default'`,
```

and add inside the same `describe`:

```ts
  test("every role keeps its sessions in its own workspace folder", () => {
    orgAdd(root, orgRepo("acme"), CORE);
    projectAdd(root, "acme/example");
    roleAdd(root, CORE, "acme/example", "support");
    expect(roleSlug("acme", "example", "support")).toBe("acme.example.support");
    expect(readYaml<Agent>(join(root, "agents", "acme", "example", "support", "agent.yml")).launch.omp).toContain(
      `--session-dir '${join(sessionsDir(homedir()), "acme.example.support")}'`,
    );
  });
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `bun test core/wizard/test/workspace.test.ts`
Expected: FAIL — `roleSlug` / `sessionsDir` not exported; launch line lacks `--session-dir`

- [ ] **Step 3: Implement**

In `core/wizard/src/workspace.ts`, after `delegationExtension`:

```ts
/** Where every workspace session lives: the ./omp launcher, role launches and delegation all use it. */
export const sessionsDir = (home: string): string => join(home, ".agent-workspace", "sessions");

/** A role's session folder name; the same dot-joining as the delegation plugin's policy.slug. */
export const roleSlug = (org: string, project: string, role: string): string => `${org}.${project}.${role}`;
```

In `roleAdd`, replace the base launch element with:

```ts
    `omp --cwd ${shq(cwd)} --append-system-prompt ${shq(join(dir, "role.md"))} --config ${shq(join(dir, "overlay.yml"))} --session-dir ${shq(join(sessionsDir(homedir()), roleSlug(org, project, roleId)))}`,
```

(`homedir` is already imported at line 4; `org`, `project`, `roleId` are in scope in `roleAdd`.)

In `verify(root)`, replace the per-role loop at lines 547–549 with:

```ts
    for (const r of p.roles) {
      const agentFile = join(root, "agents", p.org, p.id, r, "agent.yml");
      checks.push({ check: `agent ${p.org}/${p.id}/${r} generated`, ok: existsSync(agentFile) });
      if (!existsSync(agentFile)) continue;
      const launch = (yaml(agentFile) as { launch?: { omp?: string } }).launch?.omp ?? "";
      checks.push({ check: `agent ${p.org}/${p.id}/${r} keeps sessions in the workspace`, ok: launch.includes("--session-dir "), detail: `run: ./setup role add ${p.org}/${p.id} ${r}` });
    }
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `bun test core/wizard/test/workspace.test.ts core/wizard/test/route.test.ts core/wizard/test/delegation-wizard.test.ts`
Expected: PASS (the routing tests use `toEndWith("--model …")` / `toContain`, unaffected by the inserted flag)

- [ ] **Step 5: Commit**

```bash
git add core/wizard/src/workspace.ts core/wizard/test/workspace.test.ts
git commit -m "feat(wizard): role launches keep sessions in ~/.agent-workspace/sessions"
```

---

### Task 4: Delegation stops adding its own `--session-dir`

**Files:**
- Modify: `core/adapters/terminal/tern/delegation/lib/policy.luau:124-133`
- Modify: `core/adapters/terminal/tern/delegation/window.luau:262-264`
- Test: `core/adapters/terminal/tern/delegation/tests/policy.test.luau:99-108`

**Interfaces:**
- Consumes: Task 3 (launch strings now carry `--session-dir`).
- Produces: `policy.startCommand(agentKey: string, command: string, resume: string?): string`

- [ ] **Step 1: Update the tests to the new contract**

Replace the two `startCommand` checks in `policy.test.luau` with:

```lua
check(
	"start command: env and launch string (the launch carries --session-dir)",
	policy.startCommand("acme/shop/dev", "omp --model x --session-dir '/s/acme.shop.dev'", nil)
		== "OMP_DELEGATION_PROJECT='acme/shop/dev' omp --model x --session-dir '/s/acme.shop.dev'"
)
check(
	"start command resumes the newest session",
	policy.startCommand("acme/shop/dev", "omp", "/s/d/1.jsonl")
		== "OMP_DELEGATION_PROJECT='acme/shop/dev' omp --resume '/s/d/1.jsonl'"
)
```

- [ ] **Step 2: Run to verify they fail**

Run: `sh core/adapters/terminal/tern/delegation/tests/run.sh`
Expected: `FAIL start command resumes the newest session` (the old function treats the third argument as the session dir)

- [ ] **Step 3: Implement**

`policy.luau`:

```lua
-- `command` is the agent.yml launch string, already shell-quoted and carrying --session-dir.
function policy.startCommand(agentKey: string, command: string, resume: string?): string
	return string.format(
		"OMP_DELEGATION_PROJECT=%s %s%s",
		policy.shq(agentKey),
		command,
		if resume then " --resume " .. policy.shq(resume) else ""
	)
end
```

`window.luau` line 264:

```lua
		local cmd = policy.startCommand(agentKey, req.command, newestSession(dir))
```

(`dir` stays: it is still `~/.agent-workspace/sessions/<slug>`, the folder the launch's `--session-dir` points to, and `newestSession` reads it.)

- [ ] **Step 4: Run to verify they pass**

Run: `sh core/adapters/terminal/tern/delegation/tests/run.sh`
Expected: every line `ok`, exit 0

- [ ] **Step 5: Commit**

```bash
git add core/adapters/terminal/tern/delegation
git commit -m "refactor(delegation): session folder comes from the role's launch line"
```

---

### Task 5: Collector emits `sessions` rows (`lib/sessions.ts`, `collect.ts`)

**Files:**
- Create: `core/adapters/terminal/tern/dashboard/lib/sessions.ts`
- Modify: `core/adapters/terminal/tern/dashboard/collect.ts` (args ~line 15; output line 192)
- Test: `core/wizard/test/dashboard/sessions.test.ts`

**Interfaces:**
- Consumes: Task 1 (`parseFacts`, `baseStatus`, `nextText`, `underRoot`, `Facts`, `Base`, `WorkStatus`); `openCache`/`cached`/`saveCache` from `lib/headcache.ts`.
- Produces:
  - `interface Row { id: string; file: string; slug: string; project: string; role: string | null; cwd: string; title: string; created: number; active: number; exited: boolean; base: Base; next: string; recap: string; recapAt: number | null; pane?: number }`
  - `scanSessions(o: { home: string; root: string; days: number; now: number; cache: Cache<Facts | null>; marks: Record<string, number>; classify: Record<string, { recapAt: number; status: WorkStatus }> }): Row[]`
  - `readJson<T>(file: string, fallback: T): T`
  - Collector JSON gains `sessions: Row[]` (with `pane` filled from the existing pane map) and `root: string`.

- [ ] **Step 1: Write the failing tests**

```ts
// core/wizard/test/dashboard/sessions.test.ts
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openCache } from "../../../adapters/terminal/tern/dashboard/lib/headcache";
import { readJson, scanSessions } from "../../../adapters/terminal/tern/dashboard/lib/sessions";

let t: string, home: string;
const root = "/w/ws";
const NOW = Date.parse("2026-12-04T12:00:00Z");
beforeEach(() => {
  t = realpathSync(mkdtempSync(join(tmpdir(), "aw-sess-")));
  home = join(t, "home");
});
afterEach(() => rmSync(t, { recursive: true, force: true }));

const file = (dir: string, id: string, cwd: string, extra = "", ageMs = 60_000) => {
  mkdirSync(dir, { recursive: true });
  const f = join(dir, `2026-12-04T10-00-00-000Z_${id}.jsonl`);
  writeFileSync(f, `${JSON.stringify({ type: "title", title: `T ${id}` })}\n${JSON.stringify({ type: "session", id, timestamp: "2026-12-04T10:00:00Z", cwd })}\n${extra}`);
  const at = (NOW - ageMs) / 1000;
  utimesSync(f, at, at);
  return f;
};
const scan = (over: Partial<Parameters<typeof scanSessions>[0]> = {}) =>
  scanSessions({ home, root, days: 7, now: NOW, cache: openCache(join(t, "c.json")), marks: {}, classify: {}, ...over });
const ws = (slug: string) => join(home, ".agent-workspace", "sessions", slug);
const legacy = (name: string) => join(home, ".omp", "agent", "sessions", name);

test("workspace folders give main, project and role rows", () => {
  file(ws("main"), "a", root);
  file(ws("acme.shop"), "b", `${root}/projects/acme/shop/app`);
  file(ws("acme.shop.dev"), "c", `${root}/projects/acme/shop/app`);
  const rows = Object.fromEntries(scan().map((r) => [r.id, r]));
  expect(rows.a).toMatchObject({ slug: "main", project: "main", role: null, title: "T a" });
  expect(rows.b).toMatchObject({ slug: "acme.shop", project: "acme/shop", role: null });
  expect(rows.c).toMatchObject({ slug: "acme.shop.dev", project: "acme/shop", role: "dev" });
});

test("legacy omp folders are listed by header cwd", () => {
  file(legacy("-w-ws-projects-acme-shop-app"), "d", `${root}/projects/acme/shop/app`);
  expect(scan()[0]).toMatchObject({ id: "d", slug: "legacy", project: "acme/shop" });
});

test("a sibling checkout with a longer name is not listed", () => {
  file(legacy("-w-ws-real"), "e", "/w/ws-real");
  expect(scan()).toEqual([]);
});

test("subagent folders, changes.jsonl and old files are skipped", () => {
  const f = file(ws("main"), "a", root);
  mkdirSync(f.replace(/\.jsonl$/, ""));
  writeFileSync(join(f.replace(/\.jsonl$/, ""), "changes.jsonl"), "{}");
  file(ws("main"), "old", root, "", 8 * 86_400_000);
  expect(scan().map((r) => r.id)).toEqual(["a"]);
});

test("marks and classify results feed the base status", () => {
  const recap = JSON.stringify({ type: "model_usage", timestamp: "2026-12-04T11:00:00Z", purpose: "recap", completion: { reply: "Next: send it." } });
  file(ws("main"), "a", root, recap);
  expect(scan()[0]).toMatchObject({ base: { status: "waiting" }, next: "Next: send it.", recap: "Next: send it.", recapAt: Date.parse("2026-12-04T11:00:00Z") });
  expect(scan({ marks: { a: NOW } })[0].base.status).toBe("done");
  expect(scan({ classify: { a: { recapAt: Date.parse("2026-12-04T11:00:00Z"), status: "working" } } })[0].base).toEqual({ status: "in-progress", source: "suggested" });
});

test("readJson returns the fallback for a missing or half-written file", () => {
  expect(readJson(join(t, "none.json"), { x: 1 })).toEqual({ x: 1 });
  writeFileSync(join(t, "half.json"), '{"a":');
  expect(readJson(join(t, "half.json"), {})).toEqual({});
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `bun test core/wizard/test/dashboard/sessions.test.ts`
Expected: FAIL — `Cannot find module .../lib/sessions`

- [ ] **Step 3: Implement `lib/sessions.ts`**

```ts
// core/adapters/terminal/tern/dashboard/lib/sessions.ts
/** Every workspace session for the sessions view: ~/.agent-workspace/sessions/<slug>/ plus legacy ~/.omp folders. */
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { cached, type Cache } from "./headcache";
import { baseStatus, nextText, parseFacts, underRoot, type Base, type Facts, type WorkStatus } from "./worklog";

export interface Row {
  id: string;
  file: string;
  slug: string;
  project: string;
  role: string | null;
  cwd: string;
  title: string;
  created: number;
  active: number;
  exited: boolean;
  base: Base;
  next: string;
  recap: string;
  recapAt: number | null;
  pane?: number;
}

const BYTES = 65536;
const DAY = 86_400_000;
const ls = (d: string) => (existsSync(d) ? readdirSync(d) : []);

export function readJson<T>(file: string, fallback: T): T {
  try {
    return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as T) : fallback;
  } catch {
    return fallback; // the board may be mid-write; next tick reads it whole
  }
}

function slice(file: string, from: "head" | "tail"): string {
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    const len = Math.min(BYTES, size);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, from === "head" ? 0 : size - len);
    return buf.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/** project label and role from the folder slug, or from the cwd for legacy and main sessions. */
function labels(slug: string, cwd: string, root: string): { project: string; role: string | null } {
  const parts = slug.split(".");
  if (parts.length === 3) return { project: `${parts[0]}/${parts[1]}`, role: parts[2] };
  if (parts.length === 2) return { project: `${parts[0]}/${parts[1]}`, role: null };
  const m = cwd.slice(root.length).match(/^\/projects\/([^/]+)\/([^/]+)/);
  return { project: m ? `${m[1]}/${m[2]}` : "main", role: null };
}

export function scanSessions(o: {
  home: string;
  root: string;
  days: number;
  now: number;
  cache: Cache<Facts | null>;
  marks: Record<string, number>;
  classify: Record<string, { recapAt: number; status: WorkStatus }>;
}): Row[] {
  const ws = join(o.home, ".agent-workspace", "sessions");
  const omp = join(o.home, ".omp", "agent", "sessions");
  const name = basename(o.root);
  const dirs: [string, string][] = [
    ...ls(ws).map((s): [string, string] => [join(ws, s), s]),
    // omp names a folder after its cwd with / turned into -; the header cwd below decides.
    ...ls(omp).filter((d) => d.includes(name)).map((d): [string, string] => [join(omp, d), "legacy"]),
  ];
  const rows: Row[] = [];
  for (const [dir, slug] of dirs) {
    for (const f of ls(dir)) {
      if (!f.endsWith(".jsonl") || f === "changes.jsonl") continue;
      const file = join(dir, f);
      const st = statSync(file);
      if (!st.isFile() || o.now - st.mtimeMs > o.days * DAY) continue;
      const facts = cached(o.cache, file, st.mtimeMs, () => parseFacts(slice(file, "head"), slice(file, "tail")));
      if (!facts || (slug === "legacy" && !underRoot(facts.cwd, o.root))) continue;
      const sug = o.classify[facts.id];
      rows.push({
        id: facts.id,
        file,
        slug,
        ...labels(slug, facts.cwd, o.root),
        cwd: facts.cwd,
        title: facts.title,
        created: facts.created,
        active: st.mtimeMs,
        exited: facts.exited,
        base: baseStatus(facts, o.marks[facts.id], sug),
        next: nextText(facts),
        recap: facts.recap?.text ?? "",
        recapAt: facts.recap?.at ?? null,
      });
    }
  }
  return rows;
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `bun test core/wizard/test/dashboard/sessions.test.ts`
Expected: PASS (6 tests)

- [ ] **Step 5: Wire it into `collect.ts`**

Add the import next to the other `./lib` imports:

```ts
import { readJson, scanSessions } from "./lib/sessions";
```

After `saveCache(cache, join(STATE, "heads.json"));` (line 166), add:

```ts
// The sessions view: every workspace session, open or closed. The board writes marks.json and classify.json.
const days = Number(arg("days")) || 7;
const sessCache = openCache<import("./lib/worklog").Facts | null>(join(STATE, "sessions.json"));
const sessions = scanSessions({ home: HOME, root: WS, days, now, cache: sessCache, marks: readJson(join(STATE, "marks.json"), {}), classify: readJson(join(STATE, "classify.json"), {}) });
saveCache(sessCache, join(STATE, "sessions.json"));
const paneOf = new Map(Object.entries(panes).map(([pane, p]) => [p.session, Number(pane)]));
for (const s of sessions) s.pane = paneOf.get(s.id);
```

Change the output line (192) to include `sessions` and `root: WS`:

```ts
console.log(JSON.stringify({ now, root: WS, panes, dupes: dupes(Object.values(panes).map((p) => p.session)), delegations: delegations.filter((d) => !d.done || now - d.at < 3600_000), registry, agentTypes, routing, today, ompCount: owners.size, sessions }));
```

Make `sessionDirs` (lines 70–75) also scan `~/.agent-workspace/sessions/*/`, so panes and subagents of sessions stored there still resolve. Replace lines 71–75 with:

```ts
for (const base of [SESSIONS, join(HOME, ".agent-workspace", "sessions")])
  for (const cwd of ls(base))
    for (const e of ls(join(base, cwd))) {
      const m = e.match(/_([0-9a-f-]{36})$/);
      if (m) sessionDirs.set(m[1], join(base, cwd, e));
    }
```

- [ ] **Step 6: Smoke-run the collector**

Run: `bun core/adapters/terminal/tern/dashboard/collect.ts --root "$PWD" | bun -e 'const o=JSON.parse(await Bun.stdin.text()); console.log(o.sessions.length, Object.keys(o.sessions[0] ?? {}).join(","))'`
Expected: a count ≥ 0 and the `Row` keys; exit 0. (Reads this machine's sessions; prints counts only.)

- [ ] **Step 7: Run the dashboard tests and commit**

Run: `bun test core/wizard/test/dashboard`
Expected: PASS

```bash
git add core/adapters/terminal/tern/dashboard/lib/sessions.ts core/adapters/terminal/tern/dashboard/collect.ts core/wizard/test/dashboard/sessions.test.ts
git commit -m "feat(board): collector lists every workspace session"
```

---

### Task 6: Pure board helpers (`lib/sessions.luau`)

**Files:**
- Create: `core/adapters/terminal/tern/dashboard/lib/sessions.luau`
- Test: `core/adapters/terminal/tern/dashboard/tests/sessions.test.luau`

**Interfaces:**
- Consumes: `Row` fields from Task 5 (`id`, `file`, `slug`, `project`, `role`, `cwd`, `active`, `base.status`, `base.source`).
- Produces (module table `sessions`):
  - `sessions.status(row, agent): string` — `agent` is the Tern agent record for `row.pane` or `nil`; returns one of `done`, `needs`, `working`, `agent-done`, `waiting`, `in-progress`, `none`.
  - `sessions.GROUPS: { string }` — display order `{ "needs", "waiting", "agent-done", "working", "in-progress", "none", "done" }`.
  - `sessions.sort(rows, statusOf)` — in place; group order, then oldest `active` first.
  - `sessions.nextWaiting(rows, statusOf): any?` — first row whose status is `needs`, else `waiting`, oldest first.
  - `sessions.resumeCommand(row, registry, root, omp): string`
  - `sessions.parseClassify(out: string): string?` — `done` | `waiting` | `working` | `nil`.
  - `sessions.CLASSIFY_PROMPT: string`
  - `sessions.shq(s: string): string`

- [ ] **Step 1: Write the failing tests**

```lua
-- core/adapters/terminal/tern/dashboard/tests/sessions.test.luau
local sessions = require("../lib/sessions")

local failures = 0
local function check(name: string, ok: boolean)
	if ok then print("ok   " .. name) else failures += 1; print("FAIL " .. name) end
end

local function row(id, status, active, over)
	local r = { id = id, file = "/h/s/" .. id .. ".jsonl", slug = "main", cwd = "/w/ws", active = active, base = { status = status, source = "recap" } }
	for k, v in over or {} do r[k] = v end
	return r
end

-- status
check("a done mark beats a waiting agent", sessions.status(row("a", "done", 1), { state = "waiting_input" }) == "done")
check("tern waiting input is needs", sessions.status(row("a", "waiting", 1), { state = "waiting_input" }) == "needs")
check("tern alert is needs", sessions.status(row("a", "waiting", 1), { state = "idle", alert = true }) == "needs")
check("tern working is working", sessions.status(row("a", "waiting", 1), { state = "working" }) == "working")
check("no live agent keeps the base status", sessions.status(row("a", "agent-done", 1), nil) == "agent-done")

-- order
local rows = { row("w2", "waiting", 20), row("d", "done", 1), row("w1", "waiting", 10), row("n", "none", 5) }
local st = function(r) return sessions.status(r, nil) end
sessions.sort(rows, st)
check("groups, then oldest first", rows[1].id == "w1" and rows[2].id == "w2" and rows[3].id == "n" and rows[4].id == "d")
check("next waiting is the oldest waiting", sessions.nextWaiting(rows, st).id == "w1")
check("nothing waiting gives nil", sessions.nextWaiting({ row("d", "done", 1) }, st) == nil)

-- resume
local reg = { { key = "acme/shop/dev", launch = "omp --cwd '/w/ws/projects/acme/shop/app' --session-dir '/h/s/acme.shop.dev'" } }
check(
	"a role session resumes through its launch line",
	sessions.resumeCommand(row("r", "waiting", 1, { slug = "acme.shop.dev", file = "/h/s/acme.shop.dev/1.jsonl" }), reg, "/w/ws", "/bin/omp")
		== "omp --cwd '/w/ws/projects/acme/shop/app' --session-dir '/h/s/acme.shop.dev' --resume '/h/s/acme.shop.dev/1.jsonl'"
)
check(
	"main and legacy sessions resume through the launcher",
	sessions.resumeCommand(row("m", "waiting", 1), reg, "/w/ws", "/bin/omp")
		== "AGENT_WORKSPACE_OMP='/bin/omp' '/w/ws/omp' --resume '/h/s/m.jsonl'"
)
check(
	"resume command quotes paths with spaces and quotes",
	sessions.resumeCommand(row("q", "waiting", 1, { file = "/h/it's here/q.jsonl" }), {}, "/w/my ws", "/bin/omp")
		== "AGENT_WORKSPACE_OMP='/bin/omp' '/w/my ws/omp' --resume '/h/it'\\''s here/q.jsonl'"
)

-- classify
check("classify answer: one word", sessions.parseClassify("Working.\n") == "working")
check("classify answer: unknown is nil", sessions.parseClassify("maybe") == nil)
check("classify prompt names the three answers", string.find(sessions.CLASSIFY_PROMPT, "done", 1, true) ~= nil and string.find(sessions.CLASSIFY_PROMPT, "waiting", 1, true) ~= nil)

if failures > 0 then error(failures .. " failed") end
```

- [ ] **Step 2: Run to verify it fails**

Run: `sh core/adapters/terminal/tern/dashboard/tests/run.sh`
Expected: error — module `../lib/sessions` not found

- [ ] **Step 3: Implement**

```lua
-- core/adapters/terminal/tern/dashboard/lib/sessions.luau
-- Pure decisions for the sessions view: live status, order, resume command, classify answer.
local sessions = {}

sessions.GROUPS = { "needs", "waiting", "agent-done", "working", "in-progress", "none", "done" }
local RANK = {}
for i, g in sessions.GROUPS do RANK[g] = i end

function sessions.shq(s: string): string
	return "'" .. (string.gsub(s, "'", "'\\''")) .. "'"
end

-- Spec rules: 1 (mark) first, then Tern's live state (2–3), then the collector's base status (4–7).
function sessions.status(row: any, agent: any?): string
	if row.base.status == "done" then return "done" end
	if agent and (agent.state == "waiting_input" or agent.alert) then return "needs" end
	if agent and (agent.state == "working" or agent.busy) then return "working" end
	return row.base.status
end

function sessions.sort(rows: { any }, statusOf: (any) -> string)
	table.sort(rows, function(x, y)
		local rx, ry = RANK[statusOf(x)] or 99, RANK[statusOf(y)] or 99
		if rx ~= ry then return rx < ry end
		return x.active < y.active
	end)
end

function sessions.nextWaiting(rows: { any }, statusOf: (any) -> string): any?
	local best = nil
	for _, r in rows do
		local s = statusOf(r)
		if s == "needs" or s == "waiting" then
			if not best or RANK[s] < RANK[statusOf(best)] or (s == statusOf(best) and r.active < best.active) then best = r end
		end
	end
	return best
end

-- A role session resumes through its own launch line (it carries --session-dir); anything else through ./omp.
function sessions.resumeCommand(row: any, registry: { any }, root: string, omp: string): string
	local org, project, role = string.match(row.slug or "", "^([^.]+)%.([^.]+)%.([^.]+)$")
	if org then
		local key = org .. "/" .. project .. "/" .. role
		for _, r in registry do
			if r.key == key and r.launch then return r.launch .. " --resume " .. sessions.shq(row.file) end
		end
	end
	return "AGENT_WORKSPACE_OMP=" .. sessions.shq(omp) .. " " .. sessions.shq(root .. "/omp") .. " --resume " .. sessions.shq(row.file)
end

sessions.CLASSIFY_PROMPT = "Classify the state of the work in the session summary below. Answer with exactly one word: "
	.. "done (the requested work is finished), waiting (blocked on the user: a decision, an approval or a message to send), "
	.. "or working (the agent still has steps of its own).\n\nSummary:\n"

function sessions.parseClassify(out: string): string?
	local w = string.lower(string.match(out or "", "%a+") or "")
	return if w == "done" or w == "waiting" or w == "working" then w else nil
end

return sessions
```

- [ ] **Step 4: Run to verify it passes**

Run: `sh core/adapters/terminal/tern/dashboard/tests/run.sh`
Expected: every line `ok`, exit 0

- [ ] **Step 5: Commit**

```bash
git add core/adapters/terminal/tern/dashboard/lib/sessions.luau core/adapters/terminal/tern/dashboard/tests/sessions.test.luau
git commit -m "feat(board): pure helpers for the sessions view"
```

---

### Task 7: The "Sessions" view in `window.luau`

**Files:**
- Modify: `core/adapters/terminal/tern/dashboard/window.luau` (requires ~line 8; state ~line 25; `collect()` ~line 906; `view()` ~lines 666–667 and 727; CSS block ~line 761; `canvas_action` ~line 964)

**Interfaces:**
- Consumes: `col.sessions: Row[]`, `col.root`, `col.registry` (Task 5); `sessions.*` (Task 6); `config.omp` (board config).
- Produces: canvas actions `jump=<id>`, `done=<id>`, `reopen=<id>`, `classify=<id>`, `nextwait`, `days=<n>`, `showdone`; view id `sessions`.

The canvas is checked by hand (Step 6); the decisions it uses are tested in Task 6.

- [ ] **Step 1: Require the helpers and add state**

After `local safe = require("./lib/safe")`:

```lua
local sessions = require("./lib/sessions")
```

After `local viewMode = "table"` (and update its comment to `-- table | cards | roles | sessions`):

```lua
local sessDays = 7 -- sessions view window: 1 | 7 | 30
local showDone = false
local classifying: { [string]: boolean } = {}
local classifyErr: { [string]: boolean } = {}
```

- [ ] **Step 2: Pass the window to the collector**

In `collect()`, change the `tern.process.run` argument list to:

```lua
		tern.process.run({ config.bun, PLUGIN .. "/collect.ts", "--root", ROOT, "--days", tostring(sessDays) }, { timeout_ms = 20000 }, function(r, cx)
```

- [ ] **Step 3: Local state helpers (marks, classify)**

Add after `note()`:

```lua
-- marks.json / classify.json: the board is their only writer; the collector reads them each tick.
local function readState(name: string): { [string]: any }
	local ok, v = pcall(function() return tern.json.decode(tern.fs.read(STATE .. "/" .. name, 1048576)) end)
	return if ok and type(v) == "table" then v else {}
end
local function writeState(name: string, value: any)
	pcall(function() tern.fs.write(STATE .. "/" .. name, tern.json.encode(value)) end)
end
```

- [ ] **Step 4: Render the view**

Add before `local function view(cx: any)`:

```lua
local GROUP_LABEL = { needs = "NEEDS YOU NOW", waiting = "WAITING ON YOU", ["agent-done"] = "AGENT SAYS DONE", working = "WORKING", ["in-progress"] = "IN PROGRESS", none = "NO SUMMARY", done = "DONE" }
local function sessionsBody(agents: { any }): { any }
	local byPane = {}
	for _, a in agents do byPane[a.pane] = a end
	local rows = (col and col.sessions) or {}
	local statusOf = function(r) return sessions.status(r, r.pane and byPane[r.pane]) end
	sessions.sort(rows, statusOf)
	local count: { [string]: number } = {}
	for _, r in rows do
		local s = statusOf(r)
		count[s] = (count[s] or 0) + 1
	end
	local cls = function(s: string): string
		return if s == "needs" or s == "waiting" then "needs" elseif s == "done" or s == "none" then "idle" else "working"
	end
	local out, last = {}, nil
	for _, r in rows do
		local st = statusOf(r)
		if st ~= "done" or showDone then
			if st ~= last then
				table.insert(out, groupHead(cls(st), GROUP_LABEL[st] or st, count[st]))
				last = st
			end
			local age = nowMs() - r.active
			local pillText = (if r.base.source == "suggested" and st == r.base.status then "suggested · " else "") .. string.lower(GROUP_LABEL[st] or st)
			local acts = { span("awb-c awb-tab go", if r.pane then "⏎ focus" else "⏎ resume", "jump=" .. r.id) }
			push(acts, if st == "done" then span("awb-c go", "↺ reopen", "reopen=" .. r.id) else span("awb-c go", "✓ done", "done=" .. r.id))
			if r.recap ~= "" and st ~= "done" then
				push(acts, span("awb-c go", if classifying[r.id] then "… classifying" elseif classifyErr[r.id] then "? classify failed" else "? classify", "classify=" .. r.id))
			end
			table.insert(out, el("div", "awb-srow " .. ageClassOf(age), nil, {
				span("awb-c", r.project .. (if r.role then " · " .. r.role else "")),
				span("awb-c awb-stitle", oneLine(r.title, 60)),
				pill(cls(st), pillText),
				span("awb-c k", ago(age)),
				span("awb-c awb-snext", oneLine(r.next, 120)),
				el("div", "awb-sacts", nil, acts),
			}))
		end
	end
	local doneN = count.done or 0
	if doneN > 0 then table.insert(out, el("div", "awb-more", if showDone then "− hide done" else "+ " .. doneN .. " done", nil, "showdone")) end
	if #out == 0 then table.insert(out, el("div", "awb-notice", "No workspace sessions in the last " .. sessDays .. " days.", nil)) end
	return out
end
```

and next to `ago()`:

```lua
local function ageClassOf(ms: number): string
	return if ms > 3 * DAY then "aged-3d" elseif ms > DAY then "aged-1d" elseif ms > HOUR then "aged-1h" else ""
end
```

In `view()`, replace the `bodies` line (666) with:

```lua
	local bodies = { table = tableBody(groups, delegsByPane), cards = cardsBody(groups, delegsByPane), roles = rolesBody(agents), sessions = sessionsBody(agents) }
```

Replace the views line (727) with:

```lua
		el("div", "awb-views", nil, { vtab("table", "TABLE"), vtab("cards", "CARDS"), vtab("roles", "ROLES & TYPES"), vtab("sessions", "SESSIONS") }),
```

and after it, when `viewMode == "sessions"`, push the header controls instead of the group-by toggle (change line 730):

```lua
	if viewMode == "sessions" then
		push(headKids, span("awb-groupby", "⏭ next waiting", "nextwait"))
		for _, d in { 1, 7, 30 } do push(headKids, span("awb-vtab" .. (if sessDays == d then " on" else ""), d .. "d", "days=" .. d)) end
	elseif viewMode ~= "roles" then
		push(headKids, span("awb-groupby", "group: " .. groupBy .. " ⇅", "group"))
	end
```

Also exclude the detail panel in the sessions view (line 745): `if viewMode ~= "roles" and viewMode ~= "sessions" and sel then push(main, detail) end`.

- [ ] **Step 5: Actions**

In `canvas_action`, change the `view` branch to accept the new id:

```lua
	elseif ev.act == "view" then
		viewMode = if ev.value == "roles" or ev.value == "cards" or ev.value == "sessions" then ev.value else "table"
```

and add before `end` of the if-chain:

```lua
	elseif ev.act == "jump" or ev.act == "nextwait" then
		local byPane = {}
		for _, a in cx.agents:list() do byPane[a.pane] = a end
		local rows = (col and col.sessions) or {}
		local target = nil
		if ev.act == "nextwait" then
			target = sessions.nextWaiting(rows, function(r) return sessions.status(r, r.pane and byPane[r.pane]) end)
		else
			for _, r in rows do if r.id == ev.value then target = r end end
		end
		if target and target.pane then
			if byPane[target.pane] and byPane[target.pane].parked then cx.layout:unpark(target.pane) end
			local ok, e = pcall(function() cx.layout:focus(target.pane) end)
			note({ ev = "jump", id = target.id, pane = target.pane, ok = ok, err = if ok then nil else tostring(e) })
		elseif target and config then
			local cmd = sessions.resumeCommand(target, (col and col.registry) or {}, (col and col.root) or ROOT, config.omp)
			local ok, e = pcall(function() cx.layout:new_tab({ cwd = target.cwd, command = cmd }) end)
			note({ ev = "resume", id = target.id, ok = ok, err = if ok then nil else tostring(e) })
		end
	elseif ev.act == "done" or ev.act == "reopen" then
		local marks = readState("marks.json")
		marks[ev.value] = if ev.act == "done" then nowMs() else nil
		writeState("marks.json", marks)
		collect()
	elseif ev.act == "classify" and config and not classifying[ev.value] then
		for _, r in (col and col.sessions) or {} do
			if r.id == ev.value and r.recap ~= "" then
				classifying[r.id], classifyErr[r.id] = true, nil
				local id, recapAt = r.id, r.recapAt
				tern.process.run({ config.omp, "-p", "--no-tools", "--no-extensions", "--no-skills", "--no-rules", "--no-context-files", "--no-session", "--model", "@smol", sessions.CLASSIFY_PROMPT .. r.recap }, { timeout_ms = 60000 }, function(res, cx2)
					classifying[id] = nil
					local status = if res.status == 0 then sessions.parseClassify(res.stdout) else nil
					if status then
						local c = readState("classify.json")
						c[id] = { recapAt = recapAt, status = status, at = nowMs() }
						writeState("classify.json", c)
					else
						classifyErr[id] = true
						note({ ev = "classify_error", id = id, status = res.status, out = string.sub(res.stdout .. res.stderr, 1, 200) })
					end
					collect()
					if cx2 then render(cx2) end
				end)
			end
		end
	elseif ev.act == "days" then
		sessDays = tonumber(ev.value) or 7
		collect()
	elseif ev.act == "showdone" then
		showDone = not showDone
```

Add CSS rules inside the `tern.css("board", [[ … ]])` block, before `]] .. table.concat`:

```css
.awb-srow{display:grid;grid-template-columns:150px 1fr 150px 60px 2fr auto;gap:10px;align-items:center;padding:5px 20px;border-bottom:1px solid var(--line)}
.awb-srow.aged-1h{opacity:.9}.awb-srow.aged-1d{opacity:.75}.awb-srow.aged-3d{opacity:.55}
.awb-stitle{color:var(--cream)}.awb-snext{color:var(--mint)}
.awb-sacts{display:flex;gap:10px}
```

- [ ] **Step 6: Check by hand in Tern**

Run: `tern plugin reload agents-board` (or reopen Tern), open the palette → "Agents board" → **SESSIONS**.
Check, and write each result into the PR description:
1. Rows appear for `main` and project sessions; groups in the order needs → waiting → … ; oldest first.
2. **⏎ focus** on an open session focuses its pane; **⏎ resume** on a closed one opens a new tab that resumes that file (check the title).
3. **✓ done** moves the row into "+ N done"; sending a prompt in that session brings it back; **↺ reopen** works.
4. **? classify** shows "… classifying", then a *suggested* pill; `~/.agent-workspace/dashboard/classify.json` has the entry; no new session file appears under `~/.agent-workspace/sessions/`.
5. **⏭ next waiting** jumps to the top waiting row; **1d / 7d / 30d** change the list.
6. `~/.agent-workspace/dashboard/log.json` has no `render_error` or `collect_error` after these steps.

- [ ] **Step 7: Run the board tests and commit**

Run: `sh core/adapters/terminal/tern/dashboard/tests/run.sh && bun test core/wizard/test/dashboard`
Expected: PASS

```bash
git add core/adapters/terminal/tern/dashboard/window.luau
git commit -m "feat(board): sessions view with jump, done and classify"
```

---

### Task 8: C — the worklog extension and `./setup worklog`

**Files:**
- Create: `core/adapters/agent/omp/worklog/index.ts`
- Create: `.omp/extensions/worklog.ts`
- Create: `core/wizard/src/worklog.ts`
- Modify: `core/wizard/src/workspace.ts` (`Workspace` interface ~line 18; exports near `delegationExtension`; `roleAdd` launch array)
- Modify: `core/wizard/cli.ts` (header comment ~line 18; subcommand list line 50; cases after `delegation show`; `verify` line 110)
- Test: `core/wizard/test/worklog.test.ts`

**Interfaces:**
- Produces:
  - `WORKLOG_LINE: string`, `addWorklog(systemPrompt: string[]): string[]`, default export `worklog(pi)` in `core/adapters/agent/omp/worklog/index.ts`
  - `worklogEnabled(ws: Workspace): boolean`, `worklogExtension(core: string): string` in `workspace.ts`
  - `worklogOn(root, core)`, `worklogOff(root, core)`, `worklogChecks(root, core): Check[]` in `core/wizard/src/worklog.ts`

- [ ] **Step 1: Write the failing tests**

```ts
// core/wizard/test/worklog.test.ts
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import worklog, { addWorklog, WORKLOG_LINE } from "../../adapters/agent/omp/worklog/index";

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "aw-wl-")));
  process.env.AGENT_WORKSPACE_ROOT = root;
});
afterEach(() => {
  delete process.env.AGENT_WORKSPACE_ROOT;
  rmSync(root, { recursive: true, force: true });
});

const hooked = () => {
  const handlers: Record<string, (e: unknown) => unknown> = {};
  worklog({ on: (name: string, h: (e: unknown) => unknown) => (handlers[name] = h) } as never);
  return handlers;
};

test("the line is appended as one more system prompt block", () => {
  expect(addWorklog(["a", "b"])).toEqual(["a", "b", WORKLOG_LINE]);
  expect(WORKLOG_LINE).toContain("status: done|waiting|working · next:");
});

test("on: every prompt gets the line; a revive does not", () => {
  writeFileSync(join(root, "workspace.yml"), "worklog: on\norgs: []\nprojects: []\n");
  const h = hooked().before_agent_start;
  expect(h({ reason: "prompt", systemPrompt: ["base"] })).toEqual({ systemPrompt: ["base", WORKLOG_LINE] });
  expect(h({ reason: "revive", systemPrompt: ["base"] })).toBeUndefined();
});

test("off or absent: nothing is registered", () => {
  expect(hooked().before_agent_start).toBeUndefined();
  writeFileSync(join(root, "workspace.yml"), "worklog: off\norgs: []\nprojects: []\n");
  expect(hooked().before_agent_start).toBeUndefined();
});
```

Add to `core/wizard/test/workspace.test.ts`, in the `describe` that holds the launch tests (import `worklogOn`, `worklogOff` from `../src/worklog`):

```ts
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
```

- [ ] **Step 2: Run to verify they fail**

Run: `bun test core/wizard/test/worklog.test.ts core/wizard/test/workspace.test.ts`
Expected: FAIL — modules `worklog/index` and `../src/worklog` not found

- [ ] **Step 3: Implement the extension and loader**

```ts
// core/adapters/agent/omp/worklog/index.ts
/**
 * Worklog for agent-workspace: asks the agent to end each final reply with one status line that the agents board
 * reads. Loaded with `omp -e` by role launches and by the Main loader `<root>/.omp/extensions/worklog.ts`;
 * active only when workspace.yml has `worklog: on`.
 */
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const WORKLOG_LINE =
  "End every final reply of a turn with one last line, exactly: status: done|waiting|working · next: <one sentence>. " +
  "done = the requested work is finished; waiting = blocked on the user (a decision, an approval, a message to send); " +
  "working = you still have steps of your own. Write nothing after that line.";

export const addWorklog = (systemPrompt: string[]): string[] => [...systemPrompt, WORKLOG_LINE];

// this file is core/adapters/agent/omp/worklog/index.ts: the workspace root is five levels up
const root = () => (process.env.AGENT_WORKSPACE_ROOT ? resolve(process.env.AGENT_WORKSPACE_ROOT) : resolve(import.meta.dir, "../../../../.."));

function worklogOn(dir: string): boolean {
  const file = join(dir, "workspace.yml");
  if (!existsSync(file)) return false;
  try {
    const v = (Bun.YAML.parse(readFileSync(file, "utf8")) as { worklog?: unknown } | null)?.worklog;
    return v === "on" || v === true;
  } catch {
    return false;
  }
}

export default function worklog(pi: ExtensionAPI): void {
  if (!worklogOn(root())) return;
  pi.on("before_agent_start", (event: { reason?: string; systemPrompt: string[] }) =>
    event.reason === "revive" ? undefined : { systemPrompt: addWorklog(event.systemPrompt) },
  );
}
```

```ts
// .omp/extensions/worklog.ts
export { default } from "../../core/adapters/agent/omp/worklog/index.ts";
```

- [ ] **Step 4: Implement the wizard side**

`workspace.ts` — in `interface Workspace`, after `delegation?`:

```ts
  /** Agents end each final reply with a `status: … · next: …` line for the agents board. Absent = off. */
  worklog?: "on" | "off" | boolean;
```

after `roleSlug`:

```ts
export const worklogEnabled = (ws: Workspace): boolean => ws.worklog === "on" || ws.worklog === true;
export const worklogExtension = (core: string): string => join(core, "adapters", "agent", "omp", "worklog", "index.ts");
```

in `roleAdd`'s launch array, after the delegation element:

```ts
    ...(worklogEnabled(loadWorkspace(root)) ? [`-e ${shq(worklogExtension(core))}`] : []),
```

```ts
// core/wizard/src/worklog.ts
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadWorkspace, roleAdd, saveWorkspace, worklogEnabled, worklogExtension, type Check } from "./workspace";

/** Sets (or clears) workspace.yml `worklog` and regenerates every agent so launch commands follow it. */
function apply(root: string, core: string, on: boolean): void {
  const ws = loadWorkspace(root);
  if (on) ws.worklog = "on";
  else delete ws.worklog;
  saveWorkspace(root, ws);
  for (const p of ws.projects) for (const r of p.roles) roleAdd(root, core, `${p.org}/${p.id}`, r);
}

export const worklogOn = (root: string, core: string): void => apply(root, core, true);
export const worklogOff = (root: string, core: string): void => apply(root, core, false);

/** Checks for `verify` and `show`: loader present and every agent launched with the extension. */
export function worklogChecks(root: string, core: string): Check[] {
  const ws = loadWorkspace(root);
  if (!worklogEnabled(ws)) return [{ check: "worklog off", ok: true }];
  const checks: Check[] = [{ check: "worklog loader present", ok: existsSync(join(root, ".omp", "extensions", "worklog.ts")), detail: ".omp/extensions/worklog.ts is missing" }];
  const ext = `-e '${worklogExtension(core)}'`;
  for (const p of ws.projects)
    for (const r of p.roles) {
      const file = join(root, "agents", p.org, p.id, r, "agent.yml");
      checks.push({ check: `agent ${p.org}/${p.id}/${r} launches with worklog`, ok: existsSync(file) && readFileSync(file, "utf8").includes(ext), detail: "run: ./setup worklog on" });
    }
  return checks;
}
```

`cli.ts`:
- header comment, after the delegation line: ` *   ./setup worklog on|off|show      agents end each reply with a status line the agents board reads`
- import: `import { worklogChecks, worklogOff, worklogOn } from "./src/worklog";`
- line 50: add `"worklog"` to the subcommand list.
- cases after `delegation show`:

```ts
    case "worklog on":
      worklogOn(ROOT, CORE);
      return print("worklog on; restart running agents to pick it up");
    case "worklog off":
      worklogOff(ROOT, CORE);
      return print("worklog off");
    case "worklog show":
      return print(worklogChecks(ROOT, CORE).map((c) => `${c.ok ? "✓" : "✗"} ${c.check}${c.detail && !c.ok ? ` — ${c.detail}` : ""}`).join("\n"));
```

- `verify` (line 110): add `...worklogChecks(ROOT, CORE),` after the delegation checks.

- [ ] **Step 5: Run the tests to verify they pass**

Run: `bun test core/wizard/test`
Expected: PASS (whole wizard suite: the launch line changed in Task 3 and here)

- [ ] **Step 6: Smoke-check the extension with omp**

Run (in a scratch dir, no session written):
`cd "$(mktemp -d)" && printf 'worklog: on\norgs: []\nprojects: []\n' > workspace.yml && AGENT_WORKSPACE_ROOT="$PWD" omp -p --no-skills --no-rules --no-context-files --no-session --model @smol -e <repo>/core/adapters/agent/omp/worklog/index.ts "say hi" | tail -1`
Expected: a last line matching `status: (done|waiting|working)`.

- [ ] **Step 7: Commit**

```bash
git add core/adapters/agent/omp/worklog .omp/extensions/worklog.ts core/wizard/src/worklog.ts core/wizard/src/workspace.ts core/wizard/cli.ts core/wizard/test/worklog.test.ts core/wizard/test/workspace.test.ts
git commit -m "feat: worklog extension, ./setup worklog on|off|show"
```

---

### Task 9: Docs and final verification

**Files:**
- Modify: `README.md` (sections "Commands" line 77, "Agents board" line 124)
- Modify: `CHANGELOG.md` (new `## Unreleased` at the top)

- [ ] **Step 1: README**

In "Agents board", add a paragraph:

```markdown
**Sessions view.** The SESSIONS tab lists every omp session started from the workspace in the last 1, 7 or 30 days,
open or closed, grouped as needs you now → waiting on you → agent says done → working → no summary, oldest first.
Each row shows the session's "next" line from its latest recap. **⏎ focus** jumps to its pane, **⏎ resume** opens a
closed one in a new tab, **✓ done** hides it until you send it a new prompt, **? classify** asks the smol model to
sort its recap (only when clicked), and **⏭ next waiting** jumps to the session that has waited longest.

Start Main and hand-run sessions with `./omp` instead of `omp`: sessions then live in
`~/.agent-workspace/sessions/<main | org.project | org.project.role>/`, the folders the board reads. Role agents and
delegations use the same folders on their own. Sessions started with plain `omp` stay in `~/.omp/agent/sessions`;
the board still lists the ones whose folder is inside the workspace.
```

In "Commands", add: `./setup worklog on|off|show` — "agents end each reply with `status: … · next: …`, which the sessions view shows as the agent's own status".

- [ ] **Step 2: CHANGELOG**

```markdown
## Unreleased

### Agents board
- Sessions view: every workspace session, open or closed, with a work status, the recap's next step, jump / resume, done marks and on-demand classify.
- `./omp` launcher: Main and hand-run sessions are stored in `~/.agent-workspace/sessions/`; role launches add `--session-dir` there, and delegation reuses it.
- `./setup worklog on|off|show`: agents end each reply with a status line the board reads.
```

- [ ] **Step 3: Full verification**

Run, in order:
1. `bun test core/wizard/test` → all pass
2. `sh core/adapters/terminal/tern/dashboard/tests/run.sh` → all `ok`
3. `sh core/adapters/terminal/tern/delegation/tests/run.sh` → all `ok`
4. `./setup verify` on a regenerated workspace (after `./setup role add` or `./setup delegation on`) → the new `keeps sessions in the workspace` checks pass, and its existing `no org … words in the tool repo` check stays green

- [ ] **Step 4: Commit**

```bash
git add README.md CHANGELOG.md
git commit -m "docs: sessions view, ./omp launcher and worklog"
```
