export interface CopilotSessionStoreRow {
  id: string;
  cwd?: string;
  repository?: string;
  summary?: string;
  agentName?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface CopilotTurn {
  userMessage?: string;
  assistantResponse?: string;
  timestamp?: string;
}

export interface CopilotSessionStoreData {
  sessions: Map<string, CopilotSessionStoreRow>;
  turns: Map<string, CopilotTurn[]>;
}

function emptyData(): CopilotSessionStoreData {
  return { sessions: new Map(), turns: new Map() };
}

/** Read-only access to Copilot's session-store.db; degrades to empty data when unavailable. */
export async function readSessionStore(dbPath: string): Promise<CopilotSessionStoreData> {
  const data = emptyData();
  let sqlite: typeof import("node:sqlite");
  try {
    sqlite = await import("node:sqlite");
  } catch {
    return data;
  }
  let db: import("node:sqlite").DatabaseSync;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return data;
  }
  try {
    try {
      const rows = db
        .prepare(
          "SELECT id, cwd, repository, summary, agent_name, created_at, updated_at FROM sessions",
        )
        .all() as Array<Record<string, unknown>>;
      for (const row of rows) {
        if (typeof row.id !== "string") continue;
        data.sessions.set(row.id, {
          id: row.id,
          cwd: typeof row.cwd === "string" ? row.cwd : undefined,
          repository: typeof row.repository === "string" ? row.repository : undefined,
          summary: typeof row.summary === "string" ? row.summary : undefined,
          agentName: typeof row.agent_name === "string" ? row.agent_name : undefined,
          createdAt: typeof row.created_at === "string" ? row.created_at : undefined,
          updatedAt: typeof row.updated_at === "string" ? row.updated_at : undefined,
        });
      }
    } catch {
      // sessions table missing or unreadable
    }
    try {
      const rows = db
        .prepare(
          "SELECT session_id, user_message, assistant_response, timestamp FROM turns ORDER BY session_id, turn_index",
        )
        .all() as Array<Record<string, unknown>>;
      for (const row of rows) {
        if (typeof row.session_id !== "string") continue;
        const list = data.turns.get(row.session_id) ?? [];
        list.push({
          userMessage: typeof row.user_message === "string" ? row.user_message : undefined,
          assistantResponse:
            typeof row.assistant_response === "string" ? row.assistant_response : undefined,
          timestamp: typeof row.timestamp === "string" ? row.timestamp : undefined,
        });
        data.turns.set(row.session_id, list);
      }
    } catch {
      // turns table missing or unreadable
    }
  } finally {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
  return data;
}
