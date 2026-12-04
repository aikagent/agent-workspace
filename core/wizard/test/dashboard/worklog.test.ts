import { expect, test } from "bun:test";
import { baseStatus, nextText, parseFacts, underRoot, type Facts } from "../../../adapters/terminal/tern/dashboard/lib/worklog";

const j = (o: unknown) => JSON.stringify(o);
const HEAD = [
  j({ type: "title", v: 1, title: "SHOP: Fix the cart", source: "auto", pad: "    " }),
  j({ type: "session", version: 3, id: "s-1", timestamp: "2026-12-01T10:00:00.000Z", cwd: "/w/projects/acme/shop/app" }),
].join("\n");
const user = (ts: string) => j({ type: "message", timestamp: ts, message: { role: "user", content: [{ type: "text", text: "go" }] } });
const said = (ts: string, text: string) => j({ type: "message", timestamp: ts, message: { role: "assistant", content: [{ type: "thinking", thinking: "x" }, { type: "text", text }] } });
const recap = (ts: string, reply: string) => j({ type: "model_usage", timestamp: ts, purpose: "recap", completion: { reply } });
const T = (s: string) => Date.parse(s);

test("head gives id, cwd, created and the title", () => {
  expect(parseFacts(HEAD, "")).toMatchObject({ id: "s-1", cwd: "/w/projects/acme/shop/app", created: T("2026-12-01T10:00:00.000Z"), title: "SHOP: Fix the cart", exited: false });
});

test("no session record means no facts", () => {
  expect(parseFacts(j({ type: "title", title: "x" }), "")).toBeNull();
});

test("tail gives the newest recap, last prompt, exit and a newer title_change", () => {
  const tail = [user("2026-12-01T10:01:00Z"), recap("2026-12-01T10:05:00Z", "old"), user("2026-12-01T11:00:00Z"), recap("2026-12-01T11:05:00Z", "We fixed it. Next: open the PR."),
    j({ type: "title_change", timestamp: "2026-12-01T11:06:00Z", title: "SHOP: Cart fixed" }), j({ type: "custom", customType: "session_exit", data: { kind: "normal" } })].join("\n");
  const f = parseFacts(HEAD, tail)!;
  expect(f.recap).toEqual({ text: "We fixed it. Next: open the PR.", at: T("2026-12-01T11:05:00Z") });
  expect(f.lastPrompt).toBe(T("2026-12-01T11:00:00Z"));
  expect(f.title).toBe("SHOP: Cart fixed");
  expect(f.exited).toBe(true);
});

test("partial first and last lines are skipped", () => {
  const tail = `ype":"model_usage","purpose":"recap","completion":{"reply":"cut"}}\n${recap("2026-12-01T10:05:00Z", "kept")}\n{"type":"message","timesta`;
  expect(parseFacts(HEAD, tail)!.recap?.text).toBe("kept");
});

test("declared line is read from the last line of the newest assistant text", () => {
  const f = parseFacts(HEAD, said("2026-12-01T12:00:00Z", "Done.\n\nstatus: waiting · next: approve the PR"))!;
  expect(f.declared).toEqual({ status: "waiting", next: "approve the PR", at: T("2026-12-01T12:00:00Z") });
});

test("declared line tolerates backticks and a dash", () => {
  expect(parseFacts(HEAD, said("2026-12-01T12:00:00Z", "ok\n`status: done - next: nothing`  "))!.declared?.status).toBe("done");
  expect(parseFacts(HEAD, said("2026-12-01T12:00:00Z", "ok\nstatus: working"))!.declared).toMatchObject({ status: "working", next: "" });
});

test("a status line followed by more text is ignored", () => {
  expect(parseFacts(HEAD, said("2026-12-01T12:00:00Z", "status: done · next: x\nOne more thing."))!.declared).toBeUndefined();
});

const facts = (over: Partial<Facts> = {}): Facts => ({ id: "s", cwd: "/w", created: 0, title: "", exited: false, ...over });

test("status rules: mark, declared, suggested, recap, none", () => {
  const r = { text: "r", at: 100 };
  expect(baseStatus(facts({ recap: r, lastPrompt: 50 }), 90)).toEqual({ status: "done", source: "mark" });
  expect(baseStatus(facts({ recap: r, declared: { status: "done", next: "", at: 120 } }))).toEqual({ status: "agent-done", source: "declared" });
  expect(baseStatus(facts({ recap: r, lastPrompt: 90, declared: { status: "working", next: "", at: 80 } }), undefined, { recapAt: 100, status: "working" })).toEqual({ status: "in-progress", source: "suggested" });
  expect(baseStatus(facts({ recap: r }), undefined, { recapAt: 99, status: "done" })).toEqual({ status: "waiting", source: "recap" });
  expect(baseStatus(facts())).toEqual({ status: "none", source: "none" });
});

test("the agent's own status outlives the idle recap written after it, until a new prompt", () => {
  const declared = { status: "done" as const, next: "", at: 100 };
  expect(baseStatus(facts({ declared, recap: { text: "r", at: 342 }, lastPrompt: 50 }))).toEqual({ status: "agent-done", source: "declared" });
  expect(baseStatus(facts({ declared, recap: { text: "r", at: 342 }, lastPrompt: 200 })).source).toBe("recap");
});

test("a mark survives later non-prompt entries but not a newer prompt", () => {
  expect(baseStatus(facts({ recap: { text: "r", at: 300 }, lastPrompt: 100 }), 200).status).toBe("done");
  expect(baseStatus(facts({ recap: { text: "r", at: 300 }, lastPrompt: 250 }), 200).status).toBe("waiting");
});

test("next text: declared, else the Next sentence, else the last sentence", () => {
  expect(nextText(facts({ declared: { status: "waiting", next: "send it", at: 1 }, recap: { text: "A. Next: other.", at: 0 } }))).toBe("send it");
  expect(nextText(facts({ recap: { text: "We fixed it. Next: open the PR, then merge. Thanks.", at: 0 } }))).toBe("Next: open the PR, then merge.");
  expect(nextText(facts({ recap: { text: "First part. Last part", at: 0 } }))).toBe("Last part");
  expect(nextText(facts())).toBe("");
});

test("under root: the root itself and below, not a sibling with a longer name", () => {
  expect(underRoot("/w/ws", "/w/ws")).toBe(true);
  expect(underRoot("/w/ws/projects/acme/shop", "/w/ws")).toBe(true);
  expect(underRoot("/w/ws-real", "/w/ws")).toBe(false);
});
