/** What the sessions view needs from one omp session file: pure parsing of its head (first 64 KB) and tail (last 64 KB). */
export type WorkStatus = "done" | "waiting" | "working";

export interface Facts {
  id: string;
  cwd: string;
  created: number;
  title: string;
  exited: boolean;
  /** Newest user prompt in the tail: "new activity" for a done mark. */
  lastPrompt?: number;
  recap?: { text: string; at: number };
  /** The worklog extension's `status: … · next: …` line, when the newest assistant text ends with it. */
  declared?: { status: WorkStatus; next: string; at: number };
}

export type Base = { status: "done" | "agent-done" | "waiting" | "in-progress" | "none"; source: "mark" | "declared" | "suggested" | "recap" | "none" };

const lines = (s: string): any[] =>
  s.split("\n").flatMap((l) => {
    try {
      return [JSON.parse(l)];
    } catch {
      return []; // the tail starts mid-line and the last line may be half-written
    }
  });
const time = (e: { timestamp?: string }) => Date.parse(e.timestamp ?? "") || 0;
const DECLARED = /^`?status:\s*(done|waiting|working)(?:\s*[·\-—]\s*next:\s*(.*?))?`?\s*$/;

export function parseFacts(head: string, tail: string): Facts | null {
  const h = lines(head);
  const s = h.find((e) => e.type === "session");
  if (!s) return null;
  const f: Facts = { id: s.id, cwd: s.cwd ?? "", created: time(s), title: h.find((e) => e.type === "title")?.title ?? "", exited: false };
  for (const e of lines(tail)) {
    if (e.type === "title_change" && e.title) f.title = e.title;
    else if (e.type === "custom" && e.customType === "session_exit") f.exited = true;
    else if (e.type === "model_usage" && e.purpose === "recap" && e.completion?.reply) f.recap = { text: e.completion.reply, at: time(e) };
    else if (e.type === "message" && e.message?.role === "user") f.lastPrompt = time(e);
    else if (e.type === "message" && e.message?.role === "assistant") {
      const text = (e.message.content ?? []).filter((b: { type: string }) => b.type === "text").map((b: { text: string }) => b.text).join("\n");
      if (!text.trim()) continue;
      const last = text.trimEnd().split("\n").pop() ?? "";
      const m = last.match(DECLARED);
      f.declared = m ? { status: m[1] as WorkStatus, next: (m[2] ?? "").trim(), at: time(e) } : undefined;
    }
  }
  return f;
}

const FROM: Record<WorkStatus, Base["status"]> = { done: "agent-done", waiting: "waiting", working: "in-progress" };

/** Spec rules 1 and 4–7; rules 2–3 (Tern's live state) are applied in the plugin. */
export function baseStatus(f: Facts, mark?: number, suggested?: { recapAt: number; status: WorkStatus }): Base {
  if (mark !== undefined && !((f.lastPrompt ?? 0) > mark)) return { status: "done", source: "mark" };
  // omp writes an idle recap minutes after each reply, so the agent's line holds until the next prompt, not the next recap.
  if (f.declared && !((f.lastPrompt ?? 0) > f.declared.at)) return { status: FROM[f.declared.status], source: "declared" };
  if (suggested && f.recap && suggested.recapAt === f.recap.at) return { status: FROM[suggested.status], source: "suggested" };
  if (f.recap) return { status: "waiting", source: "recap" };
  return { status: "none", source: "none" };
}

export function nextText(f: Facts): string {
  if (f.declared?.next) return f.declared.next;
  const sentences = (f.recap?.text ?? "").match(/[^.!?]+[.!?]?/g)?.map((x) => x.trim()).filter(Boolean) ?? [];
  return sentences.find((x) => /^next\b/i.test(x)) ?? sentences.pop() ?? "";
}

export const underRoot = (cwd: string, root: string): boolean => cwd === root || cwd.startsWith(`${root}/`);
