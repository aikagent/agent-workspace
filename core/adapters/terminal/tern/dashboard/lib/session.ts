/** What the board reads from a subagent session file: its first 512 KB (head) and last 4 KB (tail). */
export interface SessionInfo {
  /** Agent type; `task` when the file names none. */
  agent: string;
  model: string;
  /** Present when the head names agent, model role and resolved model (what the 7-day usage counts). */
  named?: { agent: string; role: string; model: string };
  /** Checkout the session ran in. */
  cwd: string;
  exited: boolean;
  failed: boolean;
  /** Last text in the tail, cut to 120 characters. */
  last: string;
}

const lastModel = (h: string) => [...h.matchAll(/"type":"model_change"[^\n]*?"model":"([^"]+)"/g)].pop()?.[1] ?? "";

export function parseSession(head: string, tail: string): SessionInfo {
  const m = head.match(/"agent":"([^"]+)",(?:"modelRole":"([^"]*)",)?"resolvedModel":"([^"]*)"/);
  const model = head.match(/"resolvedModel":"([^"]*)"/)?.[1] ?? lastModel(head);
  const exited = tail.includes('"session_exit"');
  const last = [...tail.matchAll(/"text":"((?:[^"\\]|\\.){1,120})/g)].pop()?.[1] ?? "";
  let text = last;
  try {
    text = JSON.parse(`"${last}"`);
  } catch {}
  return {
    agent: head.match(/"agent":"([^"]+)"/)?.[1] ?? "task",
    model: model.split("/").pop() ?? "",
    named: m ? { agent: m[1], role: m[2] ?? "", model: m[3].split("/").pop() ?? "" } : undefined,
    cwd: head.match(/"type":"session"[^\n]*?"cwd":"([^"]+)"/)?.[1] ?? "",
    exited,
    failed: exited && /"kind":"(error|abort|crash)/.test(tail),
    last: text,
  };
}
