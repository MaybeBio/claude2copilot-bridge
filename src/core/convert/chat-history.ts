import type { CanonicalEntry, CanonicalSession } from "../model";

export function sessionMarker(sessionId: string): string {
  return `<!-- claude2copilot:session=${sessionId} -->`;
}

export function extractSessionIdFromText(text: string): string | undefined {
  const match = /<!--\s*claude2copilot:session=([^\s>]+)\s*-->/.exec(text);
  return match ? match[1] : undefined;
}

function clip(text: string, max: number, note = "_(truncated for preview; full text is kept in the model context)_"): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…\n\n${note}`;
}

function argsText(args: unknown): string {
  if (args === undefined) return "";
  if (typeof args === "string") return args;
  try {
    return JSON.stringify(args);
  } catch {
    return String(args);
  }
}

export function isCompactionSummary(text: string | undefined): boolean {
  if (!text) return false;
  const t = text.trimStart();
  return (
    t.startsWith("This session is being continued from a previous conversation") ||
    t.includes("The summary below covers the earlier portion of the conversation")
  );
}

export interface HistoryTool {
  name: string;
  status: string;
  arguments?: unknown;
  result?: string;
}

export interface HistoryTurn {
  userTexts: string[];
  assistantTexts: string[];
  reasoningTexts: string[];
  tools: HistoryTool[];
  compactionSummaries: string[];
}

/** Group canonical entries into readable user/assistant turns (tools and reasoning attached to the assistant side). */
export function buildHistoryTurns(entries: CanonicalEntry[]): HistoryTurn[] {
  const turns: HistoryTurn[] = [];
  let current: HistoryTurn | undefined;

  const startTurn = (): HistoryTurn => {
    const turn: HistoryTurn = {
      userTexts: [],
      assistantTexts: [],
      reasoningTexts: [],
      tools: [],
      compactionSummaries: [],
    };
    turns.push(turn);
    current = turn;
    return turn;
  };

  for (const entry of entries) {
    switch (entry.kind) {
      case "text": {
        const text = entry.text?.trim() ?? "";
        if (!text) break;
        if (entry.role === "user") {
          if (!current || current.assistantTexts.length || current.tools.length || current.reasoningTexts.length) {
            startTurn();
          }
          if (isCompactionSummary(text)) current!.compactionSummaries.push(text);
          else current!.userTexts.push(text);
        } else if (entry.role === "assistant") {
          if (!current) startTurn();
          current!.assistantTexts.push(text);
        }
        break;
      }
      case "reasoning": {
        const text = entry.text?.trim() ?? "";
        if (!text) break;
        if (!current) startTurn();
        current!.reasoningTexts.push(text);
        break;
      }
      case "tool-call":
      case "tool-result": {
        const tool = entry.tool;
        if (!current) startTurn();
        current!.tools.push({
          name: tool?.name ?? tool?.callId ?? "tool",
          status:
            tool?.success === false
              ? "error"
              : tool?.result !== undefined
                ? "ok"
                : entry.kind === "tool-result"
                  ? "result"
                  : "call",
          arguments: tool?.arguments,
          result: tool?.result,
        });
        break;
      }
      default:
        break;
    }
  }
  return turns;
}

function renderTurn(turn: HistoryTurn, index: number): string {
  const lines: string[] = [`#### Turn ${index + 1}`, ""];
  for (const summary of turn.compactionSummaries) {
    lines.push(
      `<details><summary>Claude compaction summary (${summary.length} chars)</summary>`,
      "",
      clip(summary, 2000),
      "",
      "</details>",
      "",
    );
  }
  if (turn.userTexts.length) {
    lines.push("**User**", "");
    for (const text of turn.userTexts) lines.push(clip(text, 3000), "");
  }
  if (turn.assistantTexts.length || turn.reasoningTexts.length || turn.tools.length) {
    lines.push("**Assistant**", "");
    for (const text of turn.assistantTexts) lines.push(clip(text, 3000), "");
    if (turn.reasoningTexts.length) {
      const total = turn.reasoningTexts.reduce((s, t) => s + t.length, 0);
      lines.push(
        `<details><summary>reasoning (${turn.reasoningTexts.length} parts, ${total} chars)</summary>`,
        "",
        clip(turn.reasoningTexts.join("\n\n"), 1500),
        "",
        "</details>",
        "",
      );
    }
    if (turn.tools.length) {
      const counts = new Map<string, number>();
      for (const t of turn.tools) counts.set(t.name, (counts.get(t.name) ?? 0) + 1);
      const names = [...counts.entries()].map(([n, c]) => (c > 1 ? `${n}×${c}` : n)).join(", ");
      lines.push(`<details><summary>tools (${turn.tools.length}): ${names}</summary>`, "");
      for (const t of turn.tools) {
        lines.push(`**${t.name}** (${t.status})`);
        if (t.arguments !== undefined) {
          lines.push("```json", clip(argsText(t.arguments), 600, "_(truncated)_"), "```");
        }
        if (t.result !== undefined) {
          lines.push("```text", clip(t.result, 800, "_(truncated)_"), "```");
        }
        lines.push("");
      }
      lines.push("</details>", "");
    }
  }
  return lines.join("\n");
}

export interface HistoryPageOptions {
  /** 1 = most recent turns, 2 = the chunk before that, and so on. */
  page?: number;
  /** Number of turns per page. */
  pageSize?: number;
}

export interface HistoryPage {
  markdown: string;
  page: number;
  totalPages: number;
  totalTurns: number;
  totalEntries: number;
}

export function renderHistoryPage(
  session: CanonicalSession,
  options: HistoryPageOptions = {},
): HistoryPage {
  const pageSize = Math.max(1, options.pageSize ?? 10);
  const turns = buildHistoryTurns(session.entries);
  const totalTurns = turns.length;
  const totalPages = Math.max(1, Math.ceil(totalTurns / pageSize));
  const requested = Math.max(1, Math.floor(options.page ?? 1));
  const page = Math.min(requested, totalPages);
  const end = totalTurns - (page - 1) * pageSize;
  const start = Math.max(0, end - pageSize);
  const slice = turns.slice(start, end);

  const lines: string[] = [];
  const title = session.title ?? session.sourceSessionId;
  lines.push(`### Resumed Claude Code session: ${title}`, "");
  if (session.cwd) lines.push(`- project: \`${session.cwd}\``);
  lines.push(
    `- session id: \`${session.sourceSessionId}\``,
    `- original model: \`${session.model ?? "(unknown)"}\``,
    `- history: ${totalTurns} turns / ${session.entries.length} entries`,
    "",
    "---",
    "",
  );
  if (totalTurns === 0) {
    lines.push("_(no displayable turns in this session)_", "");
  } else {
    if (page === 1) {
      lines.push(`_Showing the most recent ${slice.length} of ${totalTurns} turns (page 1/${totalPages})._`, "");
    } else {
      lines.push(
        `_Showing turns ${start + 1}–${end} of ${totalTurns} (older page ${page}/${totalPages}; page 1 is the most recent)._`,
        "",
      );
    }
    if (totalPages > 1) {
      lines.push(
        page < totalPages
          ? "Use `/history " + (page + 1) + "` to view earlier turns."
          : "Use `/history 1` to return to the most recent turns.",
        "",
      );
    }
    for (let i = 0; i < slice.length; i++) {
      lines.push(renderTurn(slice[i], start + i), "---", "");
    }
  }
  lines.push(
    "Model context: by default the **opening task intent plus the most recent turns** are sent as structured multi-turn messages; tool outputs are size-clipped and the oldest messages are dropped if the selected model's context window is exceeded. The note above each reply reports the actual estimate. Use `/context` to inspect, `/context last N` to change the recent-turn count, or `/context full` for all turns. Continue with `@bridge <your question>`.",
  );
  return { markdown: lines.join("\n"), page, totalPages, totalTurns, totalEntries: session.entries.length };
}

/** Convenience wrapper returning just the markdown for the newest page. */
export function renderChatHistoryMarkdown(
  session: CanonicalSession,
  options?: HistoryPageOptions,
): string {
  return renderHistoryPage(session, options).markdown;
}
