import type { CanonicalEntry } from "../model";
import { entriesToLmMessages, fitLmMessages, type LmMessage } from "./lm-messages";

export const DEFAULT_TAIL_TURNS = 10;
export const TOOL_ARGS_CLIP = 400;
export const TOOL_RESULT_CLIP = 1200;

export interface ContextSelection {
  entries: CanonicalEntry[];
  totalUserTurns: number;
  includedUserTurns: number;
  omittedEntries: number;
}

/**
 * Select entries for a small-model context: keep the opening task intent (the first
 * user turn) plus the most recent `tailTurns` user turns. tailTurns <= 0 means all.
 */
export function selectEntriesForContext(
  entries: CanonicalEntry[],
  tailTurns: number,
): ContextSelection {
  const userIdx: number[] = [];
  entries.forEach((entry, index) => {
    if (entry.role === "user" && entry.kind === "text" && entry.text?.trim()) userIdx.push(index);
  });
  const totalUserTurns = userIdx.length;
  if (tailTurns <= 0 || totalUserTurns <= tailTurns + 1) {
    return { entries, totalUserTurns, includedUserTurns: totalUserTurns, omittedEntries: 0 };
  }
  const firstStart = userIdx[0];
  const firstEnd = userIdx[1] ?? entries.length;
  const recentStart = userIdx[userIdx.length - tailTurns];
  const head = entries.slice(firstStart, firstEnd);
  const tail = entries.slice(recentStart);
  const selected = [...head, ...tail];
  return {
    entries: selected,
    totalUserTurns,
    includedUserTurns: tailTurns + 1,
    omittedEntries: entries.length - selected.length,
  };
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

function countClippedToolEntries(entries: CanonicalEntry[]): number {
  let count = 0;
  for (const entry of entries) {
    const tool = entry.tool;
    if (!tool) continue;
    if (argsText(tool.arguments).length > TOOL_ARGS_CLIP) count++;
    else if ((tool.result ?? "").length > TOOL_RESULT_CLIP) count++;
  }
  return count;
}

export interface BuildContextOptions {
  tailTurns: number;
  maxInputTokens: number;
  /** Fraction of the model window reserved for the reply. */
  reserveRatio?: number;
}

export interface ContextStats {
  totalUserTurns: number;
  includedUserTurns: number;
  totalEntries: number;
  omittedEntries: number;
  toolEntriesClipped: number;
  messages: number;
  chars: number;
  approxTokens: number;
  maxInputTokens: number;
  budgetChars: number;
  omittedMessagesByBudget: number;
}

export interface BuiltContext {
  messages: LmMessage[];
  stats: ContextStats;
}

export function buildModelContext(
  entries: CanonicalEntry[],
  options: BuildContextOptions,
): BuiltContext {
  const selection = selectEntriesForContext(entries, options.tailTurns);
  const maxInputTokens = options.maxInputTokens > 0 ? options.maxInputTokens : 8000;
  const reserve = options.reserveRatio ?? 0.25;
  const budgetChars = Math.max(2000, Math.floor(maxInputTokens * 3 * (1 - reserve)));
  const lm = entriesToLmMessages(selection.entries);
  const fitted = fitLmMessages(lm, budgetChars);
  const chars = fitted.messages.reduce((sum, m) => sum + m.text.length, 0);
  return {
    messages: fitted.messages,
    stats: {
      totalUserTurns: selection.totalUserTurns,
      includedUserTurns: selection.includedUserTurns,
      totalEntries: entries.length,
      omittedEntries: selection.omittedEntries,
      toolEntriesClipped: countClippedToolEntries(selection.entries),
      messages: fitted.messages.length,
      chars,
      approxTokens: Math.ceil(chars / 3),
      maxInputTokens,
      budgetChars,
      omittedMessagesByBudget: fitted.omitted,
    },
  };
}

export function formatContextNote(stats: ContextStats, modelName: string): string {
  const parts: string[] = [
    `context sent to ${modelName}: ~${stats.approxTokens} tokens (est., ${stats.chars} chars, ${stats.messages} messages)`,
    `turns ${stats.includedUserTurns}/${stats.totalUserTurns}${stats.omittedEntries > 0 ? `, ${stats.omittedEntries} older entries skipped` : ""}`,
  ];
  if (stats.omittedMessagesByBudget > 0) {
    parts.push(`${stats.omittedMessagesByBudget} messages dropped to fit ${stats.maxInputTokens}-token window`);
  }
  if (stats.toolEntriesClipped > 0) {
    parts.push(`${stats.toolEntriesClipped} tool outputs clipped in size`);
  }
  return `_(${parts.join(" · ")})_\n\n`;
}
