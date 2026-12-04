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
