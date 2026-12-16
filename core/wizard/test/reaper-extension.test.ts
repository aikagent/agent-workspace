import { describe, expect, test } from "bun:test";
import { register } from "../../adapters/agent/omp/docker-ops/index";

type Handler = (event: object, ctx: object) => unknown;

function fakePi() {
  const handlers: Record<string, Handler[]> = {};
  return { handlers, on: (name: string, h: Handler) => (handlers[name] ??= []).push(h) };
}

describe("the reaper extension", () => {
  test("loaded twice (two loaders), one session start runs one pass and one exit hook", () => {
    let passes = 0;
    let exits = 0;
    const deps = { pass: async () => void passes++, onExit: () => void exits++, once: {} };
    const a = fakePi();
    const b = fakePi();
    register(a as never, deps);
    register(b as never, deps);
    const event = { type: "session_start" };
    const ctx = { hasUI: true };
    for (const pi of [a, b]) for (const h of pi.handlers.session_start ?? []) h(event, ctx);
    expect(passes).toBe(1);
    expect(exits).toBe(1);
  });

  test("subagents (no UI) neither run a pass nor hook the exit", () => {
    let passes = 0;
    let exits = 0;
    const pi = fakePi();
    register(pi as never, { pass: async () => void passes++, onExit: () => void exits++, once: {} });
    for (const h of pi.handlers.session_start ?? []) h({ type: "session_start" }, { hasUI: false });
    expect([passes, exits]).toEqual([0, 0]);
  });
});
