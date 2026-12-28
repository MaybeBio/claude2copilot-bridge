import type { CanonicalEntry, CanonicalSession, ConversionIssue } from "../model";

export interface HandoffOptions {
  maxChars: number;
  tailEntries: number;
  importedAt?: string;
}

export const HANDOFF_MARKER = "[claude2copilot handoff]";
export const HANDOFF_INSTRUCTION_TAIL = "continue with the user's next request in this chat.";

const INSTRUCTION =
  "\n## Instruction\nThis conversation was handed off from Claude Code. " +
  `Use the transcript above as context and ${HANDOFF_INSTRUCTION_TAIL}\n`;

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

function stringifyArgs(args: unknown): string {
  if (args === undefined) return "";
  if (typeof args === "string") return args;
  try {
    return JSON.stringify(args);
  } catch {
    return String(args);
  }
}

function entryToBlock(entry: CanonicalEntry): { block: string; truncated: boolean } {
  switch (entry.kind) {
    case "text":
      return { block: `### ${entry.role}\n${entry.text ?? ""}`, truncated: false };
    case "reasoning":
      return { block: `### assistant (reasoning)\n${entry.text ?? ""}`, truncated: false };
    case "tool-call": {
      const tool = entry.tool;
      const rawArgs = stringifyArgs(tool?.arguments);
      const rawResult = tool?.result ?? "";
      const args = truncate(rawArgs, 200);
      const status = tool?.success === false ? "error" : "ok";
      const result = truncate(rawResult, 500);
      return {
        block: `### tool ${tool?.name ?? "tool"}\narguments: ${args}\nresult: ${status}: ${result}`,
        truncated: rawArgs.length > 200 || rawResult.length > 500,
      };
    }
    case "tool-result": {
      const tool = entry.tool;
      const status = tool?.success === false ? "error" : "ok";
      const rawResult = tool?.result ?? "";
      return {
        block: `### tool result ${tool?.callId ?? ""}\n${status}: ${truncate(rawResult, 500)}`,
        truncated: rawResult.length > 500,
      };
    }
    default:
      return { block: `### ${entry.role} (${entry.kind})\n${entry.text ?? `[${entry.kind}]`}`, truncated: false };
  }
}

function fitBlocks(blocks: string[], budget: number): { blocks: string[]; shortened: number } {
  if (blocks.length === 0) return { blocks, shortened: 0 };
  const joined = blocks.join("\n\n");
  if (joined.length <= budget) return { blocks, shortened: 0 };
  const per = Math.max(1, Math.floor(budget / blocks.length) - 2);
  let shortened = 0;
  const fitted = blocks.map((b) => {
    const out = truncate(b, per);
    if (out !== b) shortened++;
    return out;
  });
  return { blocks: fitted, shortened };
}

export function buildHandoffPrompt(
  session: CanonicalSession,
  opts: HandoffOptions,
): { prompt: string; issues: ConversionIssue[] } {
  const issues: ConversionIssue[] = [];
  const maxChars = Math.max(1, Math.floor(opts.maxChars) || 1);
  const titleCap = Math.min(200, Math.max(8, maxChars));

  const lastAssistantText = [...session.entries]
    .reverse()
    .find((e) => e.role === "assistant" && e.kind === "text" && e.text?.trim())?.text;

  const prefix =
    `[claude2copilot handoff] source=${session.sourceSessionId} ` +
    `cwd=${session.cwd ?? "(unknown)"} title=${truncate(oneLine(session.title ?? "(untitled)"), titleCap)}\n` +
    `\n## Session\n` +
    `- source: claude\n` +
    `- session id: ${session.sourceSessionId}\n` +
    `- cwd: ${session.cwd ?? "(unknown)"}\n` +
    `- model: ${session.model ?? "(unknown)"}\n` +
    `- entries: ${session.entries.length}\n` +
    (opts.importedAt ? `- imported at: ${opts.importedAt}\n` : "") +
    `\n## Current state\n` +
    `${truncate(oneLine(lastAssistantText ?? "(no assistant message yet)"), Math.min(1500, Math.max(20, Math.floor(maxChars / 4))))}\n` +
    `\n## Transcript\n`;

  const prepared = session.entries.map(entryToBlock);
  const blocks = prepared.map((p) => p.block);
  let truncatedCount = prepared.filter((p) => p.truncated).length;
  const bodyBudget = maxChars - prefix.length - INSTRUCTION.length;

  let body: string;
  if (blocks.join("\n\n").length <= bodyBudget) {
    body = blocks.join("\n\n");
  } else if (bodyBudget <= 0) {
    body = "";
  } else {
    const tailCount = Math.max(0, Math.min(opts.tailEntries, blocks.length - 1));
    const head = blocks.length > 0 ? [blocks[0]] : [];
    const tail = tailCount > 0 ? blocks.slice(blocks.length - tailCount) : [];
    const keptCount = Math.min(blocks.length, head.length + tail.length);
    const omitted = Math.max(0, blocks.length - keptCount);
    if (omitted > 0) {
      const marker = `[... ${omitted} entries omitted to fit context budget ...]`;
      const available = Math.max(20, bodyBudget - marker.length - 4);
      const fitted = fitBlocks([...head, ...tail], available);
      truncatedCount += fitted.shortened;
      body = [fitted.blocks[0], marker, ...fitted.blocks.slice(1)].filter(Boolean).join("\n\n");
      issues.push({
        code: "context-trimmed",
        message: `${omitted} entries omitted to fit context budget`,
        count: omitted,
      });
    } else {
      const fitted = fitBlocks([...head, ...tail], bodyBudget);
      truncatedCount += fitted.shortened;
      body = fitted.blocks.join("\n\n");
    }
  }

  if (truncatedCount > 0) {
    issues.push({
      code: "entry-truncated",
      message: `${truncatedCount} entries had content truncated to fit handoff prompt`,
      count: truncatedCount,
    });
  }

  let prompt = `${prefix}${body}${INSTRUCTION}`;
  if (prompt.length > maxChars) {
    prompt = prompt.slice(0, maxChars);
    issues.push({
      code: "context-truncated-hard",
      message: "handoff prompt was hard-truncated to contextMaxChars; header/instruction content may be cut",
      count: 1,
    });
  }
  return { prompt, issues };
}

export function renderSessionMarkdown(session: CanonicalSession): string {
  const lines: string[] = [`# ${session.title ?? "Untitled session"}`, ""];
  if (session.cwd) lines.push(`- cwd: \`${session.cwd}\``);
  if (session.model) lines.push(`- model: \`${session.model}\``);
  lines.push(`- source session: \`${session.sourceSessionId}\``, "");
  for (const entry of session.entries) {
    if (entry.kind === "tool-call" || entry.kind === "tool-result") {
      const name = entry.tool?.name ?? entry.tool?.callId ?? "tool";
      lines.push(`## tool: ${name}`, "");
      if (entry.tool?.arguments !== undefined) {
        lines.push("```json", stringifyArgs(entry.tool.arguments), "```", "");
      }
      if (entry.tool?.result !== undefined) {
        lines.push("```text", entry.tool.result, "```", "");
      }
    } else {
      lines.push(`## ${entry.role}${entry.kind === "reasoning" ? " (reasoning)" : ""}`, "");
      lines.push(entry.text ?? "", "");
    }
  }
  return lines.join("\n");
}
