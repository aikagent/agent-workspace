/** Every workspace session for the sessions view: ~/.agent-workspace/sessions/<slug>/ plus legacy ~/.omp folders. */
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { cached, type Cache } from "./headcache";
import { baseStatus, nextText, parseFacts, underRoot, type Base, type Facts, type WorkStatus } from "./worklog";

export interface Row {
  id: string;
  file: string;
  slug: string;
  project: string;
  role: string | null;
  cwd: string;
  title: string;
  created: number;
  active: number;
  exited: boolean;
  base: Base;
  next: string;
  recap: string;
  recapAt: number | null;
  pane?: number;
}

const BYTES = 65536;
const DAY = 86_400_000;
// A missing folder or a stray file (omp keeps lock files next to its session folders) lists as empty.
export const ls = (d: string): string[] => {
  try {
    return readdirSync(d);
  } catch {
    return [];
  }
};

export function readJson<T>(file: string, fallback: T): T {
  try {
    return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as T) : fallback;
  } catch {
    return fallback; // the board may be mid-write; next tick reads it whole
  }
}

function slice(file: string, from: "head" | "tail", bytes = BYTES): string {
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    const len = Math.min(bytes, size);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, from === "head" ? 0 : size - len);
    return buf.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/** project label and role from the folder slug, or from the cwd for legacy and main sessions. */
function labels(slug: string, cwd: string, root: string): { project: string; role: string | null } {
  const parts = slug.split(".");
  if (parts.length === 3) return { project: `${parts[0]}/${parts[1]}`, role: parts[2] };
  if (parts.length === 2) return { project: `${parts[0]}/${parts[1]}`, role: null };
  const m = cwd.slice(root.length).match(/^\/projects\/([^/]+)\/([^/]+)/);
  return { project: m ? `${m[1]}/${m[2]}` : "main", role: null };
}

export function scanSessions(o: {
  home: string;
  root: string;
  days: number;
  now: number;
  cache: Cache<Facts | null>;
  marks: Record<string, number>;
  classify: Record<string, { recapAt: number; status: WorkStatus }>;
}): Row[] {
  const ws = join(o.home, ".agent-workspace", "sessions");
  const omp = join(o.home, ".omp", "agent", "sessions");
  const name = basename(o.root);
  const dirs: [string, string][] = [
    ...ls(ws).map((s): [string, string] => [join(ws, s), s]),
    // omp names a folder after its cwd with / turned into -; the header cwd below decides.
    ...ls(omp).filter((d) => d.includes(name)).map((d): [string, string] => [join(omp, d), "legacy"]),
  ];
  const rows: Row[] = [];
  for (const [dir, slug] of dirs) {
    for (const f of ls(dir)) {
      if (!f.endsWith(".jsonl") || f === "changes.jsonl") continue;
      const file = join(dir, f);
      const st = statSync(file);
      if (!st.isFile() || o.now - st.mtimeMs > o.days * DAY) continue;
      const facts = cached(o.cache, file, st.mtimeMs, () => {
        const head = slice(file, "head");
        let n = BYTES;
        let f = parseFacts(head, slice(file, "tail", n));
        // A done mark needs the newest prompt, and a long reply can push it out of the tail: read further back.
        while (f && f.lastPrompt === undefined && o.marks[f.id] !== undefined && n < st.size) f = parseFacts(head, slice(file, "tail", (n *= 4)));
        return f;
      });
      // Session folders are shared by every checkout on the machine; only this workspace's sessions count.
      if (!facts || !underRoot(facts.cwd, o.root)) continue;
      const sug = o.classify[facts.id];
      rows.push({
        id: facts.id,
        file,
        slug,
        ...labels(slug, facts.cwd, o.root),
        cwd: facts.cwd,
        title: facts.title,
        created: facts.created,
        active: st.mtimeMs,
        exited: facts.exited,
        base: baseStatus(facts, o.marks[facts.id], sug),
        next: nextText(facts),
        recap: facts.recap?.text ?? "",
        recapAt: facts.recap?.at ?? null,
      });
    }
  }
  return rows;
}
