import { expect, test } from "bun:test";
import { dupes, parseLsof, parsePs, roleKeyOf, sessionOf } from "../../../adapters/terminal/tern/dashboard/lib/panes";

const S1 = "11111111-aaaa-bbbb-cccc-000000000001";
const S2 = "22222222-aaaa-bbbb-cccc-000000000002";

test("lsof: maps each pid to the session whose owner lock it holds", () => {
  const out = [`p100`, `n/h/.omp/run/session-owners/${S1}.lock`, `p200`, `n/h/.omp/run/session-owners/${S2}.lock`, `n/h/.omp/run/session-owners/`, ``].join("\n");
  expect([...parseLsof(out)]).toEqual([[100, S1], [200, S2]]);
});

test("ps: groups child pids by parent", () => {
  const out = ["  1     0", " 20    10", " 21    10", " 30    20", "garbage", ""].join("\n");
  expect(parsePs(out)).toEqual(new Map([[0, [1]], [10, [20, 21]], [20, [30]]]));
});

test("pane → session: the foreground process itself holds the lock", () => {
  expect(sessionOf(100, new Map([[100, S1]]), new Map())).toEqual([100, S1]);
});

test("pane → session: found below a shell, through its children", () => {
  const kids = new Map([[10, [20]], [20, [30, 31]]]);
  expect(sessionOf(10, new Map([[31, S2]]), kids)).toEqual([31, S2]);
});

test("pane → session: nothing holds a lock under this pane", () => {
  expect(sessionOf(10, new Map([[99, S1]]), new Map([[10, [20]]]))).toBeUndefined();
});

test("pane → session: only four levels below the foreground process are searched", () => {
  const kids = new Map([[1, [2]], [2, [3]], [3, [4]], [4, [5]], [5, [6]]]);
  expect(sessionOf(1, new Map([[5, S1]]), kids)).toEqual([5, S1]);
  expect(sessionOf(1, new Map([[6, S1]]), kids)).toBeUndefined();
});

test("role of a pane comes from the role.md the agent was started with", () => {
  expect(roleKeyOf(`omp --cwd '/w/projects/a/b' --append-system-prompt '/w/agents/acme/shop/dev/role.md' --model x`)).toBe("acme/shop/dev");
  expect(roleKeyOf("omp --model x")).toBeNull();
});

test("a session open in several panes is reported with its count", () => {
  expect(dupes([S1, S2, S1, S1])).toEqual({ [S1]: 3 });
  expect(dupes([S1, S2])).toEqual({});
});
