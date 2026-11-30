import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DASHBOARD_ID, dashboardChecks, dashboardEnabled, dashboardOff, dashboardOn, ternLinkArgs, ternLinkCommand } from "../../src/dashboard";
import { STEPS } from "../../src/progress";

const CORE = join(import.meta.dir, "..", "..", "..");
const PLUGIN = join(CORE, "adapters", "terminal", "tern", "dashboard");
let home: string;
let bin: string;
const state = () => join(home, ".agent-workspace", "dashboard");
const config = () => JSON.parse(readFileSync(join(state(), "config.json"), "utf8"));
const tool = (n: string) => {
  const f = join(bin, n);
  writeFileSync(f, "");
  return f;
};
const which = (n: string) => (n === "omp" || n === "tern" ? join(bin, n) : undefined);
const listing = (plugins: unknown) => () => ({ status: 0, stdout: JSON.stringify(plugins) });

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "aw-dash-")));
  bin = join(home, "bin");
  mkdirSync(bin);
  for (const n of ["bun", "omp", "tern"]) tool(n);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("dashboard on / off", () => {
  test("on records the absolute bun, omp and tern paths in ~/.agent-workspace/dashboard/config.json", () => {
    expect(dashboardEnabled(home)).toBe(false);
    dashboardOn(home, join(bin, "bun"), which);
    expect(config()).toEqual({ bun: join(bin, "bun"), omp: join(bin, "omp"), tern: join(bin, "tern") });
    expect(dashboardEnabled(home)).toBe(true);
    expect(statSync(state()).mode & 0o777).toBe(0o700);
  });

  test("on without omp or Tern says what is missing and writes nothing", () => {
    expect(() => dashboardOn(home, join(bin, "bun"), (n) => (n === "tern" ? join(bin, "tern") : undefined))).toThrow(/omp/);
    expect(() => dashboardOn(home, join(bin, "bun"), (n) => (n === "omp" ? join(bin, "omp") : undefined))).toThrow(/tern/i);
    expect(dashboardEnabled(home)).toBe(false);
  });

  test("on again refreshes the paths (a moved bun)", () => {
    dashboardOn(home, join(bin, "bun"), which);
    dashboardOn(home, "/elsewhere/bun", which);
    expect(config().bun).toBe("/elsewhere/bun");
  });

  test("off removes the config, keeps the logs and cache, and is safe to repeat", () => {
    dashboardOn(home, join(bin, "bun"), which);
    writeFileSync(join(state(), "heads.json"), "{}");
    dashboardOff(home);
    dashboardOff(home);
    expect(dashboardEnabled(home)).toBe(false);
    expect(readdirSync(state())).toEqual(["heads.json"]);
  });

  test("the displayed link command quotes the plugin path", () => {
    expect(ternLinkArgs("/tmp/my core")).toEqual(["plugin", "link", "/tmp/my core/adapters/terminal/tern/dashboard"]);
    expect(ternLinkCommand("/tmp/my core")).toBe("tern plugin link '/tmp/my core/adapters/terminal/tern/dashboard'");
  });
});

describe("dashboard checks (verify and show)", () => {
  test("off is one ok line", () => {
    expect(dashboardChecks(home, CORE, home, listing([]))).toEqual([{ check: "agents board off", ok: true }]);
  });

  test("on: config paths exist, Tern plugin loaded, state dir writable", () => {
    dashboardOn(home, join(bin, "bun"), which);
    const checks = dashboardChecks(home, CORE, home, listing([{ id: DASHBOARD_ID, loaded: true }]));
    expect(checks.every((c) => c.ok)).toBe(true);
    expect(checks.map((c) => c.check)).toEqual(expect.arrayContaining([`tern plugin ${DASHBOARD_ID} loaded`, "agents board bun, omp and tern found", "agents board runtime dir writable"]));
  });

  test("on: a plugin Tern does not list fails with the link command", () => {
    dashboardOn(home, join(bin, "bun"), which);
    const bad = dashboardChecks(home, CORE, home, listing([])).find((c) => c.check.startsWith("tern plugin"));
    expect(bad).toMatchObject({ ok: false, detail: `run: ${ternLinkCommand(CORE)}` });
    expect(dashboardChecks(home, CORE, home, () => ({ status: 0, stdout: "garbage" })).find((c) => c.check.startsWith("tern plugin"))?.ok).toBe(false);
  });

  test("on: a plugin Tern lists in problems is not loaded", () => {
    dashboardOn(home, join(bin, "bun"), which);
    const r = listing({ plugins: [{ id: DASHBOARD_ID }], problems: [{ plugin: DASHBOARD_ID, error: "boom" }] });
    expect(dashboardChecks(home, CORE, home, r).find((c) => c.check.startsWith("tern plugin"))?.ok).toBe(false);
  });

  test("on: a recorded path that no longer exists fails and names the fix", () => {
    dashboardOn(home, join(bin, "bun"), which);
    rmSync(join(bin, "omp"));
    const c = dashboardChecks(home, CORE, home, listing([{ id: DASHBOARD_ID }])).find((x) => x.check.includes("found"));
    expect(c).toMatchObject({ ok: false, detail: expect.stringContaining("./setup dashboard on") });
  });

  test("on: a config file that is not JSON fails the same check", () => {
    dashboardOn(home, join(bin, "bun"), which);
    writeFileSync(join(state(), "config.json"), "{nope");
    expect(dashboardChecks(home, CORE, home, listing([{ id: DASHBOARD_ID }])).find((x) => x.check.includes("found"))?.ok).toBe(false);
  });
});

describe("the module", () => {
  test("the wizard step sits right after delegation, before vault", () => {
    expect(STEPS.indexOf("dashboard")).toBe(STEPS.indexOf("delegation") + 1);
    expect(STEPS.indexOf("vault")).toBe(STEPS.indexOf("dashboard") + 1);
  });

  test("plugin.toml: id agents-board, which differs from the spike's", () => {
    const toml = readFileSync(join(PLUGIN, "plugin.toml"), "utf8");
    expect(toml).toContain(`id = "${DASHBOARD_ID}"`);
    expect(DASHBOARD_ID).not.toBe("aw-board-spike2");
    expect(toml).toContain('window = "window.luau"');
  });

  test("nothing machine-specific in the plugin folder", () => {
    const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
    for (const f of walk(PLUGIN)) {
      const text = readFileSync(f, "utf8");
      expect({ f, hit: text.match(/\/Users\/|\/home\/[a-z]|\.local\/share|\/tmp\/aw/)?.[0] }).toEqual({ f, hit: undefined });
    }
  });

  test("the plugin never writes inside its own folder: logs go to the runtime dir", () => {
    const text = readFileSync(join(PLUGIN, "window.luau"), "utf8");
    expect(text).toContain(".agent-workspace/dashboard");
    expect(text).not.toMatch(/fs\.write\([^)]*plugin\.dir/);
  });
});
