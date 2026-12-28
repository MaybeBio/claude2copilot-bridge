import type { CopilotSessionRef } from "../copilot/discovery";
import { sessionStoreDbPath } from "../copilot/paths";
import { readSessionStore } from "../copilot/session-store";
import { parseCopilotTranscript } from "../copilot/transcript-reader";
import type { CanonicalEntry, CanonicalSession, ConversionIssue } from "../model";
import type { Manifest } from "../sync/manifest";

export async function readCopilotSessionForExport(
  ref: CopilotSessionRef,
  userDataDir: string,
  issues: ConversionIssue[],
): Promise<CanonicalSession | undefined> {
  if (ref.transcriptPath) {
    const parsed = await parseCopilotTranscript(ref.transcriptPath);
    issues.push(...parsed.issues);
    if (parsed.session.entries.length === 0) {
      issues.push({
        code: "empty-session",
        message: "transcript contains no user/assistant entries to export",
        count: 1,
      });
      return undefined;
    }
    return {
      ...parsed.session,
      cwd: parsed.session.cwd ?? ref.cwd,
      title: parsed.session.title ?? ref.title,
    };
  }
  if (!ref.hasDbRow) return undefined;

  const store = await readSessionStore(sessionStoreDbPath(userDataDir));
  const turns = store.turns.get(ref.sessionId) ?? [];
  if (turns.length === 0) return undefined;

  const entries: CanonicalEntry[] = [];
  const push = (entry: Omit<CanonicalEntry, "id">): void => {
    entries.push({ ...entry, id: `e${entries.length}` });
  };
  for (const turn of turns) {
    if (turn.userMessage?.trim()) {
      push({ role: "user", kind: "text", text: turn.userMessage.trim(), timestamp: turn.timestamp });
    }
    if (turn.assistantResponse?.trim()) {
      push({ role: "assistant", kind: "text", text: turn.assistantResponse.trim(), timestamp: turn.timestamp });
    }
  }
  issues.push({
    code: "db-fallback-lossy",
    message: "transcript missing; rebuilt from session-store.db turns (tool calls and reasoning lost)",
    count: 1,
  });
  return {
    source: "copilot",
    sourceSessionId: ref.sessionId,
    title: ref.title,
    cwd: ref.cwd,
    updatedAt: ref.updatedAt,
    entries,
  };
}

export interface ClaudeExportPlan {
  reuseSessionId?: string;
  overwrite: boolean;
  backup: boolean;
}

export function planClaudeExport(
  manifest: Manifest,
  copilotSessionId: string,
  existingFileExists: boolean,
): ClaudeExportPlan {
  const record = manifest.exports[copilotSessionId];
  if (record && existingFileExists) {
    return { reuseSessionId: record.claudeSessionId, overwrite: true, backup: true };
  }
  return { overwrite: false, backup: false };
}
