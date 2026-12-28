import path from "node:path";
import type { CanonicalEntry } from "../model";
import { readJsonFile, writeJsonFileAtomic } from "../storage";

export interface ContinuationRecord {
  sessionId: string;
  title?: string;
  cwd?: string;
  model?: string;
  tailTurns?: number;
  savedClaudeSessionId?: string;
  savedTitle?: string;
  attachedFiles?: string[];
  lastHandoffAt?: string;
  entries: CanonicalEntry[];
  updatedAt: string;
}

function safeName(sessionId: string): string {
  return sessionId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) || "session";
}

export function continuationPath(storageDir: string, sessionId: string): string {
  return path.join(storageDir, "continuations", `${safeName(sessionId)}.json`);
}

export async function loadContinuation(
  storageDir: string,
  sessionId: string,
): Promise<ContinuationRecord | undefined> {
  const raw = await readJsonFile<unknown>(continuationPath(storageDir, sessionId), undefined);
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Partial<ContinuationRecord>;
  if (!Array.isArray(record.entries)) return undefined;
  return {
    sessionId: typeof record.sessionId === "string" ? record.sessionId : sessionId,
    title: typeof record.title === "string" ? record.title : undefined,
    cwd: typeof record.cwd === "string" ? record.cwd : undefined,
    model: typeof record.model === "string" ? record.model : undefined,
    tailTurns: typeof record.tailTurns === "number" ? record.tailTurns : undefined,
    savedClaudeSessionId:
      typeof record.savedClaudeSessionId === "string" ? record.savedClaudeSessionId : undefined,
    savedTitle: typeof record.savedTitle === "string" ? record.savedTitle : undefined,
    lastHandoffAt: typeof record.lastHandoffAt === "string" ? record.lastHandoffAt : undefined,
    attachedFiles: Array.isArray(record.attachedFiles)
      ? record.attachedFiles.filter((p): p is string => typeof p === "string")
      : undefined,
    entries: record.entries as CanonicalEntry[],
    updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : new Date().toISOString(),
  };
}

export async function saveContinuation(
  storageDir: string,
  record: ContinuationRecord,
): Promise<void> {
  await writeJsonFileAtomic(continuationPath(storageDir, record.sessionId), record);
}
