import { existsSync, readFileSync, writeFileSync } from "node:fs";

/** What the collector learned from a session file, keyed by path and valid while the file's mtime is unchanged. */
export interface Cache<T> {
  entries: Record<string, { mtimeMs: number; value: T }>;
  seen: Set<string>;
  dirty: boolean;
}

export function openCache<T>(file: string): Cache<T> {
  let entries: Cache<T>["entries"] = {};
  try {
    if (existsSync(file)) entries = JSON.parse(readFileSync(file, "utf8"));
  } catch {}
  return { entries: entries && typeof entries === "object" && !Array.isArray(entries) ? entries : {}, seen: new Set(), dirty: false };
}

/** The cached value for `key` when its mtime matches, else `read()`'s result (which is then cached). */
export function cached<T>(c: Cache<T>, key: string, mtimeMs: number, read: () => T): T {
  c.seen.add(key);
  const hit = c.entries[key];
  if (hit && hit.mtimeMs === mtimeMs) return hit.value;
  const value = read();
  c.entries[key] = { mtimeMs, value };
  c.dirty = true;
  return value;
}

/** Writes the cache when something changed, keeping only the files seen this run so it cannot grow without bound. */
export function saveCache<T>(c: Cache<T>, file: string): void {
  const gone = Object.keys(c.entries).filter((k) => !c.seen.has(k));
  if (!c.dirty && gone.length === 0) return;
  for (const k of gone) delete c.entries[k];
  writeFileSync(file, JSON.stringify(c.entries));
}
