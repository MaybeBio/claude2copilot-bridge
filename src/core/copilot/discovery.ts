import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import {
  sessionStoreDbPath,
  transcriptsDir,
  workspaceStorageRoot,
} from "./paths";
import { readSessionStore } from "./session-store";

export interface CopilotSessionRef {
  sessionId: string;
  transcriptPath?: string;
  workspaceStorageId?: string;
  cwd?: string;
  title?: string;
  updatedAt?: string;
  hasDbRow: boolean;
  hasTranscript: boolean;
}

interface TranscriptCandidate {
  sessionId: string;
  transcriptPath: string;
  workspaceStorageId: string;
  startTime?: string;
  mtimeMs: number;
}

async function firstLineStart(filePath: string): Promise<{ sessionId?: string; startTime?: string }> {
  try {
    const raw = await readFile(filePath, "utf8");
    const first = raw.split("\n", 1)[0];
    const row = JSON.parse(first);
    if (row?.type === "session.start" && row.data && typeof row.data === "object") {
      return {
        sessionId: typeof row.data.sessionId === "string" ? row.data.sessionId : undefined,
        startTime: typeof row.data.startTime === "string" ? row.data.startTime : undefined,
      };
    }
    return {};
  } catch {
    return {};
  }
}

async function firstUserMessage(filePath: string): Promise<string | undefined> {
  try {
    const raw = await readFile(filePath, "utf8");
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        if (row?.type === "user.message" && typeof row.data?.content === "string" && row.data.content.trim()) {
          return row.data.content;
        }
      } catch {
        // skip malformed line
      }
    }
  } catch {
    // unreadable
  }
  return undefined;
}

function truncateTitle(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > 80 ? `${clean.slice(0, 77)}...` : clean;
}

export async function discoverCopilotSessions(userDataDir: string): Promise<CopilotSessionRef[]> {
  const wsRoot = workspaceStorageRoot(userDataDir);
  let wsIds: string[] = [];
  try {
    wsIds = (await readdir(wsRoot, { withFileTypes: true }))
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch {
    wsIds = [];
  }

  const best = new Map<string, TranscriptCandidate>();
  for (const wsId of wsIds) {
    const dir = transcriptsDir(path.join(wsRoot, wsId));
    let files: string[];
    try {
      files = (await readdir(dir)).filter((f) => f.endsWith(".jsonl"));
    } catch {
      continue;
    }
    for (const file of files) {
      const full = path.join(dir, file);
      try {
        const st = await stat(full);
        const head = await firstLineStart(full);
        const sessionId = head.sessionId ?? file.replace(/\.jsonl$/, "");
        const candidate: TranscriptCandidate = {
          sessionId,
          transcriptPath: full,
          workspaceStorageId: wsId,
          startTime: head.startTime,
          mtimeMs: st.mtimeMs,
        };
        const existing = best.get(sessionId);
        if (!existing || candidate.mtimeMs > existing.mtimeMs) {
          best.set(sessionId, candidate);
        }
      } catch {
        // unreadable file
      }
    }
  }

  const store = await readSessionStore(sessionStoreDbPath(userDataDir));
  const ids = new Set<string>([...best.keys(), ...store.sessions.keys()]);
  const refs: CopilotSessionRef[] = [];

  for (const sessionId of ids) {
    const transcript = best.get(sessionId);
    const dbRow = store.sessions.get(sessionId);
    const turns = store.turns.get(sessionId);
    let title = dbRow?.summary?.trim() || undefined;
    if (!title && turns?.length) {
      const firstUser = turns.find((t) => t.userMessage?.trim())?.userMessage;
      if (firstUser) title = truncateTitle(firstUser);
    }
    if (!title && transcript) {
      const firstUser = await firstUserMessage(transcript.transcriptPath);
      if (firstUser) title = truncateTitle(firstUser);
    }
    refs.push({
      sessionId,
      transcriptPath: transcript?.transcriptPath,
      workspaceStorageId: transcript?.workspaceStorageId,
      cwd: dbRow?.cwd,
      title,
      updatedAt: dbRow?.updatedAt ?? transcript?.startTime,
      hasDbRow: Boolean(dbRow),
      hasTranscript: Boolean(transcript),
      // keep mtime for ordering in a closure-free way via updatedAt fallback
      ...(transcript && !dbRow?.updatedAt
        ? { updatedAt: transcript.startTime ?? new Date(transcript.mtimeMs).toISOString() }
        : {}),
    });
  }

  refs.sort((a, b) => {
    const ta = a.updatedAt ? Date.parse(a.updatedAt) : 0;
    const tb = b.updatedAt ? Date.parse(b.updatedAt) : 0;
    return (Number.isNaN(tb) ? 0 : tb) - (Number.isNaN(ta) ? 0 : ta);
  });
  return refs;
}
