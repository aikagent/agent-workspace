import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { overrideError } from "../src/datasources";
import { STEPS } from "../src/progress";

const BEFORE = ["tools", "signin", "org", "import", "projects", "roles", "context", "mcp", "routing", "delegation", "dashboard", "vault", "docker", "verify", "finish"];
const WIZARD = join(import.meta.dir, "..");

describe("datasources step", () => {
  test("sits between vault and the local containers step and leaves every other step in place", () => {
    expect(STEPS.indexOf("datasources")).toBe(STEPS.indexOf("vault") + 1);
    expect(STEPS.indexOf("docker")).toBe(STEPS.indexOf("datasources") + 1);
    expect(STEPS.filter((s) => s !== "datasources")).toEqual(BEFORE);
    BEFORE.slice(0, BEFORE.indexOf("docker")).forEach((s, i) => expect(STEPS.indexOf(s as never)).toBe(i));
  });

  test("both verify lists include the data-source checks", () => {
    const cli = readFileSync(join(WIZARD, "cli.ts"), "utf8");
    const tui = readFileSync(join(WIZARD, "src", "tui.ts"), "utf8");
    expect(cli.match(/case "verify": \{[\s\S]*?const checks = \[([^\n]*)\]/)?.[1]).toContain("datasourcesChecks(");
    expect(tui.match(/async function verifyScreen[\s\S]*?const checks = \[([^\n]*)\]/)?.[1]).toContain("datasourcesChecks(");
  });

  test("the step does not need omp", () => {
    const tui = readFileSync(join(WIZARD, "src", "tui.ts"), "utf8");
    expect(tui.match(/const OMP_ONLY: Step\[\] = \[([^\]]*)\]/)?.[1]).not.toContain("datasources");
  });

  test("cli treats datasources as a two-word command", () => {
    const cli = readFileSync(join(WIZARD, "cli.ts"), "utf8");
    expect(cli.match(/\[("org"[^\]]*)\]\.includes\(cmd/)?.[1]).toContain('"datasources"');
  });

  test("./setup datasources show on a workspace without data sources", () => {
    const root = mkdtempSync(join(tmpdir(), "aw-ds-"));
    try {
      writeFileSync(join(root, "workspace.yml"), "orgs: []\nprojects: []\n");
      const r = Bun.spawnSync(["bun", join(WIZARD, "cli.ts"), "datasources", "show"], { env: { ...process.env, AGENT_WORKSPACE_ROOT: root, HOME: root } });
      expect(r.stdout.toString()).toContain("no data sources declared");
      expect(r.exitCode).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an invalid org prints its error, the valid org still shows, exit code 1", () => {
    const root = mkdtempSync(join(tmpdir(), "aw-ds-"));
    try {
      writeFileSync(join(root, "workspace.yml"), "orgs:\n  - { id: bad, url: u }\n  - { id: good, url: u }\nprojects: []\n");
      for (const org of ["bad", "good"]) mkdirSync(join(root, "orgs", org), { recursive: true });
      writeFileSync(join(root, "orgs", "bad", "datasources.yml"), "sites: nope\n");
      writeFileSync(join(root, "orgs", "good", "datasources.yml"), "sites:\n  - id: main\n    probe: { host: db.example.internal, port: 1433 }\ndatasources: {}\n");
      const r = Bun.spawnSync(["bun", join(WIZARD, "cli.ts"), "datasources", "show"], { env: { ...process.env, AGENT_WORKSPACE_ROOT: root, HOME: root } });
      const out = r.stdout.toString();
      expect(out).toContain("bad: ");
      expect(out).toContain("# good\nsite main  probe db.example.internal:1433");
      expect(r.exitCode).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("overrideError", () => {
  test("empty values are refused", () => {
    for (const f of ["probe.port", "probe.host", "hosts.dr", "password", "database"]) {
      expect(overrideError(f, "")).toBe("Required");
      expect(overrideError(f, "  ")).toBe("Required");
    }
  });
  test("probe.port needs an integer 1-65535", () => {
    for (const v of ["abc", "0", "70000", "14.5"]) expect(overrideError("probe.port", v)).toBeDefined();
    expect(overrideError("probe.port", "1433")).toBeUndefined();
  });
  test("probe.host needs a host name", () => {
    expect(overrideError("probe.host", "db host")).toBeDefined();
    expect(overrideError("probe.host", "db.example.internal")).toBeUndefined();
  });
  test("hosts.<site> needs host:port", () => {
    expect(overrideError("hosts.dr", "db.example.internal")).toBeDefined();
    expect(overrideError("hosts.dr", "db.example.internal:0")).toBeDefined();
    expect(overrideError("hosts.dr", "db.example.internal:70000")).toBeDefined();
    expect(overrideError("hosts.dr", "db.example.internal:1433")).toBeUndefined();
  });
  test("password must be a pass path, never a value", () => {
    expect(overrideError("password", "hunter2")).toBeDefined();
    expect(overrideError("password", "work/acme/x")).toBeUndefined();
  });
  test("other fields refuse quotes, dollars and control characters", () => {
    expect(overrideError("database", "LE$DGER")).toBeDefined();
    expect(overrideError("account", "it's")).toBeDefined();
    expect(overrideError("engine", "a\nb")).toBeDefined();
    expect(overrideError("database", "LEDGER")).toBeUndefined();
  });
});
