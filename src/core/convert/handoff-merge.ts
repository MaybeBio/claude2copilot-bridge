import type { CanonicalEntry } from "../model";
import { HANDOFF_INSTRUCTION_TAIL, HANDOFF_MARKER } from "./handoff";
import { nextEntryId } from "./session-merge";

export interface NativeHandoffTurns {
  entries: CanonicalEntry[];
  appendedQuestion?: string;
}

/**
 * Extract the conversation that happened in native Copilot Chat after a handoff.
 * The handoff prompt itself (a single user message carrying the whole Claude history)
 * is dropped; any question the user appended after the instruction tail is recovered,
 * and every turn that follows the handoff message is kept.
 */
export function extractNativeHandoffTurns(
  entries: CanonicalEntry[],
  sessionId: string,
): NativeHandoffTurns | undefined {
  const marker = `${HANDOFF_MARKER} source=${sessionId}`;
  let start = -1;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.role === "user" && e.kind === "text" && e.text && e.text.includes(marker)) {
      start = i;
      break;
    }
  }
  if (start < 0) return undefined;

  const handoffMsg = entries[start];
  const text = handoffMsg.text ?? "";
  const tailIdx = text.lastIndexOf(HANDOFF_INSTRUCTION_TAIL);
  let appendedQuestion: string | undefined;
  if (tailIdx >= 0) {
    const suffix = text.slice(tailIdx + HANDOFF_INSTRUCTION_TAIL.length).trim();
    if (suffix) appendedQuestion = suffix;
  }

  const out: CanonicalEntry[] = [];
  if (appendedQuestion) {
    out.push({
      id: "h0",
      role: "user",
      kind: "text",
      text: appendedQuestion,
      timestamp: handoffMsg.timestamp,
    });
  }
  for (const entry of entries.slice(start + 1)) {
    out.push({ ...entry, id: `h${out.length}` });
  }
  return { entries: out, appendedQuestion };
}

export interface StoredTurn {
  userMessage?: string;
  assistantResponse?: string;
  timestamp?: string;
}

/** Find the stored turn whose user message is the handoff prompt for `sessionId`. */
export function findHandoffTurnIndex(turns: StoredTurn[], sessionId: string): number {
  const marker = `${HANDOFF_MARKER} source=${sessionId}`;
  return turns.findIndex((t) => typeof t.userMessage === "string" && t.userMessage.includes(marker));
}

/** Recover a question the user appended after the handoff instruction tail. */
export function extractAppendedQuestion(promptText: string): string | undefined {
  const tailIdx = promptText.lastIndexOf(HANDOFF_INSTRUCTION_TAIL);
  if (tailIdx < 0) return undefined;
  const suffix = promptText.slice(tailIdx + HANDOFF_INSTRUCTION_TAIL.length).trim();
  return suffix || undefined;
}

function normalizeText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Locate the transcript assistant message that answers a stored assistant response.
 * Used when the handoff user message is present in session-store.db but missing from
 * the transcript event log.
 */
export function findAssistantMatchIndex(
  entries: CanonicalEntry[],
  assistantResponse: string | undefined,
): number {
  const target = normalizeText(assistantResponse ?? "");
  if (!target) return -1;
  const probeLen = Math.min(80, target.length);
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.role !== "assistant" || e.kind !== "text" || !e.text) continue;
    const text = normalizeText(e.text);
    if (!text) continue;
    const n = Math.min(probeLen, text.length);
    if (n >= 20 && text.slice(0, n) === target.slice(0, n)) return i;
  }
  return -1;
}

/**
 * Collect the native handoff conversation from transcript entries starting at the
 * assistant reply to the handoff prompt, optionally re-adding the question appended
 * to the prompt (which is absent from the transcript when its user message was not logged).
 */
export function extractFromTranscriptAt(
  entries: CanonicalEntry[],
  matchIndex: number,
  appendedQuestion: string | undefined,
  handoffTimestamp?: string,
): CanonicalEntry[] {
  const out: CanonicalEntry[] = [];
  if (appendedQuestion) {
    out.push({
      id: "h0",
      role: "user",
      kind: "text",
      text: appendedQuestion,
      timestamp: handoffTimestamp,
    });
  }
  for (const entry of entries.slice(matchIndex)) {
    out.push({ ...entry, id: `h${out.length}` });
  }
  return out;
}

/** Lossy fallback: rebuild the post-handoff conversation from session-store turns. */
export function buildEntriesFromStoredTurns(
  turns: StoredTurn[],
  handoffTurnIndex: number,
  appendedQuestion: string | undefined,
): CanonicalEntry[] {
  const out: CanonicalEntry[] = [];
  const push = (role: "user" | "assistant", text: string | undefined, timestamp?: string): void => {
    const trimmed = text?.trim();
    if (!trimmed) return;
    out.push({ id: `h${out.length}`, role, kind: "text", text: trimmed, timestamp });
  };
  for (let i = handoffTurnIndex; i < turns.length; i++) {
    const turn = turns[i];
    if (i === handoffTurnIndex) {
      if (appendedQuestion) push("user", appendedQuestion, turn.timestamp);
    } else {
      push("user", turn.userMessage, turn.timestamp);
    }
    push("assistant", turn.assistantResponse, turn.timestamp);
  }
  return out;
}

/** Append native-handoff entries after the base entries, renumbering any id collisions. */
export function appendNativeEntries(
  base: CanonicalEntry[],
  native: CanonicalEntry[],
): CanonicalEntry[] {
  const used = new Set(base.map((e) => e.id));
  const result = base.slice();
  for (const entry of native) {
    let id = entry.id;
    if (!id || used.has(id)) {
      id = nextEntryId(result);
      while (used.has(id)) id = nextEntryId([...result, { id } as CanonicalEntry]);
    }
    used.add(id);
    result.push({ ...entry, id });
  }
  return result;
}
