import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import worklog, { addWorklog, WORKLOG_LINE } from "../../adapters/agent/omp/worklog/index";

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "aw-wl-")));
  process.env.AGENT_WORKSPACE_ROOT = root;
});
afterEach(() => {
  delete process.env.AGENT_WORKSPACE_ROOT;
  rmSync(root, { recursive: true, force: true });
});

const hooked = () => {
  const handlers: Record<string, (e: unknown) => unknown> = {};
  worklog({ on: (name: string, h: (e: unknown) => unknown) => (handlers[name] = h) } as never);
  return handlers;
};

test("the line is appended as one more system prompt block", () => {
  expect(addWorklog(["a", "b"])).toEqual(["a", "b", WORKLOG_LINE]);
  expect(WORKLOG_LINE).toContain("status: done|waiting|working · next:");
});

test("on: every prompt gets the line; a revive does not", () => {
  writeFileSync(join(root, "workspace.yml"), "worklog: on\norgs: []\nprojects: []\n");
  const h = hooked().before_agent_start;
  expect(h({ reason: "prompt", systemPrompt: ["base"] })).toEqual({ systemPrompt: ["base", WORKLOG_LINE] });
  expect(h({ reason: "revive", systemPrompt: ["base"] })).toBeUndefined();
});

test("off or absent: nothing is registered", () => {
  expect(hooked().before_agent_start).toBeUndefined();
  writeFileSync(join(root, "workspace.yml"), "worklog: off\norgs: []\nprojects: []\n");
  expect(hooked().before_agent_start).toBeUndefined();
});
