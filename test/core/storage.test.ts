import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  backupFile,
  isPathInside,
  readJsonFile,
  writeFileAtomic,
  writeJsonFileAtomic,
} from "../../src/core/storage";

const temps: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "c2c-"));
  temps.push(dir);
  return dir;
}

afterEach(async () => {
  while (temps.length) {
    await rm(temps.pop()!, { recursive: true, force: true });
  }
});

describe("isPathInside", () => {
  it("accepts descendants and rejects siblings and traversal", () => {
    expect(isPathInside("/a/b", "/a/b/c/d")).toBe(true);
    expect(isPathInside("/a/b", "/a/bc/d")).toBe(false);
    expect(isPathInside("/a/b", "/a/b/../c")).toBe(false);
  });
});

describe("writeFileAtomic", () => {
  it("writes content and leaves no temp files behind", async () => {
    const dir = await tempDir();
    const target = path.join(dir, "out.txt");
    await writeFileAtomic(target, "hello");
    expect(await readFile(target, "utf8")).toBe("hello");
    expect(await readdir(dir)).toEqual(["out.txt"]);
  });
});

describe("backupFile", () => {
  it("copies an existing file into backupDir with identical content", async () => {
    const dir = await tempDir();
    const src = path.join(dir, "session.jsonl");
    await writeFile(src, "data");
    const backupDir = path.join(dir, "backups", "t1");
    const dest = await backupFile(src, backupDir, "session.jsonl");
    expect(dest).toBeTruthy();
    expect(path.dirname(dest!)).toBe(backupDir);
    expect(await readFile(dest!, "utf8")).toBe("data");
  });

  it("returns undefined when source does not exist", async () => {
    const dir = await tempDir();
    expect(await backupFile(path.join(dir, "missing"), path.join(dir, "b"))).toBeUndefined();
  });
});

describe("json helpers", () => {
  it("returns fallback for missing or corrupt JSON and round-trips values", async () => {
    const dir = await tempDir();
    const file = path.join(dir, "state", "manifest.json");
    expect(await readJsonFile(file, { a: 1 })).toEqual({ a: 1 });
    await writeFileAtomic(file, "{bad json");
    expect(await readJsonFile(file, { a: 1 })).toEqual({ a: 1 });
    await writeJsonFileAtomic(file, { a: 1, b: ["x"] });
    expect(await readJsonFile(file, {})).toEqual({ a: 1, b: ["x"] });
  });
});
