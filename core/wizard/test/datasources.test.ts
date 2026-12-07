import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { datasourcesChecks, envFile, loadDataSources, missingPassPaths, parseDataSources, probeArgs, renderEnv, setOverride, showLines, statusLines, writeGenerated } from "../src/datasources";
import { saveWorkspace } from "../src/workspace";

const CORE = join(import.meta.dir, "..", "..");
const GOOD = `sites:
  - id: dr
    probe: { host: db-dr.example.internal, port: 1433 }
  - id: main
    probe: { host: db-main.example.internal, port: 1433 }
datasources:
  ledger:
    engine: mssql
    database: LEDGER
    account: svc_ledger_read
    password: work/acme/ledger/db/prd/svc-ledger-read
    hosts: { main: "db-main.example.internal:1433", dr: "db-dr.example.internal:1433" }
  core-banking:
    engine: mssql
    database: CORE
    hosts: { main: "core-main.example.internal:1433" }
`;
let tmp: string, root: string, home: string;

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "aw-dsc-")));
  root = join(tmp, "ws");
  home = join(tmp, "home");
  mkdirSync(join(root, "orgs", "acme"), { recursive: true });
  mkdirSync(home);
  saveWorkspace(root, { orgs: [{ id: "acme", url: "u" }], projects: [] });
  writeFileSync(join(root, "orgs", "acme", "datasources.yml"), GOOD);
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const parse = (yml: string) => parseDataSources(Bun.YAML.parse(yml), "datasources.yml");

describe("validation", () => {
  test("a good file parses", () => {
    const ds = parse(GOOD);
    expect(ds.sites.map((s) => s.id)).toEqual(["dr", "main"]);
    expect(ds.datasources["core-banking"].hosts).toEqual({ main: "core-main.example.internal:1433" });
  });
  test("an unknown key is refused with its path", () => {
    expect(() => parse(GOOD.replace("engine: mssql", "engin: mssql"))).toThrow("datasources.ledger.engin");
  });
  test("a host for an undeclared site is refused", () => {
    expect(() => parse(GOOD.replace('dr: "db-dr', 'eu: "db-dr'))).toThrow("datasources.ledger.hosts.eu");
  });
  test("a password that is not a pass path is refused", () => {
    expect(() => parse(GOOD.replace("work/acme/ledger/db/prd/svc-ledger-read", "hunter2"))).toThrow("datasources.ledger.password");
  });
  test("unsafe characters are refused", () => {
    expect(() => parse(GOOD.replace("database: LEDGER", "database: LED'GER"))).toThrow("datasources.ledger.database");
    expect(() => parse(GOOD.replace("database: LEDGER", "database: $HOME"))).toThrow("datasources.ledger.database");
  });
  test("bad ids, duplicate sites and malformed hosts are refused", () => {
    expect(() => parse(GOOD.replace("  ledger:", "  Ledger:"))).toThrow("datasources.Ledger");
    expect(() => parse(GOOD.replace("id: main", "id: dr"))).toThrow("sites[1].id");
    expect(() => parse(GOOD.replace('main: "db-main.example.internal:1433"', 'main: "db-main.example.internal"'))).toThrow("datasources.ledger.hosts.main");
  });
});

describe("loading and overrides", () => {
  test("an org without a file has no data sources", () => {
    rmSync(join(root, "orgs", "acme", "datasources.yml"));
    expect(loadDataSources(root, home, "acme")).toBeUndefined();
  });
  test("an override replaces one field and keeps the rest", () => {
    setOverride(home, "acme", "datasource", "ledger", "hosts.dr", "db-dr2.example.internal:1433");
    const ds = loadDataSources(root, home, "acme")!;
    expect(ds.datasources.ledger.hosts).toEqual({ main: "db-main.example.internal:1433", dr: "db-dr2.example.internal:1433" });
    expect(ds.datasources.ledger.account).toBe("svc_ledger_read");
  });
  test("a site probe override replaces only that field", () => {
    setOverride(home, "acme", "site", "main", "probe.host", "gw.example.internal");
    expect(loadDataSources(root, home, "acme")!.sites[1].probe).toEqual({ host: "gw.example.internal", port: 1433 });
  });
  test("a data source only in the local overrides is added", () => {
    setOverride(home, "acme", "datasource", "audit", "engine", "postgres");
    setOverride(home, "acme", "datasource", "audit", "database", "AUDIT");
    setOverride(home, "acme", "datasource", "audit", "hosts.main", "audit-main.example.internal:5432");
    const d = loadDataSources(root, home, "acme")!.datasources.audit;
    expect(d.hosts).toEqual({ main: "audit-main.example.internal:5432" });
    expect(d.database).toBe("AUDIT");
  });
  test("an override naming an unknown site in hosts is refused at load time", () => {
    setOverride(home, "acme", "datasource", "ledger", "hosts.eu", "x.example.internal:1433");
    expect(() => loadDataSources(root, home, "acme")).toThrow("datasources.ledger.hosts.eu");
  });
});

describe("generation", () => {
  test("the env file holds every value, dashes become underscores, no secret", () => {
    const env = renderEnv("acme", parse(GOOD));
    expect(env).toContain("DS_SITES='dr main'");
    expect(env).toContain("DS_PROBE_dr='db-dr.example.internal:1433'");
    expect(env).toContain("DS_NAMES='ledger core-banking'");
    expect(env).toContain("DS_ledger_PASS='work/acme/ledger/db/prd/svc-ledger-read'");
    expect(env).toContain("DS_core_banking_HOST_main='core-main.example.internal:1433'");
    expect(env).not.toContain("DS_core_banking_HOST_dr");
  });
  test("writeGenerated writes the env file and a copy of the library", () => {
    const path = writeGenerated(CORE, home, "acme", parse(GOOD));
    expect(path).toBe(envFile(home, "acme"));
    expect(readFileSync(join(home, ".agent-workspace", "datasources", "datasource.sh"), "utf8")).toBe(readFileSync(join(CORE, "lib", "datasource.sh"), "utf8"));
  });
  test("show lines name every source once without passwords", () => {
    const lines = showLines(parse(GOOD));
    expect(lines.some((l) => l.includes("ledger") && l.includes("dr db-dr.example.internal:1433"))).toBe(true);
    expect(lines.join("\n")).not.toContain("work/acme");
  });
  test("status lines say which site each source would use", () => {
    const lines = statusLines(parse(GOOD), (host) => host === "db-main.example.internal");
    expect(lines).toContain("site dr db-dr.example.internal:1433 down");
    expect(lines).toContain("ledger → main db-main.example.internal:1433");
  });
  test("missing pass paths are listed by name", () => {
    mkdirSync(join(home, ".password-store"), { recursive: true });
    writeFileSync(join(home, ".password-store", ".gpg-id"), "k\n");
    expect(missingPassPaths(parse(GOOD), home, {})).toEqual(["work/acme/ledger/db/prd/svc-ledger-read"]);
  });
});

describe("verify checks", () => {
  const never = () => false;
  test("an org without a file adds no check", () => {
    rmSync(join(root, "orgs", "acme", "datasources.yml"));
    expect(datasourcesChecks(root, CORE, home, {}, never)).toEqual([]);
  });
  test("generated and current: every check passes; probes are informational", () => {
    writeGenerated(CORE, home, "acme", loadDataSources(root, home, "acme")!);
    const checks = datasourcesChecks(root, CORE, home, {}, never);
    expect(checks.filter((c) => !c.ok && !c.check.startsWith("pass has")).map((c) => c.check)).toEqual([]);
    expect(checks.some((c) => c.check.includes("site dr") && c.ok)).toBe(true);
  });
  test("an org file edited after generation shows the env file as stale", () => {
    writeGenerated(CORE, home, "acme", loadDataSources(root, home, "acme")!);
    const f = join(root, "orgs", "acme", "datasources.yml");
    writeFileSync(f, readFileSync(f, "utf8").replace("db-main.example", "db-main2.example"));
    const stale = datasourcesChecks(root, CORE, home, {}, never).find((c) => c.check.includes("up to date"));
    expect(stale?.ok).toBe(false);
    expect(stale?.detail).toContain("./setup datasources regen");
  });
  test("an override for one org leaves the other org's env up to date", () => {
    mkdirSync(join(root, "orgs", "beta"), { recursive: true });
    saveWorkspace(root, { orgs: [{ id: "acme", url: "u" }, { id: "beta", url: "u" }], projects: [] });
    writeFileSync(join(root, "orgs", "beta", "datasources.yml"), GOOD);
    for (const o of ["acme", "beta"]) writeGenerated(CORE, home, o, loadDataSources(root, home, o)!);
    setOverride(home, "beta", "datasource", "ledger", "hosts.dr", "db-dr9.example.internal:1433");
    const up = (o: string) => datasourcesChecks(root, CORE, home, {}, never).find((c) => c.check === `datasources env for ${o} up to date`)?.ok;
    expect(up("acme")).toBe(true);
    expect(up("beta")).toBe(false);
  });
  test("verify says which site would be used, from the same probe", () => {
    let calls = 0;
    const checks = datasourcesChecks(root, CORE, home, {}, (h) => (calls++, h === "db-main.example.internal"));
    expect(checks.find((c) => c.check === "acme would resolve to: main")?.ok).toBe(true);
    expect(calls).toBe(2);
    expect(datasourcesChecks(root, CORE, home, {}, never).some((c) => c.check === "acme would resolve to: no site answers")).toBe(true);
  });
  test("verify honours DB_SITE without using probe results", () => {
    const line = (env: Record<string, string>, org = "acme") => datasourcesChecks(root, CORE, home, env, (h) => h === "db-main.example.internal").find((c) => c.check.startsWith(`${org} `) && /would resolve|DB_SITE/.test(c.check));
    expect(line({ DB_SITE: "dr" })?.check).toBe("acme would resolve to: dr (DB_SITE)");
    const bad = line({ DB_SITE: "nope" });
    expect(bad?.check).toBe("acme DB_SITE=nope is not a site of acme");
    expect(bad?.ok).toBe(true);
    expect(line({})?.check).toBe("acme would resolve to: main");
  });
  test("an invalid org file is one failing check with the reason", () => {
    writeFileSync(join(root, "orgs", "acme", "datasources.yml"), GOOD.replace("engine: mssql", "engin: mssql"));
    const checks = datasourcesChecks(root, CORE, home, {}, never);
    expect(checks).toHaveLength(1);
    expect(checks[0].ok).toBe(false);
    expect(checks[0].detail).toContain("engin");
  });
});

describe("review fixes", () => {
  const never = () => false;
  const writeLocal = (yml: string) => {
    mkdirSync(join(home, ".agent-workspace"), { recursive: true });
    writeFileSync(join(home, ".agent-workspace", "datasources.local.yml"), yml);
  };
  test("the probe uses -G on macOS and -w elsewhere", () => {
    expect(probeArgs("darwin", "h.example.internal", 1433)).toEqual(["-z", "-G", "2", "h.example.internal", "1433"]);
    expect(probeArgs("linux", "h.example.internal", 1433)).toEqual(["-z", "-w", "2", "h.example.internal", "1433"]);
  });
  test("control characters are refused with their path", () => {
    expect(() => parse(GOOD.replace("database: LEDGER", 'database: "LED\\tGER"'))).toThrow("datasources.ledger.database");
    expect(() => parse(GOOD.replace("database: LEDGER", 'database: "LED\\u0000GER"'))).toThrow("datasources.ledger.database");
  });
  test("a YAML syntax error names the file", () => {
    writeLocal("acme: [unclosed\n");
    expect(() => loadDataSources(root, home, "acme")).toThrow("datasources.local.yml");
  });
  test("a misspelt key in the overrides is refused", () => {
    writeLocal("acme:\n  datasource:\n    ledger: { account: x }\n");
    expect(() => loadDataSources(root, home, "acme")).toThrow("acme.datasource");
  });
  test("overrides with sites that are not a list are refused", () => {
    writeLocal("acme:\n  sites: nope\n");
    expect(() => loadDataSources(root, home, "acme")).toThrow("acme.sites: must be a list");
  });
  test("host ports outside 1..65535 are refused", () => {
    expect(() => parse(GOOD.replace('main: "db-main.example.internal:1433"', 'main: "db-main.example.internal:99999"'))).toThrow("datasources.ledger.hosts.main");
    expect(() => parse(GOOD.replace("core-main.example.internal:1433", "core-main.example.internal:0"))).toThrow("datasources.core-banking.hosts.main");
  });
  test("the library check appears once however many orgs have a file", () => {
    mkdirSync(join(root, "orgs", "beta"), { recursive: true });
    saveWorkspace(root, { orgs: [{ id: "acme", url: "u" }, { id: "beta", url: "u" }], projects: [] });
    writeFileSync(join(root, "orgs", "beta", "datasources.yml"), GOOD);
    const checks = datasourcesChecks(root, CORE, home, {}, never);
    expect(checks.filter((c) => c.check === "datasources library current")).toHaveLength(1);
    expect(checks.filter((c) => c.check === "datasources for beta valid")).toHaveLength(1);
  });
  test("a data source named site adds no probe row", () => {
    writeFileSync(join(root, "orgs", "acme", "datasources.yml"), `${GOOD}  site:\n    hosts: { main: "s.example.internal:1433" }\n`);
    const rows = datasourcesChecks(root, CORE, home, {}, never).filter((c) => c.check.startsWith("acme site "));
    expect(rows.map((c) => c.check)).toEqual(["acme site dr db-dr.example.internal:1433 down", "acme site main db-main.example.internal:1433 down"]);
  });
});
