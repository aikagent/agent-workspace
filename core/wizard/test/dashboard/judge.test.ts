import { expect, test } from "bun:test";
import { judgeOf } from "../../../adapters/terminal/tern/dashboard/lib/judge";

const list = (roles: Record<string, string>) => `  retry.enabled = true (boolean)\n  modelRoles = ${JSON.stringify(roles)} (record)\n`;

test("the judge model comes from omp's modelRoles", () => {
  expect(judgeOf(list({ default: "a/big", judge: "openrouter/~typesafe/jev-latest" }))).toBe("openrouter/~typesafe/jev-latest");
});

test("no judge role is undefined", () => {
  expect(judgeOf(list({ default: "a/big" }))).toBeUndefined();
});

test("missing or unreadable modelRoles is undefined", () => {
  expect(judgeOf("  retry.enabled = true (boolean)\n")).toBeUndefined();
  expect(judgeOf("  modelRoles = {not json} (record)\n")).toBeUndefined();
  expect(judgeOf("")).toBeUndefined();
});
