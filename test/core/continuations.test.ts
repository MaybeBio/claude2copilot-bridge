import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  continuationPath,
  loadContinuation,
  saveContinuation,
} from "../../src/core/sync/continuations";

const temps: string[] = [];
afterEach(async () => {
  while (temps.length) await rm(temps.pop()!, { recursive: true, force: true });
});

describe("continuations", () => {
  it("round-trips appended entries and returns undefined for missing records", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "c2c-cont-"));
    temps.push(dir);
    expect(await loadContinuation(dir, "../evil/id")).toBeUndefined();
    expect(continuationPath(dir, "../evil/id")).toContain(path.join(dir, "continuations"));

    const record = {
      sessionId: "sess-1",
      title: "Fix login",
      cwd: "/data2/demo",
      model: "gpt-x",
      entries: [{ id: "e0", role: "user" as const, kind: "text" as const, text: "continue" }],
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    await saveContinuation(dir, record);
    expect(await loadContinuation(dir, "sess-1")).toEqual(record);
  });
});
