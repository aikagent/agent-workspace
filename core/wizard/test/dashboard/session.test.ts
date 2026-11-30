import { expect, test } from "bun:test";
import { parseSession } from "../../../adapters/terminal/tern/dashboard/lib/session";

const head = (extra: string) => `{"type":"session","cwd":"/w/projects/a/app"}\n{"type":"session_init","systemPrompt":"..."${extra}}\n`;

test("a named subagent: type, role, model and the session's checkout", () => {
  const h = head(`,"agent":"explore","modelRole":"smol","resolvedModel":"prov/haiku-9"`);
  expect(parseSession(h, `{"type":"session_exit"}`)).toMatchObject({ agent: "explore", model: "haiku-9", named: { agent: "explore", role: "smol", model: "haiku-9" }, cwd: "/w/projects/a/app", exited: true, failed: false });
});

test("an unnamed subagent is a task and takes the last model_change", () => {
  const h = `{"type":"model_change","model":"p/one"}\n{"type":"model_change","model":"p/two"}\n`;
  const s = parseSession(h, "");
  expect(s).toMatchObject({ agent: "task", model: "two", exited: false });
  expect(s.named).toBeUndefined();
});

test("finished with an error or abort counts as failed; the last text is kept", () => {
  const tail = `{"text":"first"}\n{"text":"it broke \\"badly\\""}\n{"kind":"error"}\n{"type":"session_exit"}`;
  const s = parseSession(head(""), tail);
  expect(s.failed).toBe(true);
  expect(s.last).toBe(`it broke "badly"`);
});

test("a running subagent is never failed", () => {
  expect(parseSession(head(""), `{"kind":"error"}`)).toMatchObject({ exited: false, failed: false });
});
