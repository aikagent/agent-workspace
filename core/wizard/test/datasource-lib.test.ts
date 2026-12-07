import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const LIB = join(import.meta.dir, "..", "..", "lib", "datasource.sh");
let tmp: string, dsDir: string, bin: string, cache: string;

const ENV = `DS_ORG='acme'
DS_SITES='dr main'
DS_PROBE_dr='db-dr.example.internal:1433'
DS_PROBE_main='db-main.example.internal:1433'
DS_NAMES='ledger core-banking warehouse'
DS_ledger_ENGINE='mssql'
DS_ledger_DB='LEDGER'
DS_ledger_USER='svc_ledger_read'
DS_ledger_PASS='work/acme/ledger/db/prd/svc-ledger-read'
DS_ledger_HOST_main='db-main.example.internal:1433'
DS_ledger_HOST_dr='db-dr.example.internal:1433'
DS_core_banking_ENGINE='mssql'
DS_core_banking_DB='CORE'
DS_core_banking_USER='svc_core'
DS_core_banking_PASS='work/acme/core/db/prd/svc-core'
DS_core_banking_HOST_main='core-main.example.internal:1433'
DS_core_banking_HOST_dr='core-dr.example.internal:1433'
DS_warehouse_ENGINE='mssql'
DS_warehouse_DB='WAREHOUSE'
DS_warehouse_USER='analyst'
DS_warehouse_PASS='work/acme/warehouse/db/prd/analyst'
DS_warehouse_HOST_main='dwh.example.internal:1433'
`;

/** Runs `source lib; <script>` with a fake nc answering for `up` hosts and a fake pass. */
function run(script: string, opts: { up?: string[]; env?: Record<string, string> } = {}) {
  const r = spawnSync("bash", ["-c", `source "${LIB}"; ${script}`], {
    encoding: "utf8",
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: tmp, TMPDIR: tmp, AGENT_WORKSPACE_DS: dsDir, FAKE_UP: (opts.up ?? []).join(" "), NC_LOG: join(tmp, "nc.log"), NC_ARGS: join(tmp, "nc.args"), ...opts.env },
  });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
}
const ncCalls = () => (existsSync(join(tmp, "nc.log")) ? Bun.file(join(tmp, "nc.log")).text() : Promise.resolve(""));

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "aw-ds-")));
  dsDir = join(tmp, "ds");
  bin = join(tmp, "bin");
  mkdirSync(dsDir);
  mkdirSync(bin);
  writeFileSync(join(dsDir, "acme.env"), ENV);
  // nc -z -G N host port: answers when host is in FAKE_UP; logs every call.
  writeFileSync(join(bin, "nc"), '#!/bin/bash\nhost="${@: -2:1}"\necho "$host" >> "$NC_LOG"\necho "$*" >> "$NC_ARGS"\nfor h in $FAKE_UP; do [ "$h" = "$host" ] && exit 0; done\nexit 1\n');
  writeFileSync(join(bin, "pass"), '#!/bin/bash\n[ "$1" = show ] && echo "secret-for-$2" && echo "second line"\n');
  chmodSync(join(bin, "nc"), 0o755);
  chmodSync(join(bin, "pass"), 0o755);
  cache = join(tmp, `agent-workspace-ds-acme-${process.getuid!()}`);
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe("ds_resolve", () => {
  test("the first site in declared order that answers wins when both answer", () => {
    const r = run('ds_resolve ledger && echo "$DS_SITE|$DS_HOST|$DS_PORT|$DS_DB|$DS_USER|$DS_ENGINE"', { up: ["db-dr.example.internal", "db-main.example.internal"] });
    expect(r.code).toBe(0);
    expect(r.out).toBe("dr|db-dr.example.internal|1433|LEDGER|svc_ledger_read|mssql");
    expect(r.err).toContain("[datasource] dr → ledger db-dr.example.internal:1433");
  });

  test("the next site is used when the first does not answer", () => {
    const r = run('ds_resolve ledger && echo "$DS_SITE|$DS_HOST"', { up: ["db-main.example.internal"] });
    expect(r.out).toBe("main|db-main.example.internal");
  });

  test("a name with a dash resolves", () => {
    const r = run('ds_resolve core-banking && echo "$DS_HOST|$DS_DB"', { up: ["db-dr.example.internal"] });
    expect(r.out).toBe("core-dr.example.internal|CORE");
  });

  test("no site answering exits 3 and names the probes", () => {
    const r = run("ds_resolve ledger", { up: [] });
    expect(r.code).toBe(3);
    expect(r.err).toContain("no site answers");
    expect(r.err).toContain("db-dr.example.internal:1433");
    expect(r.out).toBe("");
  });

  test("a site without a host for the source exits 3 with no fallback", () => {
    const r = run('ds_resolve warehouse; echo "rc=$? host=${DS_HOST:-}"', { up: ["db-dr.example.internal", "db-main.example.internal"] });
    expect(r.out).toBe("rc=3 host=");
    expect(r.err).toContain("warehouse has no host on site dr");
  });

  test("DB_SITE forces a site without probing", async () => {
    const r = run('ds_resolve ledger && echo "$DS_SITE"', { up: [], env: { DB_SITE: "main" } });
    expect(r.out).toBe("main");
    expect(await ncCalls()).toBe("");
  });

  test("an unknown DB_SITE or data source exits 2", () => {
    expect(run("ds_resolve ledger", { env: { DB_SITE: "drr" } }).code).toBe(2);
    expect(run("ds_resolve nope", { up: ["db-dr.example.internal"] }).code).toBe(2);
  });

  test("a missing env file exits 1", () => {
    rmSync(join(dsDir, "acme.env"));
    expect(run("ds_resolve ledger").code).toBe(1);
  });

  test("two orgs without DS_ORG_DEFAULT exit 2; the named org works", () => {
    writeFileSync(join(dsDir, "other.env"), ENV.replace("DS_ORG='acme'", "DS_ORG='other'"));
    const r = run("ds_resolve ledger", { up: ["db-dr.example.internal"] });
    expect(r.code).toBe(2);
    expect(r.err).toContain("DS_ORG_DEFAULT");
    expect(run('ds_resolve ledger acme && echo "$DS_SITE"', { up: ["db-dr.example.internal"] }).out).toBe("dr");
  });
});

describe("probe", () => {
  test.each([["Darwin", "-G"], ["Linux", "-w"]])("on %s the probe passes the timeout as %s", (os, flag) => {
    writeFileSync(join(bin, "uname"), `#!/bin/bash\necho ${os}\n`);
    chmodSync(join(bin, "uname"), 0o755);
    run("ds_resolve ledger", { up: ["db-dr.example.internal"] });
    expect(readFileSync(join(tmp, "nc.args"), "utf8").split("\n")[0]).toBe(`-z ${flag} 3 db-dr.example.internal 1433`);
  });

  test("no nc installed exits 3 with an install hint, but DB_SITE still works", () => {
    const only = join(tmp, "only");
    mkdirSync(only);
    for (const t of ["bash", "date", "stat", "id", "cat", "basename", "head", "rm", "uname"]) {
      const found = spawnSync("sh", ["-c", `command -v ${t}`], { encoding: "utf8" }).stdout.trim();
      symlinkSync(found, join(only, t));
    }
    const r = run("ds_resolve ledger", { env: { PATH: only } });
    expect(r.code).toBe(3);
    expect(r.err).toContain("nc not found; install netcat or set DB_SITE");
    expect(run('ds_resolve ledger && echo "$DS_SITE"', { env: { PATH: only, DB_SITE: "main" } }).out).toBe("main");
  });
});

describe("cache", () => {
  test("the detected site is reused within the cache lifetime", async () => {
    run("ds_resolve ledger", { up: ["db-dr.example.internal"] });
    expect(existsSync(cache)).toBe(true);
    rmSync(join(tmp, "nc.log"));
    const r = run('ds_resolve ledger && echo "$DS_SITE"', { up: [] });
    expect(r.out).toBe("dr");
    expect(await ncCalls()).toBe("");
  });

  test("DB_SITE neither reads nor writes the cache; ds_forget clears it", () => {
    writeFileSync(cache, "dr");
    expect(run('ds_resolve ledger && echo "$DS_SITE"', { env: { DB_SITE: "main" } }).out).toBe("main");
    expect(readFileSync(cache, "utf8")).toBe("dr");
    run("ds_forget");
    expect(existsSync(cache)).toBe(false);
  });

  test("an expired cache is probed again and the fresh result wins", async () => {
    writeFileSync(cache, "dr");
    const r = run('ds_resolve ledger && echo "$DS_SITE"', { up: ["db-main.example.internal"], env: { DS_CACHE_SECONDS: "0" } });
    expect(r.out).toBe("main");
    expect(await ncCalls()).not.toBe("");
  });
});

describe("ds_password and ds_sites", () => {
  test("ds_password prints the first line of the pass entry on stdout only", () => {
    const r = run("ds_password ledger");
    expect(r.out).toBe("secret-for-work/acme/ledger/db/prd/svc-ledger-read");
    expect(r.err).toBe("");
  });

  test("a failing or empty pass exits 4 with nothing on stdout and the path on stderr", () => {
    writeFileSync(join(bin, "pass"), "#!/bin/bash\nexit 1\n");
    const r = run("ds_password ledger");
    expect(r.code).toBe(4);
    expect(r.out).toBe("");
    expect(r.err).toContain("pass show work/acme/ledger/db/prd/svc-ledger-read failed");
    writeFileSync(join(bin, "pass"), "#!/bin/bash\nexit 0\n");
    expect(run("ds_password ledger").code).toBe(4);
  });

  test("a second load never keeps the first org's values", () => {
    writeFileSync(join(dsDir, "other.env"), ENV.replace("'acme'", "'other'").replace(/DS_ledger_HOST_dr=.*\n/, ""));
    const r = run('ds_resolve ledger acme 2>/dev/null; ds_resolve ledger other; echo "rc=$? host=[$DS_HOST]"', { up: ["db-dr.example.internal"] });
    expect(r.out).toBe("rc=3 host=[]");
  });
  test("a failed ds_resolve leaves no endpoint exported", () => {
    const r = run('ds_resolve ledger 2>/dev/null; ds_resolve warehouse 2>/dev/null; DB_SITE=dr ds_resolve warehouse 2>/dev/null; echo "[$DS_HOST]"', { up: ["db-main.example.internal"] });
    expect(r.out).toBe("[]");
  });
  test("DS_ORG_DEFAULT picks the org when several are generated, on every load", () => {
    writeFileSync(join(dsDir, "other.env"), ENV.replace("'acme'", "'other'").replace("db-main.example.internal:1433'\nDS_ledger_HOST_dr", "other-main.example.internal:1433'\nDS_ledger_HOST_dr"));
    const r = run('ds_resolve ledger 2>/dev/null && ds_resolve ledger 2>/dev/null && echo "$DS_HOST"', { up: ["db-main.example.internal"], env: { DS_ORG_DEFAULT: "acme" } });
    expect(r.code).toBe(0);
    expect(r.out).toBe("db-main.example.internal");
  });
  test("loading a second org clears the first without grep on PATH", () => {
    writeFileSync(join(dsDir, "other.env"), "DS_ORG='other'\nDS_SITES='dr main'\nDS_PROBE_dr='x.example.internal:1'\nDS_PROBE_main='y.example.internal:1'\nDS_NAMES='ledger'\nDS_ledger_HOST_dr='x.example.internal:1'\n");
    const only = join(tmp, "nogrep");
    mkdirSync(only);
    for (const t of ["bash", "date", "stat", "id", "cat", "basename", "head", "rm", "uname"]) {
      symlinkSync(spawnSync("sh", ["-c", `command -v ${t}`], { encoding: "utf8" }).stdout.trim(), join(only, t));
    }
    const r = run('ds_resolve ledger acme 2>/dev/null; ds_resolve ledger other; echo "rc=$? host=[$DS_HOST]"', { env: { PATH: only, DB_SITE: "main" } });
    expect(r.out).toBe("rc=3 host=[]");
    expect(r.err).not.toContain("command not found");
  });
  test("ds_resolve leaves the caller's own variable v alone", () => {
    const r = run('ds_resolve ledger acme 2>/dev/null; v=keep; ds_resolve ledger acme 2>/dev/null; echo "$v"', { up: ["db-main.example.internal"] });
    expect(r.out).toBe("keep");
  });
  test("a cache that cannot be written still resolves, with only the resolve line on stderr", () => {
    mkdirSync(join(tmp, "ro"));
    chmodSync(join(tmp, "ro"), 0o555);
    const r = run('ds_resolve ledger', { up: ["db-main.example.internal"], env: { TMPDIR: join(tmp, "ro") } });
    expect(r.code).toBe(0);
    expect(r.err).toBe("[datasource] main → ledger db-main.example.internal:1433");
  });
  test("a pass entry whose first line is empty exits 4", () => {
    writeFileSync(join(bin, "pass"), '#!/bin/bash\nprintf "\\nsecond\\n"\n');
    const r = run("ds_password ledger");
    expect(r.code).toBe(4);
    expect(r.out).toBe("");
  });
  test("ds_resolve never calls pass", () => {
    writeFileSync(join(bin, "pass"), `#!/bin/bash\ntouch "${join(tmp, "pass-called")}"\n`);
    run("ds_resolve ledger", { up: ["db-dr.example.internal"] });
    expect(existsSync(join(tmp, "pass-called"))).toBe(false);
  });

  test("ds_sites lists every site with its probe result", () => {
    const r = run("ds_sites", { up: ["db-main.example.internal"] });
    expect(r.out.split("\n")).toEqual(["dr db-dr.example.internal:1433 down", "main db-main.example.internal:1433 up"]);
  });
});
