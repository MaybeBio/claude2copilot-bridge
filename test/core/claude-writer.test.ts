import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseClaudeTranscript } from "../../src/core/claude/reader";
import { writeClaudeSession } from "../../src/core/claude/writer";
import { isPathInside } from "../../src/core/storage";
import type { CanonicalSession } from "../../src/core/model";

const temps: string[] = [];
afterEach(async () => {
  while (temps.length) await rm(temps.pop()!, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "c2c-writer-"));
  temps.push(dir);
  return dir;
}

function sampleSession(): CanonicalSession {
  return {
    source: "copilot",
    sourceSessionId: "cs-1",
    title: "Fix login",
    cwd: "/data2/demo",
    model: "gpt-x",
    entries: [
      { id: "e0", role: "user", kind: "text", text: "Fix login", timestamp: "2026-01-02T00:00:01.000Z" },
      { id: "e1", role: "assistant", kind: "text", text: "Checking", timestamp: "2026-01-02T00:00:02.000Z" },
      {
        id: "e2",
        role: "tool",
        kind: "tool-call",
        timestamp: "2026-01-02T00:00:03.000Z",
        tool: { callId: "call_1", name: "read_file", arguments: { filePath: "a.ts" }, success: true, result: "file body" },
      },
      { id: "e3", role: "assistant", kind: "text", text: "Done", timestamp: "2026-01-02T00:00:04.000Z" },
    ],
  };
}

describe("writeClaudeSession", () => {
  it("writes a resumable-looking JSONL that parses back losslessly for core fields", async () => {
    const projectsDir = await tempDir();
    const result = await writeClaudeSession(projectsDir, sampleSession());

    expect(result.path).toMatch(/\/-data2-demo\/[0-9a-f-]{36}\.jsonl$/);
    expect(isPathInside(projectsDir, result.path)).toBe(true);
    expect(result.issues).toEqual([]);

    const raw = await readFile(result.path, "utf8");
    const lines = raw.trim().split("\n").map((l) => JSON.parse(l));
    expect(lines[0]).toMatchObject({ type: "ai-title", aiTitle: "Fix login" });
    expect(lines[1]).toMatchObject({ type: "custom-title", customTitle: "Fix login" });
    for (const row of lines.filter((l) => l.type === "user" || l.type === "assistant")) {
      expect(row.uuid).toBeTruthy();
      expect(row.sessionId).toBe(result.sessionId);
      expect(row.cwd).toBe("/data2/demo");
      expect(row.timestamp).toBeTruthy();
      expect("parentUuid" in row).toBe(true);
    }
    const assistantRows = lines.filter((l) => l.type === "assistant");
    expect(assistantRows.length).toBeGreaterThan(0);
    for (const row of assistantRows) {
      expect(row.message.role).toBe("assistant");
      expect(row.message.model).toBe("gpt-x");
    }

    const { session } = await parseClaudeTranscript(result.path);
    expect(session.title).toBe("Fix login");
    expect(session.cwd).toBe("/data2/demo");
    expect(session.entries.map((e) => [e.role, e.kind, e.text])).toEqual([
      ["user", "text", "Fix login"],
      ["assistant", "text", "Checking"],
      ["tool", "tool-call", undefined],
      ["assistant", "text", "Done"],
    ]);
    const tool = session.entries.find((e) => e.kind === "tool-call")!;
    expect(tool.tool).toMatchObject({
      callId: "call_1",
      name: "read_file",
      arguments: { filePath: "a.ts" },
      success: true,
      result: "file body",
    });
  });

  it("refuses to overwrite an existing session file unless overwrite is set", async () => {
    const projectsDir = await tempDir();
    const first = await writeClaudeSession(projectsDir, sampleSession(), { newSessionId: "fixed-id" });
    const before = await readFile(first.path, "utf8");
    await expect(
      writeClaudeSession(projectsDir, sampleSession(), { newSessionId: "fixed-id" }),
    ).rejects.toThrow();
    expect(await readFile(first.path, "utf8")).toBe(before);
    await writeClaudeSession(projectsDir, sampleSession(), { newSessionId: "fixed-id", overwrite: true });
    const rewritten = await readFile(first.path, "utf8");
    expect(rewritten).toContain("Fix login");
    expect((await parseClaudeTranscript(first.path)).session.entries.length).toBe(4);
  });

  it("rejects missing cwd and path-traversal session ids", async () => {
    const projectsDir = await tempDir();
    await expect(
      writeClaudeSession(projectsDir, { ...sampleSession(), cwd: undefined }),
    ).rejects.toThrow("cwd is required");
    await expect(
      writeClaudeSession(projectsDir, sampleSession(), { newSessionId: "../evil" }),
    ).rejects.toThrow("invalid session id");
  });

  it("refuses to write a session with no user or assistant rows", async () => {
    const projectsDir = await tempDir();
    await expect(
      writeClaudeSession(projectsDir, { ...sampleSession(), entries: [] }),
    ).rejects.toThrow("empty-session");
    await expect(
      writeClaudeSession(projectsDir, {
        ...sampleSession(),
        entries: [{ id: "e0", role: "user", kind: "attachment", text: "[image]" }],
      }),
    ).rejects.toThrow("empty-session");
  });
});
