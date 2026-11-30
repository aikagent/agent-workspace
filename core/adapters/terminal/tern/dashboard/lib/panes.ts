/** Pane → omp session matching. Pure parsing of `lsof` and `ps` output, so it can be tested without a machine. */

/** `lsof -Fpn` output → pid → session id, from the owner lock each live omp holds. */
export function parseLsof(out: string): Map<number, string> {
  const owners = new Map<number, string>();
  let pid = 0;
  for (const line of out.split("\n")) {
    if (line[0] === "p") pid = Number(line.slice(1));
    else if (line[0] === "n" && line.endsWith(".lock")) owners.set(pid, line.split("/").pop()!.replace(/\.lock$/, ""));
  }
  return owners;
}

/** `ps -axo pid=,ppid=` output → parent pid → child pids. One ps instead of pgrep per level: pgrep never matches its own ancestors. */
export function parsePs(out: string): Map<number, number[]> {
  const children = new Map<number, number[]>();
  for (const line of out.split("\n")) {
    const [c, p] = line.trim().split(/\s+/).map(Number);
    if (c && p !== undefined && !Number.isNaN(p)) children.set(p, [...(children.get(p) ?? []), c]);
  }
  return children;
}

/** The omp process (and its session) at or up to four levels below a pane's foreground process. */
export function sessionOf(pid: number, owners: Map<number, string>, children: Map<number, number[]>, depth = 0): [number, string] | undefined {
  const own = owners.get(pid);
  if (own) return [pid, own];
  if (depth > 3) return undefined;
  for (const c of children.get(pid) ?? []) {
    const r = sessionOf(c, owners, children, depth + 1);
    if (r) return r;
  }
}

/** `org/project/role` of a workspace agent, from the role.md in its omp arguments. */
export function roleKeyOf(args: string): string | null {
  const m = args.match(/agents\/([^/\s'"]+)\/([^/\s'"]+)\/([^/\s'"]+)\/role\.md/);
  return m ? `${m[1]}/${m[2]}/${m[3]}` : null;
}

/** Sessions open in more than one pane, with how many. */
export function dupes(sessions: string[]): Record<string, number> {
  const n = new Map<string, number>();
  for (const s of sessions) n.set(s, (n.get(s) ?? 0) + 1);
  return Object.fromEntries([...n].filter(([, c]) => c > 1));
}
