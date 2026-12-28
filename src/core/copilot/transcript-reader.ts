import { readFile } from "node:fs/promises";
import path from "node:path";
import type {
  CanonicalEntry,
  CanonicalSession,
  ConversionIssue,
} from "../model";
import { mergeIssues } from "../model";

export interface CopilotTranscriptMeta {
  sessionId: string;
  startTime?: string;
  copilotVersion?: string;
  vscodeVersion?: string;
}

function parseArguments(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function resultText(result: unknown): string {
  if (result == null) return "";
  const content = typeof result === "object" && result !== null ? (result as any).content : result;
  if (typeof content === "string") return content;
  if (content == null) return "";
  return JSON.stringify(content);
}

export async function parseCopilotTranscript(
  filePath: string,
): Promise<{
  session: CanonicalSession;
  issues: ConversionIssue[];
  meta: CopilotTranscriptMeta;
}> {
  const raw = await readFile(filePath, "utf8");
  const lines = raw.split("\n");

  const entries: CanonicalEntry[] = [];
  const toolCallsById = new Map<string, CanonicalEntry>();
  let sessionIdFromRow: string | undefined;
  let startTime: string | undefined;
  let copilotVersion: string | undefined;
  let vscodeVersion: string | undefined;
  let updatedAt: string | undefined;

  let invalidJson = 0;
  let attachmentsDropped = 0;
  let unknownEvents = 0;
  let unknownEventType: string | undefined;
  let unpairedResults = 0;
  let orphanToolStarts = 0;

  const pushEntry = (entry: Omit<CanonicalEntry, "id">): CanonicalEntry => {
    const full: CanonicalEntry = { ...entry, id: `e${entries.length}` };
    entries.push(full);
    return full;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let row: any;
    try {
      row = JSON.parse(trimmed);
    } catch {
      invalidJson++;
      continue;
    }
    if (!row || typeof row !== "object") continue;
    const type = typeof row.type === "string" ? row.type : "unknown";
    const data = row.data && typeof row.data === "object" ? row.data : {};
    const timestamp: string | undefined =
      typeof row.timestamp === "string" ? row.timestamp : undefined;
    if (timestamp) updatedAt = timestamp;

    switch (type) {
      case "session.start": {
        if (typeof data.sessionId === "string") sessionIdFromRow = data.sessionId;
        if (typeof data.startTime === "string") startTime = data.startTime;
        if (typeof data.copilotVersion === "string") copilotVersion = data.copilotVersion;
        if (typeof data.vscodeVersion === "string") vscodeVersion = data.vscodeVersion;
        break;
      }
      case "user.message": {
        const text = typeof data.content === "string" ? data.content.trim() : "";
        const attachments = Array.isArray(data.attachments) ? data.attachments : [];
        if (attachments.length > 0) attachmentsDropped += attachments.length;
        if (text) pushEntry({ role: "user", kind: "text", text, timestamp });
        break;
      }
      case "assistant.message": {
        if (typeof data.reasoningText === "string" && data.reasoningText.trim()) {
          pushEntry({ role: "assistant", kind: "reasoning", text: data.reasoningText.trim(), timestamp });
        }
        if (typeof data.content === "string" && data.content.trim()) {
          pushEntry({ role: "assistant", kind: "text", text: data.content.trim(), timestamp });
        }
        const toolRequests = Array.isArray(data.toolRequests) ? data.toolRequests : [];
        for (const req of toolRequests) {
          if (!req || typeof req !== "object") continue;
          const callId = typeof req.toolCallId === "string" ? req.toolCallId : "";
          const name = typeof req.name === "string" ? req.name : undefined;
          const entry = pushEntry({
            role: "tool",
            kind: "tool-call",
            timestamp,
            tool: { callId, name, arguments: parseArguments(req.arguments) },
          });
          if (callId) toolCallsById.set(callId, entry);
        }
        break;
      }
      case "tool.execution_start": {
        const callId = typeof data.toolCallId === "string" ? data.toolCallId : "";
        if (!callId) break;
        let call = toolCallsById.get(callId);
        if (!call) {
          orphanToolStarts++;
          call = pushEntry({
            role: "tool",
            kind: "tool-call",
            timestamp,
            tool: { callId },
          });
          toolCallsById.set(callId, call);
        }
        if (call.tool) {
          if (typeof data.toolName === "string") call.tool.name = data.toolName;
          if (data.arguments !== undefined && call.tool.arguments === undefined) {
            call.tool.arguments = parseArguments(data.arguments);
          }
        }
        break;
      }
      case "tool.execution_complete": {
        const callId = typeof data.toolCallId === "string" ? data.toolCallId : "";
        const success = data.success !== false;
        const result = resultText(data.result);
        const call = callId ? toolCallsById.get(callId) : undefined;
        if (call && call.tool) {
          call.tool.success = success;
          call.tool.result = result;
        } else {
          unpairedResults++;
          pushEntry({
            role: "tool",
            kind: "tool-result",
            timestamp,
            tool: { callId, success, result },
          });
        }
        break;
      }
      case "assistant.turn_start":
      case "assistant.turn_end":
        break;
      default: {
        unknownEvents++;
        unknownEventType ??= type;
      }
    }
  }

  const issues: ConversionIssue[] = [];
  if (invalidJson > 0) {
    issues.push({ code: "invalid-json-row", message: `${invalidJson} invalid JSON rows skipped`, count: invalidJson });
  }
  if (attachmentsDropped > 0) {
    issues.push({ code: "attachments-dropped", message: `${attachmentsDropped} user attachments dropped`, count: attachmentsDropped });
  }
  if (unknownEvents > 0) {
    issues.push({
      code: "unknown-event",
      message: `${unknownEvents} unknown events ignored (e.g. ${unknownEventType})`,
      count: unknownEvents,
    });
  }
  if (unpairedResults > 0) {
    issues.push({ code: "tool-result-unpaired", message: `${unpairedResults} tool results had no matching call`, count: unpairedResults });
  }
  if (orphanToolStarts > 0) {
    issues.push({ code: "tool-call-unpaired", message: `${orphanToolStarts} tool starts had no matching assistant tool request`, count: orphanToolStarts });
  }

  const stem = path.basename(filePath).replace(/\.jsonl$/, "");
  const meta: CopilotTranscriptMeta = {
    sessionId: sessionIdFromRow ?? stem,
    startTime,
    copilotVersion,
    vscodeVersion,
  };
  const session: CanonicalSession = {
    source: "copilot",
    sourceSessionId: meta.sessionId,
    createdAt: startTime,
    updatedAt,
    entries,
  };
  return { session, issues: mergeIssues(issues), meta };
}
