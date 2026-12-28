import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  emptyManifest,
  loadManifest,
  saveManifest,
  sessionFingerprint,
} from "../../src/core/sync/manifest";
import type { CanonicalSession } from "../../src/core/model";

const temps: string[] = [];
afterEach(async () => {
  while (temps.length) await rm(temps.pop()!, { recursive: true, force: true });
});

function makeSession(text: string): CanonicalSession {
  return {
    source: "claude",
    sourceSessionId: "s1",
    entries: [{ id: "e0", role: "user", kind: "text", text }],
  };
}

describe("manifest", () => {
  it("returns an empty manifest for missing or corrupt files", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "c2c-manifest-"));
    temps.push(dir);
    const file = path.join(dir, "manifest.json");
    expect(await loadManifest(file)).toEqual(emptyManifest());
    await writeFile(file, "{broken");
    expect(await loadManifest(file)).toEqual(emptyManifest());
  });

  it("round-trips imports and exports", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "c2c-manifest-"));
    temps.push(dir);
    const file = path.join(dir, "state", "manifest.json");
    const manifest = emptyManifest();
    manifest.imports["s1"] = { claudeSessionId: "s1", fingerprint: "abc", importedAt: "2026-01-01T00:00:00.000Z" };
    manifest.exports["cs-1"] = {
      copilotSessionId: "cs-1",
      claudeSessionId: "claude-1",
      claudePath: "/p/-data2-demo/claude-1.jsonl",
      fingerprint: "def",
      exportedAt: "2026-01-01T00:00:00.000Z",
    };
    await saveManifest(file, manifest);
    expect(await loadManifest(file)).toEqual(manifest);
  });

  it("fingerprint is stable and changes with entry content", () => {
    const a = sessionFingerprint(makeSession("hello"));
    const b = sessionFingerprint(makeSession("hello"));
    const c = sessionFingerprint(makeSession("changed"));
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });
});
