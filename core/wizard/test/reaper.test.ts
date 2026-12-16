import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { labelOverride } from "../../adapters/agent/omp/docker-ops/skills/docker-compose-ops/scripts/budget";
import { claim, liveClaims, modeOf, plan, processStarts, readClaims, readModes, reap, release, setMode, type PlanInput } from "../../adapters/agent/omp/docker-ops/skills/docker-compose-ops/scripts/reaper";

const keep = { projects: ["observability"], containers: ["shop-cache-1"] };
const MIN = 60_000;

describe("a stack's mode", () => {
  test("the keep-list wins over the mode file: a kept project is never stopped", () => {
    expect(modeOf("observability", { modes: { observability: { mode: "ephemeral" } }, keep, label: "ephemeral" }).mode).toBe("keep");
  });
  test("the mode file wins over the label", () => {
    expect(modeOf("shop", { modes: { shop: { mode: "keep" } }, keep, label: "ephemeral" }).mode).toBe("keep");
  });
  test("the keep-list wins over the label", () => {
    expect(modeOf("observability", { modes: {}, keep, label: "ephemeral" }).mode).toBe("keep");
  });
  test("the label is used when nothing else says", () => {
    expect(modeOf("shop", { modes: {}, keep, label: "ephemeral" }).mode).toBe("ephemeral");
  });
  test("no mode file entry, keep-list entry or label: unmarked", () => {
    expect(modeOf("shop", { modes: {}, keep }).mode).toBe("unmarked");
  });
  test("an unknown label value is unmarked, never ephemeral", () => {
    expect(modeOf("shop", { modes: {}, keep, label: "yes" }).mode).toBe("unmarked");
  });
  test("removal is only on when the mode file says so for an ephemeral stack", () => {
    expect(modeOf("shop", { modes: { shop: { mode: "ephemeral", remove: true } }, keep }).remove).toBe(true);
    expect(modeOf("shop", { modes: { shop: { mode: "keep", remove: true } }, keep }).remove).toBe(false);
    expect(modeOf("shop", { modes: {}, keep, label: "ephemeral" }).remove).toBe(false);
  });
});

describe("which claims are live", () => {
  const starts: Record<number, string> = { 100: "Wed Dec 16 08:27:37 2026" };
  const startOf = (pid: number) => starts[pid] ?? null;
  test("a claim whose process runs with the same start time is live", () => {
    expect(liveClaims([{ pid: 100, pidStart: "Wed Dec 16 08:27:37 2026" }], startOf)).toHaveLength(1);
  });
  test("a process id reused by another program (different start time) is dead", () => {
    expect(liveClaims([{ pid: 100, pidStart: "Tue Dec 15 09:00:00 2026" }], startOf)).toHaveLength(0);
  });
  test("a missing process is dead", () => {
    expect(liveClaims([{ pid: 999, pidStart: "Wed Dec 16 08:27:37 2026" }], startOf)).toHaveLength(0);
  });
});

describe("what the reaper does", () => {
  const now = 1_000 * MIN;
  const base = (over: Partial<PlanInput>): PlanInput => ({
    running: [{ stack: "shop", containers: ["shop-web-1", "shop-db-1"], label: "ephemeral" }],
    claims: {},
    modes: {},
    keep: { projects: [], containers: [] },
    orphanedSince: {},
    now,
    graceMs: 10 * MIN,
    kubeContext: "kind-dev",
    startOf: () => null,
    ...over,
  });

  test("an ephemeral stack first seen without a live claim is only noted, not stopped", () => {
    const r = plan(base({}));
    expect(r.actions).toEqual([]);
    expect(r.orphanedSince).toEqual({ shop: now });
  });

  test("an ephemeral stack without a live claim for the grace period is stopped", () => {
    const r = plan(base({ orphanedSince: { shop: now - 10 * MIN } }));
    expect(r.actions).toEqual([{ stack: "shop", kind: "stop", cmd: ["docker", "compose", "-p", "shop", "stop"] }]);
  });

  test("within the grace period nothing happens", () => {
    expect(plan(base({ orphanedSince: { shop: now - 9 * MIN } })).actions).toEqual([]);
  });

  test("a live claim keeps the stack running and clears its orphan time", () => {
    const r = plan(base({ orphanedSince: { shop: now - 60 * MIN }, claims: { shop: [{ pid: 7, pidStart: "x" }] }, startOf: () => "x" }));
    expect(r.actions).toEqual([]);
    expect(r.orphanedSince).toEqual({});
  });

  test("two processes claim one stack: one ending keeps it running", () => {
    const starts: Record<number, string> = { 8: "b" };
    const r = plan(base({ orphanedSince: {}, claims: { shop: [{ pid: 7, pidStart: "a" }, { pid: 8, pidStart: "b" }] }, startOf: (p) => starts[p] ?? null }));
    expect(r.actions).toEqual([]);
  });

  test("keep and unmarked stacks are never stopped; unmarked ones are reported", () => {
    const r = plan(
      base({
        running: [
          { stack: "observability", containers: ["observability-web-1"] },
          { stack: "scratch-db", containers: ["scratch-db-1"] },
        ],
        keep: { projects: ["observability"], containers: [] },
        orphanedSince: { observability: 0, "scratch-db": 0 },
      }),
    );
    expect(r.actions).toEqual([]);
    expect(r.unmarked).toEqual(["scratch-db"]);
  });

  test("a kept container inside an ephemeral stack is skipped: only the others are stopped", () => {
    const r = plan(base({ running: [{ stack: "shop", containers: ["shop-web-1", "shop-cache-1"], label: "ephemeral" }], keep, orphanedSince: { shop: 0 } }));
    expect(r.actions).toEqual([{ stack: "shop", kind: "stop", cmd: ["docker", "stop", "shop-web-1"] }]);
  });

  test("remove: true takes the stack down without -v", () => {
    const r = plan(base({ modes: { shop: { mode: "ephemeral", remove: true } }, orphanedSince: { shop: 0 } }));
    expect(r.actions).toEqual([{ stack: "shop", kind: "remove", cmd: ["docker", "compose", "-p", "shop", "down"] }]);
  });

  test("a namespace is scaled to zero on the configured context", () => {
    const r = plan(base({ running: [{ stack: "ns/shop-dev", containers: ["k8s_web_x"], label: "ephemeral" }], orphanedSince: { "ns/shop-dev": 0 } }));
    expect(r.actions[0].cmd).toEqual(["kubectl", "--context", "kind-dev", "-n", "shop-dev", "scale", "deployment,statefulset", "--all", "--replicas=0"]);
  });

  test("only e2e- namespaces are ever deleted; others are scaled to zero even with remove: true", () => {
    const run = (ns: string) =>
      plan(base({ running: [{ stack: `ns/${ns}`, containers: ["k8s_x"] }], modes: { [`ns/${ns}`]: { mode: "ephemeral", remove: true } }, orphanedSince: { [`ns/${ns}`]: 0 } })).actions[0];
    expect(run("e2e-t1-shop")).toEqual({ stack: "ns/e2e-t1-shop", kind: "remove", cmd: ["kubectl", "--context", "kind-dev", "delete", "namespace", "e2e-t1-shop"] });
    expect(run("shop-dev").kind).toBe("stop");
  });

  test("a namespace with no cluster context configured is never touched", () => {
    const r = plan(base({ running: [{ stack: "ns/shop-dev", containers: ["k8s_x"], label: "ephemeral" }], orphanedSince: { "ns/shop-dev": 0 }, kubeContext: "" }));
    expect(r.actions).toEqual([]);
  });

  test("kube-system and default are never touched", () => {
    for (const ns of ["kube-system", "default"]) {
      const r = plan(base({ running: [{ stack: `ns/${ns}`, containers: ["k8s_x"] }], modes: { [`ns/${ns}`]: { mode: "ephemeral" } }, orphanedSince: { [`ns/${ns}`]: 0 } }));
      expect(r.actions).toEqual([]);
    }
  });

  test("system namespaces are not listed as unmarked (they are never the engineer's to mark)", () => {
    const r = plan(base({ running: [{ stack: "ns/kube-system", containers: ["k8s_coredns"] }, { stack: "ns/default", containers: ["k8s_x"] }] }));
    expect(r.unmarked).toEqual([]);
  });

  test("an orphan time recorded before a later claim is stale: the grace period starts again when that claim dies", () => {
    // seen unclaimed at t=0, claimed at 2 min, the claiming session died; now is 121 min
    const r = plan(base({ orphanedSince: { shop: 0 }, claims: { shop: [{ pid: 7, pidStart: "a", since: 2 * MIN }] }, startOf: () => null, now: 121 * MIN }));
    expect(r.actions).toEqual([]);
    expect(r.orphanedSince).toEqual({ shop: 121 * MIN });
  });

  test("a clean exit restarts the grace period: the released claim counts from the exit", () => {
    // seen unclaimed at t=0, claimed at 2 min, the session quit at 120 min (claim released)
    const r = plan(base({ orphanedSince: { shop: 0 }, claims: { shop: [{ pid: 7, pidStart: "released", since: 120 * MIN }] }, startOf: () => null, now: 120 * MIN }));
    expect(r.actions).toEqual([]);
    expect(plan(base({ orphanedSince: r.orphanedSince, now: 131 * MIN })).actions).toHaveLength(1);
  });

  test("a namespace on a cluster that is not local is never touched", () => {
    const r = plan(base({ running: [{ stack: "ns/shop-dev", containers: ["k8s_x"], label: "ephemeral" }], orphanedSince: { "ns/shop-dev": 0 }, localContext: false }));
    expect(r.actions).toEqual([]);
  });

  test("a stack that stopped running is forgotten", () => {
    expect(plan(base({ running: [], orphanedSince: { shop: 0 } })).orphanedSince).toEqual({});
  });
});

describe("the compose label override", () => {
  test("labels every service with the mode and project, as valid compose YAML", () => {
    expect(Bun.YAML.parse(labelOverride("shop", "ephemeral", ["web", "db"]))).toEqual({
      services: { web: { labels: { "aw.mode": "ephemeral", "aw.project": "shop" } }, db: { labels: { "aw.mode": "ephemeral", "aw.project": "shop" } } },
    });
  });
});

describe("process ids that cannot exist", () => {
  test("do not hide the start times of the live ones", () => {
    expect(processStarts([process.pid, 99_999_999, -1])[process.pid]).toBeTruthy();
  });
});

describe("process start times", () => {
  test("do not depend on the caller's locale or time zone", () => {
    const saved = { LANG: process.env.LANG, LC_ALL: process.env.LC_ALL, TZ: process.env.TZ };
    try {
      const a = processStarts([process.pid]);
      Object.assign(process.env, { LANG: "fr_FR.UTF-8", LC_ALL: "fr_FR.UTF-8", TZ: "Pacific/Auckland" });
      expect(processStarts([process.pid])).toEqual(a);
      expect(a[process.pid]).toBeTruthy();
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
});

describe("a reap pass against the engine", () => {
  let home: string;
  let bin: string;
  let calls: string;
  const savedPath = process.env.PATH;
  const dir = () => join(home, ".agent-workspace", "docker");
  const budget = (enabled: boolean, ctx = "") =>
    writeFileSync(join(dir(), "budget.yml"), `reserve_mib: 1024\nkube_context: ${JSON.stringify(ctx)}\nreaper: { enabled: ${enabled}, grace_minutes: 10 }\nbudgets: {}\n`);
  const lifecycle = () => (existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter((l) => l && !/^(docker (ps|inspect)|kubectl .*(get|config))/.test(l)) : []);

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "aw-reap-"));
    bin = join(home, "bin");
    calls = join(home, "calls.log");
    mkdirSync(bin);
    mkdirSync(dir(), { recursive: true });
    // fake engine: logs every call; `docker ps` prints one compose stack "shop"
    writeFileSync(join(bin, "docker"), `#!/bin/sh\necho "docker $*" >> ${calls}\ncase "$1" in ps) cat ${join(home, "ps.txt")};; esac\n`);
    writeFileSync(join(home, "ps.txt"), "shop-web-1\tshop\t\t\n");
    writeFileSync(join(bin, "kubectl"), `#!/bin/sh\necho "kubectl $*" >> ${calls}\necho '{"clusters":[],"contexts":[],"items":[]}'\n`);
    chmodSync(join(bin, "docker"), 0o755);
    chmodSync(join(bin, "kubectl"), 0o755);
    process.env.PATH = `${bin}:${savedPath}`;
    writeFileSync(join(dir(), "keep.yml"), "projects: []\ncontainers: []\n");
    setMode(dir(), "shop", "ephemeral");
    writeFileSync(join(dir(), "reaper.json"), JSON.stringify({ orphanedSince: { shop: 0 } }));
  });
  afterEach(() => {
    process.env.PATH = savedPath;
    rmSync(home, { recursive: true, force: true });
  });

  test("disabled: reports the stop, runs no lifecycle command, writes no log", () => {
    budget(false);
    const r = reap(dir(), 60 * MIN);
    expect(r.actions.map((a) => a.cmd.join(" "))).toEqual(["docker compose -p shop stop"]);
    expect(lifecycle()).toEqual([]);
    expect(existsSync(join(dir(), "reaper.log"))).toBe(false);
  });

  test("enabled: stops the ephemeral stack past its grace period and logs it", () => {
    budget(true);
    const r = reap(dir(), 60 * MIN);
    expect(r.actions[0].done).toBe(true);
    expect(lifecycle()).toEqual(["docker compose -p shop stop"]);
    expect(readFileSync(join(dir(), "reaper.log"), "utf8")).toContain("compose");
  });

  test("a missing or broken keep-list: nothing is stopped (it may have held the stack)", () => {
    budget(true);
    rmSync(join(dir(), "keep.yml"));
    symlinkSync(join(home, "gone.yml"), join(dir(), "keep.yml"));
    expect(reap(dir(), 60 * MIN).actions.every((a) => !a.done)).toBe(true);
    expect(lifecycle()).toEqual([]);
  });

  test("a stack whose containers carry both labels counts as keep", () => {
    budget(true);
    writeFileSync(join(dir(), "modes.yml"), "");
    writeFileSync(join(home, "ps.txt"), "shop-web-1\tshop\t\tephemeral\nshop-db-1\tshop\t\tkeep\n");
    reap(dir(), 60 * MIN);
    expect(lifecycle()).toEqual([]);
  });

  test("claims of processes that are gone are removed", () => {
    budget(false);
    claim(dir(), "shop", { pid: 999_999, pidStart: "never" });
    reap(dir(), 60 * MIN);
    expect(readClaims(dir())).toEqual({});
  });

  test("a stray file in claims/ does not stop the pass", () => {
    budget(false);
    writeFileSync(join(dir(), "claims-stray"), "");
    mkdirSync(join(dir(), "claims"), { recursive: true });
    writeFileSync(join(dir(), "claims", ".DS_Store"), "");
    expect(() => reap(dir(), 60 * MIN)).not.toThrow();
  });
});

describe("claims and modes on disk", () => {
  let dir: string;
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "aw-reaper-"))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("a released claim stays as a dead marker with the release time; other processes' claims are untouched", () => {
    claim(dir, "ns/shop-dev", { pid: 7, pidStart: "a", cwd: "/w" });
    claim(dir, "ns/shop-dev", { pid: 8, pidStart: "b", cwd: "/w" });
    const before = Date.now();
    release(dir, 7);
    const byPid = Object.fromEntries(readClaims(dir)["ns/shop-dev"].map((c) => [c.pid, c]));
    expect(byPid[7].pidStart).toBe("released");
    expect(byPid[7].since).toBeGreaterThanOrEqual(before);
    expect(byPid[8].pidStart).toBe("b");
  });

  test("a claim needs a real stack name", () => {
    for (const bad of ["", ".", ".."]) expect(() => claim(dir, bad, { pid: 7, pidStart: "a" })).toThrow();
  });

  test("a hand-written `stack: keep` is read as keep", () => {
    writeFileSync(join(dir, "modes.yml"), "shop: keep\nscratch: ephemeral\nodd: maybe\n");
    expect(readModes(dir)).toEqual({ shop: { mode: "keep" }, scratch: { mode: "ephemeral" } });
  });

  test("setting a mode keeps the other entries and the file stays readable YAML", () => {
    setMode(dir, "shop", "ephemeral");
    setMode(dir, "observability", "keep");
    setMode(dir, "shop", "keep");
    const file = join(dir, "modes.yml");
    expect(existsSync(file)).toBe(true);
    expect(Bun.YAML.parse(readFileSync(file, "utf8"))).toEqual({ shop: { mode: "keep" }, observability: { mode: "keep" } });
  });
});
