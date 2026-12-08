import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { passStore } from "./pass";
import { loadWorkspace, type Check } from "./workspace";

export interface Site {
  id: string;
  probe: { host: string; port: number };
}
export interface DataSource {
  engine?: string;
  database?: string;
  account?: string;
  password?: string;
  hosts: Record<string, string>;
}
export interface DataSources {
  sites: Site[];
  datasources: Record<string, DataSource>;
}
export type Probe = (host: string, port: number) => boolean;

const ID = /^[a-z][a-z0-9-]*$/;
const PASS_PATH = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)+$/;
const HOST = /^[A-Za-z0-9._-]+$/;
const HOST_PORT = /^[A-Za-z0-9._-]+:\d{1,5}$/;
// eslint-disable-next-line no-control-regex
const UNSAFE = /['$\x00-\x1f\x7f]/;
const SITE_KEYS = ["id", "probe"];
const PROBE_KEYS = ["host", "port"];
const SOURCE_KEYS = ["engine", "database", "account", "password", "hosts"];

const portOk = (v: string): boolean => /^\d{1,5}$/.test(v) && Number(v) >= 1 && Number(v) <= 65535;
const hostPortOk = (v: string): boolean => HOST_PORT.test(v) && portOk(v.slice(v.lastIndexOf(":") + 1));

/** Why a value cannot be saved as an override of this field (dot path, e.g. hosts.dr), or undefined when it can. */
export function overrideError(field: string, value: string): string | undefined {
  if (!value.trim()) return "Required";
  if (field === "probe.port") return portOk(value) ? undefined : "A port from 1 to 65535";
  if (field === "probe.host") return HOST.test(value) ? undefined : "A host name or address";
  if (field.startsWith("hosts.")) return hostPortOk(value) ? undefined : "host:port with a port from 1 to 65535";
  if (field === "password") return PASS_PATH.test(value) ? undefined : "A pass path like work/acme/db/svc, never the password itself";
  return UNSAFE.test(value) ? "No quotes, $ or control characters" : undefined;
}

export const orgFile = (root: string, org: string): string => join(root, "orgs", org, "datasources.yml");
export const localFile = (home: string): string => join(home, ".agent-workspace", "datasources.local.yml");
export const dsDir = (home: string): string => join(home, ".agent-workspace", "datasources");
export const envFile = (home: string, org: string): string => join(dsDir(home), `${org}.env`);
const libFile = (core: string): string => join(core, "lib", "datasource.sh");
const key = (id: string): string => id.replaceAll("-", "_");

function fail(where: string, path: string, reason: string): never {
  throw new Error(`${where}: ${path}: ${reason}`);
}
function obj(v: unknown, where: string, path: string): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) fail(where, path, "must be a mapping");
  return v as Record<string, unknown>;
}
function onlyKeys(o: Record<string, unknown>, allowed: string[], where: string, path: string): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) fail(where, `${path}.${k}`, "unknown key");
}
function text(v: unknown, where: string, path: string): string {
  if (typeof v !== "string" || !v) fail(where, path, "must be a non-empty string");
  if (UNSAFE.test(v)) fail(where, path, "must not contain ', $ or control characters");
  return v;
}

/** Validates a parsed datasources.yml (or a merged one); throws `<where>: <path>: <reason>`. */
export function parseDataSources(raw: unknown, where: string): DataSources {
  const top = obj(raw, where, "(top)");
  onlyKeys(top, ["sites", "datasources"], where, "");
  if (!Array.isArray(top.sites) || top.sites.length === 0) fail(where, "sites", "must be a non-empty list");
  const sites: Site[] = top.sites.map((s, i) => {
    const path = `sites[${i}]`;
    const o = obj(s, where, path);
    onlyKeys(o, SITE_KEYS, where, path);
    const id = text(o.id, where, `${path}.id`);
    if (!ID.test(id)) fail(where, `${path}.id`, "must match [a-z][a-z0-9-]*");
    const probe = obj(o.probe, where, `${path}.probe`);
    onlyKeys(probe, PROBE_KEYS, where, `${path}.probe`);
    const host = text(probe.host, where, `${path}.probe.host`);
    if (!HOST.test(host)) fail(where, `${path}.probe.host`, "must be a host name or address");
    if (!Number.isInteger(probe.port) || (probe.port as number) < 1 || (probe.port as number) > 65535) fail(where, `${path}.probe.port`, "must be a port number");
    return { id, probe: { host, port: probe.port as number } };
  });
  sites.forEach((s, i) => {
    if (sites.findIndex((t) => t.id === s.id) !== i) fail(where, `sites[${i}].id`, `duplicate site ${s.id}`);
  });
  const siteIds = sites.map((s) => s.id);
  const datasources: Record<string, DataSource> = {};
  for (const [name, v] of Object.entries(obj(top.datasources ?? {}, where, "datasources"))) {
    const path = `datasources.${name}`;
    if (!ID.test(name)) fail(where, path, "name must match [a-z][a-z0-9-]*");
    const o = obj(v, where, path);
    onlyKeys(o, SOURCE_KEYS, where, path);
    const ds: DataSource = { hosts: {} };
    for (const f of ["engine", "database", "account"] as const) if (o[f] !== undefined) ds[f] = text(o[f], where, `${path}.${f}`);
    if (o.password !== undefined) {
      const p = text(o.password, where, `${path}.password`);
      if (!PASS_PATH.test(p)) fail(where, `${path}.password`, "must be a pass path (a/b/c), never a value");
      ds.password = p;
    }
    for (const [site, hp] of Object.entries(obj(o.hosts, where, `${path}.hosts`))) {
      if (!siteIds.includes(site)) fail(where, `${path}.hosts.${site}`, `unknown site (declared: ${siteIds.join(", ")})`);
      const value = text(hp, where, `${path}.hosts.${site}`);
      if (!hostPortOk(value)) fail(where, `${path}.hosts.${site}`, "must be host:port with a port of 1-65535");
      ds.hosts[site] = value;
    }
    datasources[name] = ds;
  }
  return { sites, datasources };
}

function readYaml(file: string): unknown {
  try {
    return Bun.YAML.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`${file}: ${(e as Error).message}`);
  }
}

/** Deep merge for plain objects; arrays are not merged here (sites are merged by id below). */
function mergeObject(base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) {
    const b = out[k];
    out[k] = v && typeof v === "object" && !Array.isArray(v) && b && typeof b === "object" && !Array.isArray(b) ? mergeObject(b as Record<string, unknown>, v as Record<string, unknown>) : v;
  }
  return out;
}

function mergeRaw(base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> {
  const sites = [...((base.sites as Record<string, unknown>[]) ?? [])];
  for (const s of (over.sites as Record<string, unknown>[]) ?? []) {
    const i = sites.findIndex((t) => t.id === s.id);
    if (i >= 0) sites[i] = mergeObject(sites[i], s);
    else sites.push(s);
  }
  const datasources = mergeObject((base.datasources as Record<string, unknown>) ?? {}, (over.datasources as Record<string, unknown>) ?? {});
  return { ...base, sites, datasources };
}

function localOverrides(home: string, org: string): Record<string, unknown> {
  const file = localFile(home);
  if (!existsSync(file)) return {};
  const all = obj(readYaml(file) ?? {}, file, "(top)");
  if (all[org] === undefined) return {};
  const over = obj(all[org], file, org);
  onlyKeys(over, ["sites", "datasources"], file, org);
  if (over.sites !== undefined && !Array.isArray(over.sites)) fail(file, `${org}.sites`, "must be a list");
  return over;
}

/** The org's data sources merged with the engineer's overrides; undefined when the org declares none. */
export function loadDataSources(root: string, home: string, org: string): DataSources | undefined {
  const file = orgFile(root, org);
  if (!existsSync(file)) return undefined;
  const base = obj(readYaml(file), file, "(top)");
  const over = localOverrides(home, org);
  return parseDataSources(Object.keys(over).length ? mergeRaw(base, over) : base, Object.keys(over).length ? `${file} + ${localFile(home)}` : file);
}

export function orgsWithDataSources(root: string): string[] {
  return loadWorkspace(root).orgs.map((o) => o.id).filter((id) => existsSync(orgFile(root, id)));
}

/** Flat shell assignments for datasource.sh; no secrets (passwords are pass paths). */
export function renderEnv(org: string, ds: DataSources): string {
  const lines = [
    `# generated by ./setup datasources from orgs/${org}/datasources.yml (+ local overrides); do not edit`,
    `DS_ORG='${org}'`,
    `DS_SITES='${ds.sites.map((s) => s.id).join(" ")}'`,
    ...ds.sites.map((s) => `DS_PROBE_${key(s.id)}='${s.probe.host}:${s.probe.port}'`),
    `DS_NAMES='${Object.keys(ds.datasources).join(" ")}'`,
  ];
  for (const [name, d] of Object.entries(ds.datasources)) {
    const k = key(name);
    if (d.engine) lines.push(`DS_${k}_ENGINE='${d.engine}'`);
    if (d.database) lines.push(`DS_${k}_DB='${d.database}'`);
    if (d.account) lines.push(`DS_${k}_USER='${d.account}'`);
    if (d.password) lines.push(`DS_${k}_PASS='${d.password}'`);
    for (const [site, hp] of Object.entries(d.hosts)) lines.push(`DS_${k}_HOST_${key(site)}='${hp}'`);
  }
  return `${lines.join("\n")}\n`;
}

/** Writes ~/.agent-workspace/datasources/<org>.env and a copy of the library; returns the env path. */
export function writeGenerated(core: string, home: string, org: string, ds: DataSources): string {
  mkdirSync(dsDir(home), { recursive: true });
  const env = envFile(home, org);
  writeFileSync(env, renderEnv(org, ds));
  copyFileSync(libFile(core), join(dsDir(home), "datasource.sh"));
  return env;
}

/** Sets one field (dot path, e.g. hosts.dr or probe.host) in the engineer's overrides for an org. */
export function setOverride(home: string, org: string, kind: "site" | "datasource", id: string, field: string, value: string): void {
  const file = localFile(home);
  const all = (existsSync(file) ? (readYaml(file) as Record<string, unknown>) : null) ?? {};
  const mine = (all[org] as Record<string, unknown>) ?? {};
  const typed: unknown = field === "probe.port" ? Number(value) : value;
  const nested = field.split(".").reduceRight<unknown>((acc, part) => ({ [part]: acc }), typed) as Record<string, unknown>;
  if (kind === "site") {
    const sites = [...((mine.sites as Record<string, unknown>[]) ?? [])];
    const i = sites.findIndex((s) => s.id === id);
    if (i >= 0) sites[i] = mergeObject(sites[i], nested);
    else sites.push({ id, ...nested });
    mine.sites = sites;
  } else {
    mine.datasources = mergeObject((mine.datasources as Record<string, unknown>) ?? {}, { [id]: nested });
  }
  all[org] = mine;
  mkdirSync(join(home, ".agent-workspace"), { recursive: true });
  writeFileSync(file, Bun.YAML.stringify(all, null, 2));
}

/** Pass paths the data sources reference that the store does not have (by file name; never read). */
export function missingPassPaths(ds: DataSources, home: string, env: Record<string, string | undefined>): string[] {
  const store = passStore(home, env);
  const paths = Object.values(ds.datasources).flatMap((d) => (d.password ? [d.password] : []));
  return store ? paths.filter((p) => !existsSync(join(store, `${p}.gpg`))) : paths;
}

/** One line per site and per data source, without password paths. */
export function showLines(ds: DataSources): string[] {
  return [
    ...ds.sites.map((s) => `site ${s.id}  probe ${s.probe.host}:${s.probe.port}`),
    ...Object.entries(ds.datasources).map(
      ([name, d]) =>
        `${name}  ${d.engine ?? "-"}  ${d.database ?? "-"}  ${ds.sites.map((s) => (d.hosts[s.id] ? `${s.id} ${d.hosts[s.id]}` : `${s.id} -`)).join(" · ")}  account ${d.account ?? "-"}`,
    ),
  ];
}

export const probeArgs = (platform: string, host: string, port: number): string[] => ["-z", platform === "darwin" ? "-G" : "-w", "2", host, String(port)];

export const ncProbe: Probe = (host, port) => spawnSync("nc", probeArgs(process.platform, host, port), { stdio: "ignore", timeout: 5000 }).status === 0;

const siteStates = (ds: DataSources, probe: Probe): (Site & { up: boolean })[] => ds.sites.map((s) => ({ ...s, up: probe(s.probe.host, s.probe.port) }));
const siteLine = (s: Site & { up: boolean }): string => `site ${s.id} ${s.probe.host}:${s.probe.port} ${s.up ? "up" : "down"}`;

/** Each site's probe result and the site each data source would use now. */
export function statusLines(ds: DataSources, probe: Probe): string[] {
  const up = siteStates(ds, probe);
  const live = up.find((s) => s.up);
  return [
    ...up.map(siteLine),
    ...Object.entries(ds.datasources).map(([name, d]) =>
      !live ? `${name} → no site answers` : d.hosts[live.id] ? `${name} → ${live.id} ${d.hosts[live.id]}` : `${name} → no host on ${live.id}`,
    ),
  ];
}

/** verify: nothing for an org without datasources.yml; probes are informational (always ok). */
export function datasourcesChecks(root: string, core: string, home: string, env: Record<string, string | undefined>, probe: Probe = ncProbe): Check[] {
  let anyValid = false;
  const perOrg = orgsWithDataSources(root).flatMap((org): Check[] => {
    let ds: DataSources;
    try {
      ds = loadDataSources(root, home, org)!;
    } catch (e) {
      return [{ check: `datasources for ${org} valid`, ok: false, detail: (e as Error).message }];
    }
    anyValid = true;
    const env_ = envFile(home, org);
    const fresh = existsSync(env_) && readFileSync(env_, "utf8") === renderEnv(org, ds);
    const store = passStore(home, env);
    const states = siteStates(ds, probe);
    const live = states.find((x) => x.up);
    return [
      { check: `datasources for ${org} valid`, ok: true },
      { check: `datasources env for ${org} up to date`, ok: fresh, detail: "run: ./setup datasources regen" },
      ...Object.entries(ds.datasources).flatMap(([name, d]): Check[] =>
        d.password
          ? [store ? { check: `pass has ${d.password} (datasource ${name})`, ok: existsSync(join(store, `${d.password}.gpg`)), detail: `run: pass insert ${d.password}` } : { check: `pass has ${d.password} (datasource ${name})`, ok: false, detail: "pass is not set up: install it and run pass init <gpg-id>" }]
          : [],
      ),
      ...states.map((s) => ({ check: `${org} ${siteLine(s)}`, ok: true })),
      {
        check: !env.DB_SITE
          ? `${org} would resolve to: ${live ? live.id : "no site answers"}`
          : ds.sites.some((x) => x.id === env.DB_SITE)
            ? `${org} would resolve to: ${env.DB_SITE} (DB_SITE)`
            : `${org} DB_SITE=${env.DB_SITE} is not a site of ${org}`,
        ok: true,
      },
    ];
  });
  if (!anyValid) return perOrg;
  const copy = join(dsDir(home), "datasource.sh");
  return [...perOrg, { check: "datasources library current", ok: existsSync(copy) && readFileSync(copy, "utf8") === readFileSync(libFile(core), "utf8"), detail: "run: ./setup datasources regen" }];
}
