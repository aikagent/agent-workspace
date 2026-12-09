import { describe, expect, test } from "bun:test";
import { catalog, draft, JEV_JUDGE, jevUsable, judgeChecks, login, modelRoles, pluginExtensionEntries, proposeRouting, setJevJudge, usageLines, type Runner } from "../src/omp";

const CORE = "/tool/core";
const calls: { cmd: string; args: string[]; cwd: string }[] = [];
const runner =
  (stdout: string, status = 0): Runner =>
  (cmd, args, opts) => (calls.push({ cmd, args, cwd: opts.cwd }), { status, stdout });

describe("draft", () => {
  test("runs omp headless and read-only in the repo folder (anything but reads needs an approval nobody can give)", () => {
    calls.length = 0;
    draft(runner("text"), CORE, "/ws/projects/acme/app/app", "write it");
    expect(calls[0]).toEqual({
      cmd: "omp",
      args: ["-p", "--no-session", "--approval-mode", "always-ask", "--tools", "read,grep,glob", "--config", "/tool/core/adapters/agent/omp/draft.yml", "write it"],
      cwd: "/ws/projects/acme/app/app",
    });
  });

  test("strips a surrounding code fence and fails soft", () => {
    expect(draft(runner("```markdown\n# App\nBuild: make\n```\n"), CORE, "/r", "p")).toBe("# App\nBuild: make");
    expect(draft(runner("", 1), CORE, "/r", "p")).toBeUndefined();
  });
});

describe("proposeRouting", () => {
  const report = (provider: string) => ({ provider, limits: [{ id: `${provider}:5h`, amount: { usedFraction: 0.1 }, window: { durationMs: 18_000_000 } }] });

  test("keeps the role's current model first, then one model per other signed-in provider", () => {
    const current = { task: "a/mid" };
    const catalog = { a: ["a/mid", "a/big"], b: ["b/mid"], c: ["c/mid"] };
    expect(proposeRouting([report("a"), report("b")], current, ["task"], catalog)).toEqual({ task: ["a/mid", "b/mid"] });
  });
});

describe("reading omp's model setup", () => {
  test("current model roles come from omp config list", () => {
    const out = '  modelRoles = {"default":"a/big","task":"a/mid:high"} (record)\n  retry.enabled = true (boolean)\n';
    expect(modelRoles(runner(out), "/r")).toEqual({ default: "a/big", task: "a/mid:high" });
    expect(modelRoles(runner("  retry.enabled = true (boolean)\n"), "/r")).toEqual({});
  });

  test("the chat model catalog is grouped by provider", () => {
    const out = JSON.stringify({
      models: [
        { provider: "a", kind: "chat", selector: "a/mid" },
        { provider: "a", kind: "image", selector: "a/pic" },
        { provider: "b", kind: "chat", selector: "b/mid" },
      ],
    });
    expect(catalog(runner(out), "/r")).toEqual({ a: ["a/mid"], b: ["b/mid"] });
    expect(catalog(runner("", 1), "/r")).toEqual({});
  });
});

describe("pluginExtensionEntries", () => {
  test("reads enabled npm plugins' manifest extensions, relative to the plugin path; marketplace is ignored", () => {
    const out = JSON.stringify({
      npm: [
        { name: "a", version: "1", path: "/p/a", manifest: { extensions: ["ext/one.ts", "ext/two"] }, enabled: true },
        { name: "b", path: "/p/b", manifest: { extensions: "ext/three.ts" }, enabled: true },
        { name: "c", path: "/p/c", manifest: { extensions: "ext/four.ts" }, enabled: false },
        { name: "d", path: "/p/d", enabled: true },
      ],
      marketplace: [{ id: "x", entries: [{ installPath: "/p/x" }] }],
    });
    expect(pluginExtensionEntries(runner(out), "/r")).toEqual(["/p/a/ext/one.ts", "/p/a/ext/two", "/p/b/ext/three.ts"]);
    expect(pluginExtensionEntries(runner("not json"), "/r")).toEqual([]);
    expect(pluginExtensionEntries(runner("", 1), "/r")).toEqual([]);
  });
});

describe("usageLines", () => {
  test("one entry per provider account, tier-only meters labelled, percent rounded", () => {
    const meter = (label: string, used: number, scope?: { tier?: string; shared?: boolean }) => ({ id: label, amount: { usedFraction: used }, window: { label }, scope });
    const reports = [
      { provider: "a", limits: [meter("5h", 0.123), meter("7d", 0.04, { tier: "big" }), meter("plan", 0.5, { tier: "pro", shared: true })] },
      { provider: "a", limits: [meter("5h", 0.9)] },
    ];
    expect(usageLines(reports)).toEqual({ a: ["5h: 12%", "7d (big only): 4%", "plan: 50%"], "a (account 2)": ["5h: 90%"] });
  });
});

describe("the judge model", () => {
  const list = (roles: Record<string, string>) => `  modelRoles = ${JSON.stringify(roles)} (record)\n`;
  // omp lists a provider's judge models only once that provider has a key.
  const judges = (...selectors: string[]) => JSON.stringify({ models: selectors.map((selector) => ({ provider: selector.split("/")[0], kind: "judge", selector })) });
  const omp =
    (roles: Record<string, string>, listed: string): Runner =>
    (cmd, args, opts) => (calls.push({ cmd, args, cwd: opts.cwd }), { status: 0, stdout: args[0] === "models" ? listed : list(roles) });
  const withKey = judges("openrouter/~typesafe/jev-latest", "openrouter/typesafe/jev-1.14");

  test("passes when the judge is jev and jev is usable", () => {
    expect(judgeChecks(omp({ judge: "openrouter/~typesafe/jev-latest" }, withKey), "/r")[0].ok).toBe(true);
  });

  test("a pinned jev version counts as jev", () => {
    expect(judgeChecks(omp({ judge: "openrouter/typesafe/jev-1.14" }, withKey), "/r")[0].ok).toBe(true);
  });

  test("no judge passes: jev is optional, the routing step offers it", () => {
    const [c] = judgeChecks(omp({ default: "a/big" }, withKey), "/r");
    expect(c.ok).toBe(true);
    expect(c.check).toContain("./setup routing");
  });

  test("fails when the judge is jev but omp has no OpenRouter key", () => {
    const [c] = judgeChecks(omp({ judge: "openrouter/~typesafe/jev-latest" }, judges()), "/r");
    expect(c.ok).toBe(false);
    expect(c.detail).toContain("omp login openrouter");
  });

  test("another judge the engineer chose passes", () => {
    expect(judgeChecks(omp({ judge: "a/small" }, judges("a/small")), "/r")[0].ok).toBe(true);
  });

  test("jev is usable only when omp lists a jev judge model", () => {
    expect(jevUsable(omp({}, withKey), "/r")).toBe(true);
    expect(jevUsable(omp({}, judges("a/small")), "/r")).toBe(false);
    expect(jevUsable(omp({}, "not json"), "/r")).toBe(false);
  });

  test("setting jev keeps the global roles and never copies project or overlay roles into them", () => {
    calls.length = 0;
    const layered: Runner = (cmd, args, opts) => (
      calls.push({ cmd, args, cwd: opts.cwd }),
      { status: 0, stdout: args.includes("--scope") ? list({ default: "a/big" }) : list({ default: "a/big", task: "project/mid" }) }
    );
    setJevJudge(layered, "/r");
    const set = calls.find((c) => c.args[1] === "set");
    expect(set?.args).toEqual(["config", "set", "modelRoles", JSON.stringify({ default: "a/big", judge: JEV_JUDGE })]);
  });

  test("login can go straight to one provider, with the terminal handed to omp", () => {
    calls.length = 0;
    const inherit: (boolean | undefined)[] = [];
    login((cmd, args, opts) => (calls.push({ cmd, args, cwd: opts.cwd }), inherit.push(opts.inherit), { status: 0, stdout: "" }), "/r", "openrouter");
    expect(calls[0].args).toEqual(["login", "openrouter"]);
    expect(inherit[0]).toBe(true);
  });
});
