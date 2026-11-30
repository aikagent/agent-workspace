import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAgent, readRegistry } from "../../../adapters/terminal/tern/dashboard/lib/registry";

let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "aw-reg-")));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// agent.yml exactly as the wizard writes it (Bun.YAML.stringify of the definition)
const written = (over: Record<string, unknown> = {}) =>
  Bun.YAML.stringify(
    {
      id: "dev",
      description: "Changes code in one project: test first",
      writes: true,
      model: { tier: "default" },
      mustNot: ["no commits unless asked", "no pushes, no pull requests"],
      org: "acme",
      project: "shop",
      cwd: "/w/projects/acme/shop/app",
      launch: { omp: "omp --cwd '/w/projects/acme/shop/app' --model '@default'" },
      ...over,
    },
    null,
    2,
  );

test("agent.yml: reads the fields the board shows", () => {
  expect(parseAgent("acme/shop/dev", written())).toEqual({
    key: "acme/shop/dev",
    cwd: "/w/projects/acme/shop/app",
    launch: "omp --cwd '/w/projects/acme/shop/app' --model '@default'",
    description: "Changes code in one project: test first",
    writes: true,
    tier: "default",
    mustNot: ["no commits unless asked", "no pushes, no pull requests"],
  });
});

test("agent.yml: missing fields get safe defaults", () => {
  expect(parseAgent("a/b/c", "id: c\n")).toEqual({ key: "a/b/c", cwd: undefined, launch: undefined, description: "", writes: false, tier: "", mustNot: [] });
});

test("agent.yml: a read-only role and a multi-line description", () => {
  const a = parseAgent("a/b/reviewer", written({ writes: false, description: "line one\nline two" }));
  expect(a?.writes).toBe(false);
  expect(a?.description).toBe("line one\nline two");
});

test("agent.yml: unparsable or non-mapping text is no agent", () => {
  expect(parseAgent("a/b/c", "a: [unclosed")).toBeUndefined();
  expect(parseAgent("a/b/c", "- just\n- a list\n")).toBeUndefined();
  expect(parseAgent("a/b/c", "")).toBeUndefined();
});

test("registry: walks agents/<org>/<project>/<role> and skips routing.json", () => {
  const agents = join(dir, "agents");
  for (const k of ["acme/shop/dev", "acme/shop/support", "acme/blog/dev"]) {
    mkdirSync(join(agents, k), { recursive: true });
    writeFileSync(join(agents, k, "agent.yml"), written());
  }
  writeFileSync(join(agents, "routing.json"), JSON.stringify({ short: 95, week: 80, roles: {} }));
  writeFileSync(join(agents, "acme", "stray.txt"), "x");
  mkdirSync(join(agents, "acme", "shop", "empty-role"), { recursive: true });
  expect(readRegistry(agents).map((a) => a.key).sort()).toEqual(["acme/blog/dev", "acme/shop/dev", "acme/shop/support"]);
});

test("registry: no agents folder is an empty registry", () => {
  expect(readRegistry(join(dir, "nope"))).toEqual([]);
});
