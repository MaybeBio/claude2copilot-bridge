import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type {
  CanonicalEntry,
  CanonicalSession,
  ConversionIssue,
} from "../model";
import { mergeIssues } from "../model";

export interface ClaudeSessionRef {
  sessionId: string;
  path: string;
  projectSlug: string;
  cwd?: string;
  title?: string;
  updatedAt?: string;
  mtimeMs: number;
  size: number;
}

const INJECTED_PREFIXES = [
  "<system-reminder>",
  "<local-command-",
  "<command-name>",
  "<command-message>",
  "<command-args>",
];

function isInjected(text: string): boolean {
  const t = text.trim();
  return INJECTED_PREFIXES.some((p) => t.startsWith(p));
}

function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (typeof block === "string") parts.push(block);
      else if (block && typeof block === "object" && typeof (block as any).text === "string") {
        parts.push((block as any).text);
      }
    }
    return parts.join("\n");
  }
  if (content == null) return "";
  return typeof content === "object" ? JSON.stringify(content) : String(content);
}

export async function parseClaudeTranscript(
  filePath: string,
): Promise<{ session: CanonicalSession; issues: ConversionIssue[] }> {
  const raw = await readFile(filePath, "utf8");
  const lines = raw.split("\n");

  const issues: ConversionIssue[] = [];
  const entries: CanonicalEntry[] = [];
  let cwd: string | undefined;
  let customTitle: string | undefined;
  let agentName: string | undefined;
  let aiTitle: string | undefined;
  let summaryTitle: string | undefined;
  let model: string | undefined;
  let createdAt: string | undefined;
  let updatedAt: string | undefined;
  let sessionIdFromRow: string | undefined;

  let invalidJson = 0;
  let injectedSkipped = 0;
  let attachmentPlaceholders = 0;
  let unknownBlocks = 0;
  let unpairedResults = 0;
  let sidechainSkipped = 0;

  const seenUuids = new Set<string>();
  const toolCallsById = new Map<string, CanonicalEntry>();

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

    const timestamp: string | undefined =
      typeof row.timestamp === "string" ? row.timestamp : undefined;
    if (timestamp) {
      createdAt ??= timestamp;
      updatedAt = timestamp;
    }
    if (!cwd && typeof row.cwd === "string" && row.cwd) cwd = row.cwd;
    if (!sessionIdFromRow && typeof row.sessionId === "string" && row.sessionId) {
      sessionIdFromRow = row.sessionId;
    }

    if (row.type === "custom-title") {
      if (typeof row.customTitle === "string" && row.customTitle.trim()) customTitle = row.customTitle.trim();
      continue;
    }
    if (row.type === "agent-name") {
      if (typeof row.agentName === "string" && row.agentName.trim()) agentName = row.agentName.trim();
      continue;
    }
    if (row.type === "ai-title") {
      const t = typeof row.aiTitle === "string" ? row.aiTitle : row.title;
      if (typeof t === "string" && t.trim()) aiTitle = t.trim();
      continue;
    }
    if (row.type === "summary") {
      if (!summaryTitle && typeof row.summary === "string" && row.summary.trim()) summaryTitle = row.summary.trim();
      continue;
    }
    if (row.isSidechain === true) {
      sidechainSkipped++;
      continue;
    }
    if (row.type !== "user" && row.type !== "assistant") continue;

    if (typeof row.uuid === "string" && row.uuid) {
      if (seenUuids.has(row.uuid)) continue;
      seenUuids.add(row.uuid);
    }

    const message = row.message ?? {};
    const role = row.type as "user" | "assistant";
    if (role === "assistant" && !model && typeof message.model === "string" && message.model) {
      model = message.model;
    }

    const content = message.content;
    if (typeof content === "string" || content == null) {
      const text = contentToText(content).trim();
      if (!text) continue;
      if (role === "user" && (row.isMeta === true || isInjected(text))) {
        injectedSkipped++;
        continue;
      }
      pushEntry({ role, kind: "text", text, timestamp });
      continue;
    }

    if (!Array.isArray(content)) continue;

    let rowInjected = row.isMeta === true;
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const b = block as any;
      switch (b.type) {
        case "text": {
          const text = typeof b.text === "string" ? b.text.trim() : "";
          if (!text) break;
          if (role === "user" && (rowInjected || isInjected(text))) {
            injectedSkipped++;
            rowInjected = false;
            break;
          }
          pushEntry({ role, kind: "text", text, timestamp });
          break;
        }
        case "thinking": {
          const text = typeof b.thinking === "string" ? b.thinking.trim() : "";
          if (text) pushEntry({ role: "assistant", kind: "reasoning", text, timestamp });
          break;
        }
        case "tool_use": {
          if (typeof b.id !== "string" || !b.id) break;
          const entry = pushEntry({
            role: "tool",
            kind: "tool-call",
            timestamp,
            tool: {
              callId: b.id,
              name: typeof b.name === "string" ? b.name : undefined,
              arguments: b.input,
            },
          });
          toolCallsById.set(b.id, entry);
          break;
        }
        case "tool_result": {
          const callId = typeof b.tool_use_id === "string" ? b.tool_use_id : "";
          const result = contentToText(b.content);
          const success = b.is_error !== true;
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
        case "image":
        case "document": {
          attachmentPlaceholders++;
          pushEntry({ role, kind: "attachment", text: `[${b.type}]`, timestamp });
          break;
        }
        default: {
          unknownBlocks++;
          pushEntry({ role, kind: "unknown", text: `[${String(b.type ?? "unknown")}]`, timestamp });
        }
      }
    }
  }

  if (invalidJson > 0) {
    issues.push({
      code: "invalid-json-row",
      message: `${invalidJson} invalid JSON rows skipped`,
      count: invalidJson,
    });
  }
  if (injectedSkipped > 0) {
    issues.push({
      code: "injected-message-skipped",
      message: `${injectedSkipped} injected user messages skipped`,
      count: injectedSkipped,
    });
  }
  if (attachmentPlaceholders > 0) {
    issues.push({
      code: "attachment-placeholder",
      message: `${attachmentPlaceholders} images/documents replaced with placeholders`,
      count: attachmentPlaceholders,
    });
  }
  if (unknownBlocks > 0) {
    issues.push({
      code: "unknown-block",
      message: `${unknownBlocks} unknown content blocks`,
      count: unknownBlocks,
    });
  }
  if (unpairedResults > 0) {
    issues.push({
      code: "tool-result-unpaired",
      message: `${unpairedResults} tool results had no matching tool call`,
      count: unpairedResults,
    });
  }

  let firstUserText: string | undefined;
  for (const entry of entries) {
    if (entry.role === "user" && entry.kind === "text" && entry.text?.trim()) {
      firstUserText = entry.text;
      break;
    }
  }
  const fallbackTitle = firstUserText
    ? (() => {
        const clean = firstUserText.replace(/\s+/g, " ").trim();
        return clean.length > 80 ? `${clean.slice(0, 77)}...` : clean;
      })()
    : undefined;
  const title = customTitle || agentName || aiTitle || summaryTitle || fallbackTitle;

  const stem = path.basename(filePath).replace(/\.jsonl$/, "");
  const session: CanonicalSession = {
    source: "claude",
    sourceSessionId: sessionIdFromRow ?? stem,
    title,
    cwd,
    createdAt,
    updatedAt,
    model,
    entries,
  };
  return { session, issues: mergeIssues(issues) };
}

export async function discoverClaudeSessions(projectsDir: string): Promise<ClaudeSessionRef[]> {
  let projectDirs: string[];
  try {
    projectDirs = (await readdir(projectsDir, { withFileTypes: true }))
      .filter((e) => e.isDirectory() && e.name !== "memory")
      .map((e) => e.name);
  } catch {
    return [];
  }

  const refs: ClaudeSessionRef[] = [];
  for (const slug of projectDirs) {
    const dir = path.join(projectsDir, slug);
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
        const { session } = await parseClaudeTranscript(full);
        // Skip metadata-only transcripts (e.g. a session that only recorded
        // Startup hooks / a cancelled /resume and has no conversation content).
        if (session.entries.length === 0) continue;
        refs.push({
          sessionId: session.sourceSessionId,
          path: full,
          projectSlug: slug,
          cwd: session.cwd,
          title: session.title,
          updatedAt: session.updatedAt,
          mtimeMs: st.mtimeMs,
          size: st.size,
        });
      } catch {
        // unreadable file: skip
      }
    }
  }

  refs.sort((a, b) => {
    const ta = a.updatedAt ? Date.parse(a.updatedAt) : a.mtimeMs;
    const tb = b.updatedAt ? Date.parse(b.updatedAt) : b.mtimeMs;
    return (Number.isNaN(tb) ? 0 : tb) - (Number.isNaN(ta) ? 0 : ta);
  });
  return refs;
}
