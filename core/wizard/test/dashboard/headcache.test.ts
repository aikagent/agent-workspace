import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cached, openCache, saveCache } from "../../../adapters/terminal/tern/dashboard/lib/headcache";

let dir: string;
let file: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "aw-cache-")));
  file = join(dir, "heads.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("a file with an unchanged mtime is not read again", () => {
  const c = openCache<string>(file);
  let reads = 0;
  const read = () => `v${++reads}`;
  expect(cached(c, "/s/a.jsonl", 100, read)).toBe("v1");
  expect(cached(c, "/s/a.jsonl", 100, read)).toBe("v1");
  expect(reads).toBe(1);
});

test("a changed mtime reads the file again", () => {
  const c = openCache<string>(file);
  let reads = 0;
  const read = () => `v${++reads}`;
  cached(c, "/s/a.jsonl", 100, read);
  expect(cached(c, "/s/a.jsonl", 101, read)).toBe("v2");
});

test("the cache survives between collector runs", () => {
  const first = openCache<string>(file);
  cached(first, "/s/a.jsonl", 100, () => "x");
  saveCache(first, file);
  const second = openCache<string>(file);
  let reads = 0;
  expect(cached(second, "/s/a.jsonl", 100, () => (reads++, "y"))).toBe("x");
  expect(reads).toBe(0);
});

test("files not seen in a run are dropped when saving", () => {
  const first = openCache<string>(file);
  cached(first, "/s/a.jsonl", 1, () => "a");
  cached(first, "/s/b.jsonl", 1, () => "b");
  saveCache(first, file);
  const second = openCache<string>(file);
  cached(second, "/s/a.jsonl", 1, () => "a");
  saveCache(second, file);
  expect(Object.keys(JSON.parse(readFileSync(file, "utf8")))).toEqual(["/s/a.jsonl"]);
});

test("nothing new, nothing written", () => {
  const first = openCache<string>(file);
  cached(first, "/s/a.jsonl", 1, () => "a");
  saveCache(first, file);
  writeFileSync(file, readFileSync(file, "utf8") + "\n");
  const before = readFileSync(file, "utf8");
  const second = openCache<string>(file);
  cached(second, "/s/a.jsonl", 1, () => "a");
  saveCache(second, file);
  expect(readFileSync(file, "utf8")).toBe(before);
});

test("a missing or corrupt cache file starts empty", () => {
  expect(cached(openCache<string>(join(dir, "none.json")), "k", 1, () => "fresh")).toBe("fresh");
  writeFileSync(file, "{not json");
  expect(cached(openCache<string>(file), "k", 1, () => "fresh")).toBe("fresh");
});
