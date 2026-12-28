import { cp, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { discoverCopilotSessions } from "../../src/core/copilot/discovery";
import { readSessionStore } from "../../src/core/copilot/session-store";

const fixture = path.join(__dirname, "..", "fixtures", "copilot-basic.jsonl");
const temps: string[] = [];

afterEach(async () => {
  while (temps.length) await rm(temps.pop()!, { recursive: true, force: true });
});

async function setupUserDataDir(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "c2c-userdata-"));
  temps.push(root);
  const wsA = path.join(root, "workspaceStorage", "wsA", "GitHub.copilot-chat", "transcripts");
  const wsB = path.join(root, "workspaceStorage", "wsB", "GitHub.copilot-chat", "transcripts");
  await mkdir(wsA, { recursive: true });
  await mkdir(wsB, { recursive: true });
  await cp(fixture, path.join(wsA, "cs-1.jsonl"));
  await cp(fixture, path.join(wsB, "cs-1.jsonl"));
  const old = new Date("2020-01-01T00:00:00Z");
  await utimes(path.join(wsB, "cs-1.jsonl"), old, old);
  await writeFile(
    path.join(wsA, "cs-2.jsonl"),
    [
      JSON.stringify({ type: "session.start", data: { sessionId: "cs-2", startTime: "2026-01-03T00:00:00.000Z" } }),
      JSON.stringify({ type: "user.message", data: { content: "Only transcript", attachments: [] } }),
    ].join("\n") + "\n",
  );

  const dbDir = path.join(root, "globalStorage", "github.copilot-chat");
  await mkdir(dbDir, { recursive: true });
  const db = new DatabaseSync(path.join(dbDir, "session-store.db"));
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, repository TEXT, host_type TEXT, branch TEXT, summary TEXT, agent_name TEXT, agent_description TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, turn_index INTEGER NOT NULL, user_message TEXT, assistant_response TEXT, timestamp TEXT);
  `);
  db.prepare(
    "INSERT INTO sessions (id, cwd, summary, agent_name, updated_at) VALUES (?, ?, ?, ?, ?)",
  ).run("cs-1", "/data2/demo", "DB summary", "GitHub Copilot Chat", "2026-01-02T00:00:05.000Z");
  db.prepare(
    "INSERT INTO sessions (id, cwd, summary, agent_name, updated_at) VALUES (?, ?, ?, ?, ?)",
  ).run("cs-3", "/data2/other", "Only in DB", "GitHub Copilot Chat", "2026-01-04T00:00:00.000Z");
  db.prepare(
    "INSERT INTO turns (session_id, turn_index, user_message, assistant_response, timestamp) VALUES (?, ?, ?, ?, ?)",
  ).run("cs-3", 0, "hi from db", "hello back", "2026-01-04T00:00:01.000Z");
  db.close();
  return root;
}

describe("readSessionStore", () => {
  it("returns empty maps for a missing database", async () => {
    const data = await readSessionStore("/nonexistent/session-store.db");
    expect(data.sessions.size).toBe(0);
    expect(data.turns.size).toBe(0);
  });
});

describe("discoverCopilotSessions", () => {
  it("merges transcripts and DB rows, dedupes across workspaces", async () => {
    const root = await setupUserDataDir();
    const refs = await discoverCopilotSessions(root);
    const byId = new Map(refs.map((r) => [r.sessionId, r]));
    expect(refs).toHaveLength(3);

    const cs1 = byId.get("cs-1")!;
    expect(cs1.hasDbRow).toBe(true);
    expect(cs1.hasTranscript).toBe(true);
    expect(cs1.title).toBe("DB summary");
    expect(cs1.cwd).toBe("/data2/demo");
    expect(cs1.workspaceStorageId).toBe("wsA");

    const cs2 = byId.get("cs-2")!;
    expect(cs2.hasDbRow).toBe(false);
    expect(cs2.hasTranscript).toBe(true);
    expect(cs2.title).toBe("Only transcript");

    const cs3 = byId.get("cs-3")!;
    expect(cs3.hasDbRow).toBe(true);
    expect(cs3.hasTranscript).toBe(false);
    expect(cs3.title).toBe("Only in DB");

    expect(refs.map((r) => r.sessionId)).toEqual(["cs-3", "cs-2", "cs-1"]);
  });
});
