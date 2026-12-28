import { mkdir, mkdtemp, rm, cp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { planClaudeExport, readCopilotSessionForExport } from "../../src/core/convert/copilot-export";
import { emptyManifest, type Manifest } from "../../src/core/sync/manifest";
import type { CopilotSessionRef } from "../../src/core/copilot/discovery";
import type { ConversionIssue } from "../../src/core/model";
import { buildCopilotTree } from "../../src/extension/views/tree-model";

const fixture = path.join(__dirname, "..", "fixtures", "copilot-basic.jsonl");
const temps: string[] = [];

afterEach(async () => {
  while (temps.length) await rm(temps.pop()!, { recursive: true, force: true });
});

function ref(partial: Partial<CopilotSessionRef> & { sessionId: string }): CopilotSessionRef {
  return { hasDbRow: false, hasTranscript: false, ...partial };
}

describe("buildCopilotTree", () => {
  it("groups by workspace storage, dedupes and sorts newest first", () => {
    const groups = buildCopilotTree([
      ref({ sessionId: "a", workspaceStorageId: "ws1", updatedAt: "2026-01-01T00:00:00.000Z", hasTranscript: true }),
      ref({ sessionId: "b", workspaceStorageId: "ws2", updatedAt: "2026-01-03T00:00:00.000Z", hasDbRow: true }),
      ref({ sessionId: "c", workspaceStorageId: "ws1", updatedAt: "2026-01-02T00:00:00.000Z", hasTranscript: true }),
      ref({ sessionId: "a", workspaceStorageId: "ws1", updatedAt: "2026-01-04T00:00:00.000Z", hasTranscript: true }),
    ]);
    expect(groups.map((g) => g.storageId)).toEqual(["ws2", "ws1"]);
    expect(groups[1].sessions.map((s) => s.sessionId)).toEqual(["c", "a"]);
  });
});

describe("readCopilotSessionForExport", () => {
  it("parses a transcript-backed session", async () => {
    const issues: ConversionIssue[] = [];
    const session = await readCopilotSessionForExport(
      ref({ sessionId: "cs-1", transcriptPath: fixture, cwd: "/data2/demo", title: "Fix login", hasTranscript: true }),
      "/nonexistent/User",
      issues,
    );
    expect(session?.title).toBe("Fix login");
    expect(session?.cwd).toBe("/data2/demo");
    expect(session?.entries.length).toBe(5);
    expect(issues.some((i) => i.code === "context-trimmed")).toBe(false);
  });

  it("falls back to session-store turns and marks it lossy", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "c2c-export-"));
    temps.push(root);
    const dbDir = path.join(root, "globalStorage", "github.copilot-chat");
    await mkdir(dbDir, { recursive: true });
    const db = new DatabaseSync(path.join(dbDir, "session-store.db"));
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, summary TEXT, updated_at TEXT);
      CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, turn_index INTEGER, user_message TEXT, assistant_response TEXT, timestamp TEXT);
    `);
    db.prepare("INSERT INTO sessions (id, cwd, summary, updated_at) VALUES (?, ?, ?, ?)").run(
      "cs-db",
      "/data2/demo",
      "DB only",
      "2026-01-05T00:00:00.000Z",
    );
    db.prepare(
      "INSERT INTO turns (session_id, turn_index, user_message, assistant_response, timestamp) VALUES (?, ?, ?, ?, ?)",
    ).run("cs-db", 0, "hi from db", "hello back", "2026-01-05T00:00:01.000Z");
    db.close();

    const issues: ConversionIssue[] = [];
    const session = await readCopilotSessionForExport(
      ref({ sessionId: "cs-db", cwd: "/data2/demo", title: "DB only", hasDbRow: true }),
      root,
      issues,
    );
    expect(session?.entries.map((e) => [e.role, e.kind, e.text])).toEqual([
      ["user", "text", "hi from db"],
      ["assistant", "text", "hello back"],
    ]);
    expect(issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "db-fallback-lossy", count: 1 })]),
    );
  });

  it("returns undefined for a transcript with no user/assistant entries", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "c2c-empty-"));
    temps.push(dir);
    const file = path.join(dir, "empty.jsonl");
    await writeFile(
      file,
      JSON.stringify({ type: "session.start", data: { sessionId: "cs-empty", startTime: "2026-01-01T00:00:00.000Z" } }) + "\n",
    );
    const issues: ConversionIssue[] = [];
    const session = await readCopilotSessionForExport(
      ref({ sessionId: "cs-empty", transcriptPath: file, hasTranscript: true }),
      "/nonexistent/User",
      issues,
    );
    expect(session).toBeUndefined();
  });

  it("returns undefined when neither transcript nor DB turns exist", async () => {
    const issues: ConversionIssue[] = [];
    const session = await readCopilotSessionForExport(
      ref({ sessionId: "ghost", hasDbRow: true }),
      "/nonexistent/User",
      issues,
    );
    expect(session).toBeUndefined();
  });
});

describe("planClaudeExport", () => {
  const baseManifest = (): Manifest => {
    const m = emptyManifest();
    m.exports["cs-1"] = {
      copilotSessionId: "cs-1",
      claudeSessionId: "claude-uuid",
      claudePath: "/p/-data2-demo/claude-uuid.jsonl",
      fingerprint: "fp",
      exportedAt: "2026-01-01T00:00:00.000Z",
    };
    return m;
  };

  it("plans a fresh export when no record exists", () => {
    expect(planClaudeExport(emptyManifest(), "cs-1", false)).toEqual({ overwrite: false, backup: false });
  });

  it("reuses the recorded session id and backs up when the file exists", () => {
    expect(planClaudeExport(baseManifest(), "cs-1", true)).toEqual({
      reuseSessionId: "claude-uuid",
      overwrite: true,
      backup: true,
    });
  });

  it("plans a fresh export when the recorded file was deleted", () => {
    expect(planClaudeExport(baseManifest(), "cs-1", false)).toEqual({ overwrite: false, backup: false });
  });
});
