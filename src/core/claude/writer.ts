import { access, mkdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { CanonicalSession, ConversionIssue } from "../model";
import { writeFileAtomic } from "../storage";
import { claudeSessionPath } from "./paths";

export interface WriteClaudeOptions {
  newSessionId?: string;
  overwrite?: boolean;
}

export interface WriteClaudeResult {
  path: string;
  sessionId: string;
  issues: ConversionIssue[];
}

async function exists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

export async function writeClaudeSession(
  projectsDir: string,
  session: CanonicalSession,
  options: WriteClaudeOptions = {},
): Promise<WriteClaudeResult> {
  if (!session.cwd || !session.cwd.trim()) {
    throw new Error("cwd is required");
  }
  const sessionId = options.newSessionId ?? randomUUID();
  const target = claudeSessionPath(projectsDir, session.cwd, sessionId);
  if (!options.overwrite && (await exists(target))) {
    throw new Error(`session file already exists: ${target}`);
  }

  const issues: ConversionIssue[] = [];
  let skipped = 0;
  const now = new Date().toISOString();
  const rows: Record<string, unknown>[] = [];
  const firstEntryTime = session.entries.find((e) => e.timestamp)?.timestamp;
  const baseTime = session.createdAt ?? firstEntryTime ?? now;
  const parsedBase = Date.parse(baseTime);
  let clock = Number.isNaN(parsedBase) ? Date.parse(now) : parsedBase;
  const nextTimestamp = (given?: string): string => {
    if (given) {
      const parsed = Date.parse(given);
      if (!Number.isNaN(parsed)) {
        clock = Math.max(clock, parsed);
        return given;
      }
    }
    clock += 1;
    return new Date(clock).toISOString();
  };

  if (session.title) {
    rows.push({ type: "ai-title", aiTitle: session.title, sessionId });
    rows.push({ type: "custom-title", customTitle: session.title, sessionId });
    rows.push({ type: "agent-name", agentName: session.title, sessionId });
  }

  let parentUuid: string | null = null;
  const model = session.model ?? "claude";

  const pushUser = (timestamp: string, content: unknown): void => {
    const prev = parentUuid;
    const uuid = randomUUID();
    rows.push({
      parentUuid: prev,
      isSidechain: false,
      type: "user",
      uuid,
      timestamp,
      cwd: session.cwd,
      sessionId,
      message: { role: "user", content },
    });
    parentUuid = uuid;
  };

  const pushAssistant = (timestamp: string, content: unknown): void => {
    const prev = parentUuid;
    const uuid = randomUUID();
    rows.push({
      parentUuid: prev,
      isSidechain: false,
      type: "assistant",
      uuid,
      timestamp,
      cwd: session.cwd,
      sessionId,
      message: {
        id: `msg_${uuid}`,
        type: "message",
        role: "assistant",
        model,
        content,
        stop_reason: "end_turn",
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    });
    parentUuid = uuid;
  };

  for (const entry of session.entries) {
    switch (entry.kind) {
      case "text": {
        const text = entry.text ?? "";
        if (!text) break;
        const ts = nextTimestamp(entry.timestamp);
        if (entry.role === "assistant") pushAssistant(ts, [{ type: "text", text }]);
        else pushUser(ts, text);
        break;
      }
      case "reasoning": {
        const text = entry.text ?? "";
        if (!text) break;
        pushAssistant(nextTimestamp(entry.timestamp), [{ type: "thinking", thinking: text }]);
        break;
      }
      case "tool-call": {
        const tool = entry.tool;
        if (!tool || !tool.callId) {
          skipped++;
          break;
        }
        const ts = nextTimestamp(entry.timestamp);
        pushAssistant(ts, [
          {
            type: "tool_use",
            id: tool.callId,
            name: tool.name ?? "tool",
            input: tool.arguments ?? {},
          },
        ]);
        if (tool.result !== undefined || tool.success !== undefined) {
          pushUser(nextTimestamp(), [
            {
              type: "tool_result",
              tool_use_id: tool.callId,
              content: tool.result ?? "",
              is_error: tool.success === false,
            },
          ]);
        }
        break;
      }
      case "tool-result": {
        const tool = entry.tool;
        if (!tool || !tool.callId) {
          skipped++;
          break;
        }
        pushUser(nextTimestamp(entry.timestamp), [
          {
            type: "tool_result",
            tool_use_id: tool.callId,
            content: tool.result ?? "",
            is_error: tool.success === false,
          },
        ]);
        break;
      }
      default:
        skipped++;
    }
  }

  if (skipped > 0) {
    issues.push({
      code: "entry-skipped",
      message: `${skipped} entries of unsupported kind skipped when writing Claude transcript`,
      count: skipped,
    });
  }
  const messageRows = rows.filter((r) => r.type === "user" || r.type === "assistant").length;
  if (messageRows === 0) {
    throw new Error("empty-session: no user or assistant entries to write");
  }

  await mkdir(path.dirname(target), { recursive: true });
  const content = `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`;
  await writeFileAtomic(target, content);
  return { path: target, sessionId, issues };
}
