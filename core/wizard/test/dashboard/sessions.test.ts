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

test("stray files next to the session folders are ignored", () => {
  file(ws("main"), "a", root);
  writeFileSync(join(home, ".agent-workspace", "sessions", ".lock"), "");
  mkdirSync(join(home, ".omp", "agent", "sessions"), { recursive: true });
  writeFileSync(join(home, ".omp", "agent", "sessions", "ws.project-move.lock"), "");
  expect(scan().map((r) => r.id)).toEqual(["a"]);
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

test("a prompt newer than the done mark is found even behind a long reply", () => {
  const prompt = JSON.stringify({ type: "message", timestamp: "2026-12-04T11:30:00Z", message: { role: "user", content: [{ type: "text", text: "go on" }] } });
  const output = Array.from({ length: 300 }, () => JSON.stringify({ type: "message", timestamp: "2026-12-04T11:31:00Z", message: { role: "toolResult", content: [{ type: "text", text: "x".repeat(400) }] } })).join("\n");
  file(ws("main"), "a", root, `${prompt}\n${output}\n`);
  expect(scan({ marks: { a: Date.parse("2026-12-04T11:00:00Z") } })[0].base.status).not.toBe("done");
});

test("a session in a shared folder but from another checkout is not listed", () => {
  file(ws("main"), "a", root);
  file(ws("main"), "b", "/w/ws-test");
  expect(scan().map((r) => r.id)).toEqual(["a"]);
});

test("readJson returns the fallback for a missing or half-written file", () => {
  expect(readJson(join(t, "none.json"), { x: 1 })).toEqual({ x: 1 });
  writeFileSync(join(t, "half.json"), '{"a":');
  expect(readJson(join(t, "half.json"), {})).toEqual({});
});
