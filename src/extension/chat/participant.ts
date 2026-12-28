import * as vscode from "vscode";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { decodeProjectSlug } from "../../core/claude/paths";
import { discoverClaudeSessions, parseClaudeTranscript, type ClaudeSessionRef } from "../../core/claude/reader";
import { discoverCopilotSessions } from "../../core/copilot/discovery";
import { sessionStoreDbPath } from "../../core/copilot/paths";
import { readSessionStore } from "../../core/copilot/session-store";
import { parseCopilotTranscript } from "../../core/copilot/transcript-reader";
import {
  appendNativeEntries,
  buildEntriesFromStoredTurns,
  extractAppendedQuestion,
  extractFromTranscriptAt,
  extractNativeHandoffTurns,
  findAssistantMatchIndex,
  findHandoffTurnIndex,
} from "../../core/convert/handoff-merge";
import {
  extractSessionIdFromText,
  renderHistoryPage,
  sessionMarker,
} from "../../core/convert/chat-history";
import {
  buildModelContext,
  DEFAULT_TAIL_TURNS,
  formatContextNote,
  selectEntriesForContext,
} from "../../core/convert/context-select";
import { buildHandoffPrompt } from "../../core/convert/handoff";
import { openChatWithHandoff } from "./open-chat";
import type { BridgeConfig } from "../config";
import { mergeWithContinuation, nextEntryId } from "../../core/convert/session-merge";
import { writeClaudeSession } from "../../core/claude/writer";
import { loadManifest, saveManifest, sessionFingerprint } from "../../core/sync/manifest";
import type { CanonicalEntry, CanonicalSession } from "../../core/model";
import {
  loadContinuation,
  saveContinuation,
  type ContinuationRecord,
} from "../../core/sync/continuations";
import type { ExtensionPaths } from "../paths";
import type { ClaudeProjectGroup } from "../views/tree-model";
import { buildClaudeTree } from "../views/tree-model";
import { log } from "../log";

export const PARTICIPANT_ID = "claude2copilot.bridge";

export interface ParticipantDeps {
  getPaths: () => ExtensionPaths;
  getConfig: () => BridgeConfig;
}

function nowIso(): string {
  return new Date().toISOString();
}

function describeError(err: unknown): string {
  if (err instanceof Error) {
    const extra = [
      (err as { code?: string }).code,
      (err as { cause?: unknown }).cause instanceof Error
        ? ((err as { cause: Error }).cause.message)
        : undefined,
    ].filter(Boolean);
    return extra.length ? `${err.message} (${extra.join("; ")})` : err.message;
  }
  return String(err);
}

function projectLabel(group: ClaudeProjectGroup): string {
  return group.cwd ?? decodeProjectSlug(group.slug);
}

function shortLabel(text: string, max: number): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

function sessionDisplayTitle(ref: ClaudeSessionRef): string {
  return ref.title?.trim() || ref.sessionId;
}

async function listProjects(paths: ExtensionPaths): Promise<ClaudeProjectGroup[]> {
  const refs = await discoverClaudeSessions(paths.claudeProjectsDir);
  return buildClaudeTree(refs);
}

interface OpenedSession {
  merged: CanonicalSession;
  appended: CanonicalEntry[];
  ref?: ClaudeSessionRef;
  tailTurns?: number;
  savedClaudeSessionId?: string;
  savedTitle?: string;
  attachedFiles: string[];
  lastHandoffAt?: string;
}

async function openSessionById(paths: ExtensionPaths, sessionId: string): Promise<OpenedSession | undefined> {
  const refs = await discoverClaudeSessions(paths.claudeProjectsDir);
  const ref = refs.find((r) => r.sessionId === sessionId);
  if (ref) {
    const { session } = await parseClaudeTranscript(ref.path);
    const cont = await loadContinuation(paths.extensionStorageDir, sessionId);
    const base: CanonicalSession = {
      ...session,
      title: session.title ?? ref.title,
      cwd: session.cwd ?? ref.cwd,
    };
    const { merged, appended } = mergeWithContinuation(base, cont?.entries ?? []);
    return {
      merged,
      appended,
      ref,
      tailTurns: cont?.tailTurns,
      savedClaudeSessionId: cont?.savedClaudeSessionId,
      savedTitle: cont?.savedTitle,
      attachedFiles: cont?.attachedFiles ?? [],
      lastHandoffAt: cont?.lastHandoffAt,
    };
  }
  const cont = await loadContinuation(paths.extensionStorageDir, sessionId);
  if (!cont) return undefined;
  const base: CanonicalSession = {
    source: "claude",
    sourceSessionId: sessionId,
    title: cont.title,
    cwd: cont.cwd,
    model: cont.model,
    entries: [],
  };
  const { merged, appended } = mergeWithContinuation(base, cont.entries);
  return {
    merged,
    appended,
    tailTurns: cont.tailTurns,
    savedClaudeSessionId: cont.savedClaudeSessionId,
    savedTitle: cont.savedTitle,
    attachedFiles: cont.attachedFiles ?? [],
    lastHandoffAt: cont.lastHandoffAt,
  };
}

async function resolveByIdOrPath(paths: ExtensionPaths, arg: string): Promise<string | undefined> {
  const target = arg.trim();
  if (!target) return undefined;
  const refs = await discoverClaudeSessions(paths.claudeProjectsDir);
  const byPath = refs.find((r) => r.path === target);
  if (byPath) return byPath.sessionId;
  const byId = refs.find((r) => r.sessionId === target);
  if (byId) return byId.sessionId;
  const cont = await loadContinuation(paths.extensionStorageDir, target);
  return cont ? target : undefined;
}

async function pickSessionViaQuickPick(
  paths: ExtensionPaths,
): Promise<ClaudeSessionRef | undefined> {
  const groups = await listProjects(paths);
  if (groups.length === 0) {
    void vscode.window.showWarningMessage("No Claude Code sessions found in ~/.claude/projects.");
    return undefined;
  }
  const projectPick = await vscode.window.showQuickPick(
    groups.map((group) => ({
      label: projectLabel(group),
      description: `${group.sessions.length} sessions`,
      group,
    })),
    { placeHolder: "Claude Code Bridge: choose a project folder" },
  );
  if (!projectPick) return undefined;
  const sessionPick = await vscode.window.showQuickPick(
    projectPick.group.sessions.map((ref) => ({
      label: sessionDisplayTitle(ref),
      description: ref.updatedAt ? ref.updatedAt.slice(0, 16).replace("T", " ") : ref.sessionId,
      detail: ref.sessionId,
      ref,
    })),
    { placeHolder: `Choose a session in ${projectPick.label}` },
  );
  return sessionPick?.ref;
}

function boundSessionIdFromHistory(history: readonly unknown[]): string | undefined {
  for (let i = history.length - 1; i >= 0; i--) {
    const turn = history[i] as { response?: unknown };
    if (!turn || !Array.isArray(turn.response)) continue;
    const text = turn.response
      .map((part: any) => {
        const value = part?.value;
        if (typeof value === "string") return value;
        if (value && typeof value.value === "string") return value.value;
        return "";
      })
      .join("\n");
    const id = extractSessionIdFromText(text);
    if (id) return id;
  }
  return undefined;
}

function continuationRecord(opened: OpenedSession, modelName?: string): ContinuationRecord {
  return {
    sessionId: opened.merged.sourceSessionId,
    title: opened.merged.title,
    cwd: opened.merged.cwd,
    model: modelName ?? opened.merged.model,
    tailTurns: opened.tailTurns,
    savedClaudeSessionId: opened.savedClaudeSessionId,
    savedTitle: opened.savedTitle,
    attachedFiles: opened.attachedFiles,
    lastHandoffAt: opened.lastHandoffAt,
    entries: opened.appended,
    updatedAt: nowIso(),
  };
}

function currentTailTurns(opened: OpenedSession): number {
  return opened.tailTurns === undefined ? DEFAULT_TAIL_TURNS : opened.tailTurns;
}


async function readTextFileSafe(filePath: string): Promise<{ content: string; size: number } | undefined> {
  try {
    const st = await stat(filePath);
    if (!st.isFile()) return undefined;
    const content = await readFile(filePath, "utf8");
    return { content, size: st.size };
  } catch {
    return undefined;
  }
}

function collectReferenceFiles(references: readonly unknown[]): string[] {
  const out: string[] = [];
  for (const ref of references) {
    const value = (ref as { value?: unknown })?.value;
    if (value instanceof vscode.Uri && value.scheme === "file") out.push(value.fsPath);
  }
  return out;
}

function injectAttachedFiles(
  messages: Array<{ role: "user" | "assistant"; text: string }>,
  files: Array<{ path: string; content: string; size: number }>,
  budgetChars: number,
): { messages: Array<{ role: "user" | "assistant"; text: string }>; shown: Array<{ path: string; shown: number; size: number }>; clipped: number } {
  const result = messages.map((m) => ({ ...m }));
  if (files.length === 0) return { messages: result, shown: [], clipped: 0 };
  let remaining = Math.max(0, budgetChars);
  const perFile = Math.max(800, Math.floor(remaining / files.length));
  const blocks: string[] = [];
  const shown: Array<{ path: string; shown: number; size: number }> = [];
  let clipped = 0;
  for (const f of files) {
    const allow = Math.min(perFile, remaining);
    if (allow <= 0) {
      clipped++;
      continue;
    }
    const body = f.content.length > allow ? `${f.content.slice(0, allow)}…\n_(file truncated for context)_` : f.content;
    if (f.content.length > allow) clipped++;
    remaining -= Math.min(f.content.length, allow);
    shown.push({ path: f.path, shown: body.length, size: f.size });
    blocks.push(`[attached file: ${f.path}]\n${body}`);
  }
  if (blocks.length === 0) return { messages: result, shown, clipped };
  const attachmentText = blocks.join("\n\n");
  const last = result[result.length - 1];
  if (last && last.role === "user") last.text = `${attachmentText}\n\n${last.text}`;
  else result.push({ role: "user", text: attachmentText });
  return { messages: result, shown, clipped };
}


async function findNativeHandoffEntries(
  paths: ExtensionPaths,
  sessionId: string,
): Promise<{ copilotSessionId: string; entries: CanonicalEntry[]; source: string } | undefined> {
  try {
    const refs = await discoverCopilotSessions(paths.copilotUserDataDir);
    const candidates = refs.sort(
      (a, b) => (Date.parse(b.updatedAt ?? "") || 0) - (Date.parse(a.updatedAt ?? "") || 0),
    );

    // 1) Normal case: the handoff prompt is present in the transcript event log.
    for (const ref of candidates) {
      if (!ref.transcriptPath) continue;
      try {
        const parsed = await parseCopilotTranscript(ref.transcriptPath);
        const native = extractNativeHandoffTurns(parsed.session.entries, sessionId);
        if (native && native.entries.length > 0) {
          return { copilotSessionId: ref.sessionId, entries: native.entries, source: "transcript-marker" };
        }
      } catch {
        // unreadable transcript; try next
      }
    }

    // 2) Fallback: session-store.db knows the handoff turn even when the transcript
    //    event log is missing that user message; match its assistant reply in the transcript.
    let store;
    try {
      store = await readSessionStore(sessionStoreDbPath(paths.copilotUserDataDir));
    } catch {
      store = undefined;
    }
    if (store) {
      for (const ref of candidates) {
        const turns = store.turns.get(ref.sessionId);
        if (!turns || turns.length === 0) continue;
        const hi = findHandoffTurnIndex(turns, sessionId);
        if (hi < 0) continue;
        const appendedQuestion = extractAppendedQuestion(turns[hi].userMessage ?? "");
        let transcriptEntries: CanonicalEntry[] | undefined;
        if (ref.transcriptPath) {
          try {
            transcriptEntries = (await parseCopilotTranscript(ref.transcriptPath)).session.entries;
          } catch {
            transcriptEntries = undefined;
          }
        }
        if (transcriptEntries) {
          for (let t = hi; t < turns.length; t++) {
            const idx = findAssistantMatchIndex(transcriptEntries, turns[t].assistantResponse);
            if (idx >= 0) {
              const entries = extractFromTranscriptAt(
                transcriptEntries,
                idx,
                appendedQuestion,
                turns[hi].timestamp,
              );
              if (entries.length > 0) {
                return { copilotSessionId: ref.sessionId, entries, source: "transcript-db-match" };
              }
            }
          }
        }
        const entries = buildEntriesFromStoredTurns(turns, hi, appendedQuestion);
        if (entries.length > 0) {
          return { copilotSessionId: ref.sessionId, entries, source: "db-turns" };
        }
      }
    }
  } catch (err) {
    log(`findNativeHandoffEntries failed: ${describeError(err)}`);
  }
  return undefined;
}

export function registerBridgeParticipant(
  context: vscode.ExtensionContext,
  deps: ParticipantDeps,
): void {
  const handler: vscode.ChatRequestHandler = async (request, chatContext, stream, token) => {
    const paths = deps.getPaths();
    const command = request.command;
    const prompt = request.prompt.trim();
    const model = request.model;
    log(
      `participant request command=${command ?? "(none)"} model=${model?.vendor}/${model?.family}/${model?.name} promptChars=${prompt.length}`,
    );

    try {
      if (command === "diagnose") {
        stream.markdown(
          `Model: **${model.name}** (vendor=\`${model.vendor}\`, family=\`${model.family}\`, maxInputTokens=${model.maxInputTokens})\n\n`,
        );
        try {
          const response = await model.sendRequest(
            [vscode.LanguageModelChatMessage.User("Reply with exactly: OK")],
            {},
            token,
          );
          let text = "";
          for await (const chunk of response.text) text += chunk;
          stream.markdown(`Response: \`${text.trim() || "(empty)"}\``);
          log(`diagnose ok: ${text.slice(0, 100)}`);
        } catch (err) {
          const message = describeError(err);
          log(`diagnose failed: ${message}`);
          stream.markdown(`**Model call failed:** ${message}`);
        }
        return undefined;
      }

      if (command === "list") {
        const groups = await listProjects(paths);
        if (groups.length === 0) {
          stream.markdown("No Claude Code sessions found in `~/.claude/projects`.");
          return undefined;
        }
        stream.markdown(`### Claude Code projects (${groups.length})\n\n`);
        for (const group of groups) {
          stream.markdown(`- **${projectLabel(group)}** — ${group.sessions.length} sessions\n`);
        }
        stream.markdown(
          "\nRun `/resume` to pick a project and session interactively, or `/project <project path>` to list that project's sessions.",
        );
        return undefined;
      }

      if (command === "project") {
        const slug = prompt;
        const groups = await listProjects(paths);
        const group = groups.find((g) => g.slug === slug || projectLabel(g) === slug);
        if (!group) {
          stream.markdown(`Project \`${slug}\` was not found. Run \`/list\` to see projects.`);
          return undefined;
        }
        stream.markdown(`### ${projectLabel(group)} — ${group.sessions.length} sessions\n\n`);
        for (const ref of group.sessions) {
          const when = ref.updatedAt ? ref.updatedAt.slice(0, 16).replace("T", " ") : "";
          stream.markdown(
            `- **${sessionDisplayTitle(ref)}** — ${when} — \`${ref.sessionId}\`\n`,
          );
        }
        stream.markdown(
          "\nRun `/resume` to pick a session interactively, or `/open <session id>` to resume one.",
        );
        return undefined;
      }

      if (command === "history") {
        const sessionId = boundSessionIdFromHistory(chatContext.history);
        if (!sessionId) {
          stream.markdown("No session is bound to this chat yet. Run `/resume` first.");
          return undefined;
        }
        const opened = await openSessionById(paths, sessionId);
        if (!opened) {
          stream.markdown(`Session \`${sessionId}\` is no longer available.`);
          return undefined;
        }
        const pageArg = Number.parseInt(prompt.replace(/^page\s*/i, "").trim(), 10);
        const requested = Number.isFinite(pageArg) ? pageArg : 1;
        const page = renderHistoryPage(opened.merged, { page: requested });
        stream.markdown(page.markdown);
        stream.markdown(`\n\n${sessionMarker(sessionId)}`);
        await context.globalState.update("claude2copilot.lastSessionId", sessionId);
        return { metadata: { sessionId, page: page.page } };
      }

      if (command === "context") {
        const sessionId =
          boundSessionIdFromHistory(chatContext.history) ??
          (chatContext.history.length > 0
            ? context.globalState.get<string>("claude2copilot.lastSessionId")
            : undefined);
        if (!sessionId) {
          stream.markdown("No session is bound to this chat yet. Run `/resume` first.");
          return undefined;
        }
        const opened = await openSessionById(paths, sessionId);
        if (!opened) {
          stream.markdown(`Session \`${sessionId}\` is no longer available.`);
          return undefined;
        }
        const arg = prompt.toLowerCase();
        if (/^last\s+\d+$/.test(arg)) {
          const n = Math.max(1, Math.min(200, Number.parseInt(arg.split(/\s+/)[1], 10)));
          opened.tailTurns = n;
          await saveContinuation(paths.extensionStorageDir, continuationRecord(opened, model.name));
          stream.markdown(
            `Context for \`${sessionId}\` is now: **opening task intent + last ${n} turns**. ` +
              "The next reply will report the actual size estimate.",
          );
          return { metadata: { sessionId, tailTurns: n } };
        }
        if (arg === "full") {
          opened.tailTurns = 0;
          await saveContinuation(paths.extensionStorageDir, continuationRecord(opened, model.name));
          stream.markdown(
            `Context for \`${sessionId}\` is now: **all turns** (still limited by the selected model's context window; tool outputs remain size-clipped).`,
          );
          return { metadata: { sessionId, tailTurns: 0 } };
        }
        if (arg === "default") {
          opened.tailTurns = undefined;
          await saveContinuation(paths.extensionStorageDir, continuationRecord(opened, model.name));
          stream.markdown(
            `Context for \`${sessionId}\` reset to the default: **opening task intent + last ${DEFAULT_TAIL_TURNS} turns**.`,
          );
          return { metadata: { sessionId } };
        }
        const tail = currentTailTurns(opened);
        const built = buildModelContext(opened.merged.entries, {
          tailTurns: tail,
          maxInputTokens: model.maxInputTokens || 8000,
        });
        stream.markdown(
          `### Context settings for \`${sessionId}\`\n` +
            `- selection: ${tail <= 0 ? "all turns" : `opening task intent + last ${tail} turns`}\n` +
            `- history: ${built.stats.totalUserTurns} user turns / ${built.stats.totalEntries} entries\n` +
            `- next request estimate with **${model.name}**: ~${built.stats.approxTokens} tokens (${built.stats.chars} chars, ${built.stats.messages} messages), turns ${built.stats.includedUserTurns}/${built.stats.totalUserTurns}` +
            (built.stats.omittedEntries > 0 ? `, ${built.stats.omittedEntries} older entries skipped` : "") +
            (built.stats.omittedMessagesByBudget > 0 ? `, ${built.stats.omittedMessagesByBudget} messages dropped by window limit` : "") +
            (built.stats.toolEntriesClipped > 0 ? `, ${built.stats.toolEntriesClipped} tool outputs clipped` : "") +
            `\n- model window: ${built.stats.maxInputTokens} tokens\n\n` +
            "Change with `/context last N`, `/context full`, or `/context default`.",
        );
        return { metadata: { sessionId } };
      }

      if (command === "handoff") {
        let sessionId =
          boundSessionIdFromHistory(chatContext.history) ??
          (chatContext.history.length > 0
            ? context.globalState.get<string>("claude2copilot.lastSessionId")
            : undefined);
        if (!sessionId) {
          const ref = await pickSessionViaQuickPick(paths);
          if (!ref) {
            stream.markdown("No session selected.");
            return undefined;
          }
          sessionId = ref.sessionId;
        }
        const opened = await openSessionById(paths, sessionId);
        if (!opened) {
          stream.markdown(`Session \`${sessionId}\` is no longer available.`);
          return undefined;
        }
        await context.globalState.update("claude2copilot.lastSessionId", sessionId);
        const arg = prompt.toLowerCase().trim();
        let tailTurns = currentTailTurns(opened);
        const match = /^last\s+(\d+)$/.exec(arg);
        if (match) tailTurns = Math.max(1, Math.min(200, Number.parseInt(match[1], 10)));
        else if (arg === "full") tailTurns = 0;
        else if (arg === "default") tailTurns = DEFAULT_TAIL_TURNS;

        const selection = selectEntriesForContext(opened.merged.entries, tailTurns);
        const selectedSession = { ...opened.merged, entries: selection.entries };
        const cfg = deps.getConfig();
        const built = buildHandoffPrompt(selectedSession, {
          maxChars: cfg.contextMaxChars,
          tailEntries: cfg.contextTailEntries,
          importedAt: nowIso(),
        });
        stream.markdown(`### Handoff prompt for native Copilot Chat\n`);
        const mode = await openChatWithHandoff(built.prompt, {
          executeCommand: async (cmd, ...args) => vscode.commands.executeCommand(cmd, ...args),
          writeClipboard: async (text) => {
            await vscode.env.clipboard.writeText(text);
          },
        });
        stream.markdown(
          `- session: **${opened.merged.title ?? sessionId}** (\`${sessionId}\`)\n` +
            `- context: ${tailTurns <= 0 ? "all turns" : `opening task intent + last ${tailTurns} turns`} — turns ${selection.includedUserTurns}/${selection.totalUserTurns}, ${selection.entries.length}/${opened.merged.entries.length} entries (${selection.omittedEntries} older omitted)\n` +
            `- prompt: ${built.prompt.length} chars (max ${cfg.contextMaxChars})\n` +
            `- delivery: ${mode === "prefilled" ? "prefilled in the native Copilot Chat input box (not sent)" : "copied to clipboard because chat.open failed"}\n` +
            (built.issues.length ? `- diagnostics: ${built.issues.map((i) => `${i.code}×${i.count ?? 1}`).join(", ")}\n` : "") +
            `\nSwitch to the native Copilot Chat input box, choose your model and Ask/Agent mode, then edit/send. Adjust context with \`/handoff last N\` or \`/context last N\`.`,
        );
        opened.lastHandoffAt = nowIso();
        await saveContinuation(paths.extensionStorageDir, continuationRecord(opened, opened.merged.model));
        log(`participant handoff session=${sessionId} tailTurns=${tailTurns} chars=${built.prompt.length} mode=${mode}`);
        return { metadata: { sessionId, mode } };
      }

      if (command === "file") {
        const sessionId =
          boundSessionIdFromHistory(chatContext.history) ??
          (chatContext.history.length > 0
            ? context.globalState.get<string>("claude2copilot.lastSessionId")
            : undefined);
        if (!sessionId) {
          stream.markdown("No session is bound to this chat yet. Run `/resume` first.");
          return undefined;
        }
        const opened = await openSessionById(paths, sessionId);
        if (!opened) {
          stream.markdown(`Session \`${sessionId}\` is no longer available.`);
          return undefined;
        }
        const arg = prompt.trim();
        if (!arg || arg.toLowerCase() === "list") {
          if (opened.attachedFiles.length === 0) {
            stream.markdown("No attached files. Use `/file <absolute path>` to attach a file to this session.");
          } else {
            stream.markdown(
              "Attached files for this session:\n" + opened.attachedFiles.map((p) => `- \`${p}\``).join("\n"),
            );
          }
          return undefined;
        }
        if (arg.toLowerCase() === "clear") {
          opened.attachedFiles = [];
          await saveContinuation(paths.extensionStorageDir, continuationRecord(opened, opened.merged.model));
          stream.markdown("Cleared all attached files for this session.");
          return undefined;
        }
        const target = path.isAbsolute(arg) ? arg : path.resolve(opened.merged.cwd ?? process.cwd(), arg);
        const info = await readTextFileSafe(target);
        if (!info) {
          stream.markdown(`Cannot read file \`${target}\` (not found, not a regular file, or not readable).`);
          return undefined;
        }
        if (!opened.attachedFiles.includes(target)) opened.attachedFiles.push(target);
        await saveContinuation(paths.extensionStorageDir, continuationRecord(opened, opened.merged.model));
        stream.markdown(
          `Attached \`${target}\` (${info.size} bytes). The next \`@bridge\` question will include its content as context (size-limited by the model window).\n\n` +
            "Preview:\n```text\n" +
            info.content.slice(0, 300).replace(/```/g, "``'") +
            "\n```\n\nUse `/file list` to inspect or `/file clear` to remove.",
        );
        return { metadata: { sessionId, attached: target } };
      }

      if (command === "save") {
        const sessionId =
          boundSessionIdFromHistory(chatContext.history) ??
          (chatContext.history.length > 0
            ? context.globalState.get<string>("claude2copilot.lastSessionId")
            : undefined);
        if (!sessionId) {
          stream.markdown("No session is bound to this chat yet. Run `/resume` first.");
          return undefined;
        }
        const opened = await openSessionById(paths, sessionId);
        if (!opened) {
          stream.markdown(`Session \`${sessionId}\` is no longer available.`);
          return undefined;
        }
        if (!opened.merged.cwd) {
          stream.markdown("**Cannot save:** this session has no working directory (cwd) recorded.");
          return undefined;
        }
        const existingSavedId = opened.savedClaudeSessionId;
        const baseTitle = opened.merged.title ?? opened.merged.sourceSessionId;
        const requestedName = prompt.replace(/\s+/g, " ").trim().slice(0, 100);
        const savedTitle =
          requestedName || opened.savedTitle || `${baseTitle} (Copilot)`;
        let savedEntries = opened.merged.entries;
        let nativeNote = "";
        let nativeCount = 0;
        if (opened.lastHandoffAt) {
          const native = await findNativeHandoffEntries(paths, opened.merged.sourceSessionId);
          if (native && native.entries.length > 0) {
            nativeCount = native.entries.length;
            savedEntries = appendNativeEntries(savedEntries, native.entries);
            nativeNote = `\n- handoff conversation: ${nativeCount} entries merged from native Copilot Chat session \`${native.copilotSessionId}\` (${native.source})\n`;
          } else {
            nativeNote = "\n- handoff conversation: no matching native Copilot Chat transcript found (only @bridge turns saved)\n";
          }
        }
        const writeableKinds = new Set(["text", "reasoning", "tool-call", "tool-result"]);
        if (!savedEntries.some((e) => writeableKinds.has(e.kind))) {
          stream.markdown(
            "**Cannot save:** this Claude session has no conversation content to save " +
              "(only metadata/attachments, or no messages yet). Pick a session with messages via `/resume`.",
          );
          return undefined;
        }
        const sessionToSave = { ...opened.merged, title: savedTitle, entries: savedEntries };
        const result = await writeClaudeSession(
          paths.claudeProjectsDir,
          sessionToSave,
          existingSavedId ? { newSessionId: existingSavedId, overwrite: true } : undefined,
        );
        opened.savedClaudeSessionId = result.sessionId;
        opened.savedTitle = savedTitle;
        await saveContinuation(paths.extensionStorageDir, continuationRecord(opened, opened.merged.model));
        const manifest = await loadManifest(paths.manifestPath);
        manifest.imports[result.sessionId] = {
          claudeSessionId: result.sessionId,
          fingerprint: sessionFingerprint(sessionToSave),
          importedAt: nowIso(),
        };
        await saveManifest(paths.manifestPath, manifest);
        stream.markdown(
          `### Saved to Claude Code\n` +
            `- session name: **${savedTitle}**\n` +
            `- session id: \`${result.sessionId}\` (${existingSavedId ? "updated existing saved session" : "new session"})\n` +
            `- file: \`${result.path}\`\n` +
            `- project folder: same as the original session (\`${opened.merged.cwd}\`)\n` +
            `- entries: ${savedEntries.length} (including ${opened.appended.length} @bridge turns${nativeCount ? ` + ${nativeCount} native-handoff entries` : ""})\n` +
            nativeNote +
            (result.issues.length
              ? `- diagnostics: ${result.issues.map((i) => i.code).join(", ")}\n`
              : "") +
            `\nRename on a later save with \`/save <new name>\`. ` +
            `Resume it in Claude Code with \`claude --resume ${result.sessionId}\` or pick it in the Claude session list.`,
        );
        return { metadata: { sessionId, savedSessionId: result.sessionId } };
      }

      if (command === "open" || command === "resume") {
        let sessionId: string | undefined;
        if (command === "open") {
          sessionId = await resolveByIdOrPath(paths, prompt);
          if (!sessionId) {
            stream.markdown(`Session \`${prompt}\` was not found. Run \`/list\` or \`/resume\`.`);
            return undefined;
          }
        } else {
          const ref = await pickSessionViaQuickPick(paths);
          if (!ref) {
            stream.markdown("No session selected.");
            return undefined;
          }
          sessionId = ref.sessionId;
        }
        const opened = await openSessionById(paths, sessionId);
        if (!opened) {
          stream.markdown(`Session \`${sessionId}\` could not be opened.`);
          return undefined;
        }
        stream.markdown(renderHistoryPage(opened.merged, { page: 1 }).markdown);
        stream.markdown(`\n\n${sessionMarker(opened.merged.sourceSessionId)}`);
        await context.globalState.update("claude2copilot.lastSessionId", sessionId);
        log(`participant opened session=${sessionId} entries=${opened.merged.entries.length}`);
        return { metadata: { sessionId } };
      }

      // Normal chat message: continue the bound session.
      let sessionId = boundSessionIdFromHistory(chatContext.history);
      if (!sessionId && chatContext.history.length > 0) {
        sessionId = context.globalState.get<string>("claude2copilot.lastSessionId");
      }
      if (!sessionId) {
        const ref = await pickSessionViaQuickPick(paths);
        if (!ref) {
          stream.markdown(
            "No Claude Code session is selected. Run `/resume`, or `/list` to browse projects, then ask again.",
          );
          return undefined;
        }
        sessionId = ref.sessionId;
        const openedIntro = await openSessionById(paths, sessionId);
        if (openedIntro) {
          const preview = openedIntro.merged.entries.slice(-6);
          stream.markdown(
            `Continuing Claude Code session **${openedIntro.merged.title ?? sessionId}** ` +
              `(${openedIntro.merged.entries.length} entries, showing last ${preview.length}):\n\n` +
              sessionMarker(sessionId) +
              "\n\n",
          );
          for (const entry of preview) {
            const text = entry.text?.trim();
            if (text) stream.markdown(`**${entry.role}:** ${text}\n\n`);
          }
        }
      }
      if (!prompt) {
        stream.markdown("Type a message together with `@bridge` to continue the session.");
        return undefined;
      }
      const opened = await openSessionById(paths, sessionId);
      if (!opened) {
        stream.markdown(
          `Session \`${sessionId}\` is no longer available. Run \`/resume\` to pick another session.`,
        );
        return undefined;
      }
      await context.globalState.update("claude2copilot.lastSessionId", sessionId);

      const userEntry: CanonicalEntry = {
        id: nextEntryId(opened.merged.entries),
        role: "user",
        kind: "text",
        text: prompt,
        timestamp: nowIso(),
      };
      opened.merged.entries.push(userEntry);
      opened.appended.push(userEntry);
      await saveContinuation(paths.extensionStorageDir, continuationRecord(opened, model.name));

      const tailTurns = currentTailTurns(opened);
      const built = buildModelContext(opened.merged.entries, {
        tailTurns,
        maxInputTokens: model.maxInputTokens || 8000,
      });
      const { stats } = built;
      const maxInputTokens = model.maxInputTokens || 8000;
      const fileBudget = Math.max(1000, Math.floor(stats.budgetChars * 0.5));
      const filePaths = [...new Set([...opened.attachedFiles, ...collectReferenceFiles(request.references ?? [])])];
      const loadedFiles: Array<{ path: string; content: string; size: number }> = [];
      for (const filePath of filePaths) {
        const info = await readTextFileSafe(filePath);
        if (info) loadedFiles.push({ path: filePath, content: info.content, size: info.size });
      }
      const injected = injectAttachedFiles(built.messages, loadedFiles, fileBudget);
      const messages = injected.messages;
      const extraChars = injected.shown.reduce((s, f) => s + f.shown, 0);
      const totalChars = stats.chars + extraChars;
      stream.markdown(formatContextNote({ ...stats, chars: totalChars, approxTokens: Math.ceil(totalChars / 3), messages: messages.length }, model.name));
      if (injected.shown.length > 0) {
        stream.markdown(
          `_(attached files: ${injected.shown.map((f) => `${f.path} (${f.shown}/${f.size} bytes shown)`).join(", ")}` +
            (injected.clipped > 0 ? `, ${injected.clipped} clipped by budget` : "") +
            ")_\n\n",
        );
      }
      const lmMessages = messages.map((m) =>
        m.role === "user"
          ? vscode.LanguageModelChatMessage.User(m.text)
          : vscode.LanguageModelChatMessage.Assistant(m.text),
      );
      stream.progress(`Thinking with ${model.name}…`);
      log(
        `participant send session=${sessionId} model=${model.name} tailTurns=${tailTurns} messages=${lmMessages.length} chars=${stats.chars} approxTokens=${stats.approxTokens} turns=${stats.includedUserTurns}/${stats.totalUserTurns} clippedTools=${stats.toolEntriesClipped}`,
      );

      let full = "";
      try {
        const response = await model.sendRequest(lmMessages, {}, token);
        for await (const chunk of response.text) {
          if (!chunk) continue;
          full += chunk;
          stream.markdown(chunk);
        }
      } catch (err) {
        const message = describeError(err);
        log(`participant model call failed: ${message}`);
        stream.markdown(
          `\n\n**Model request failed (${model.name}):** ${message}\n\n` +
            "Check that this model is signed in and available in Copilot Chat, or try `/diagnose`.",
        );
        return { metadata: { sessionId } };
      }

      if (!full.trim()) {
        stream.markdown("_(The model returned an empty response.)_");
      } else {
        const assistantEntry: CanonicalEntry = {
          id: nextEntryId(opened.merged.entries),
          role: "assistant",
          kind: "text",
          text: full,
          timestamp: nowIso(),
          model: model.name,
        };
        opened.merged.entries.push(assistantEntry);
        opened.appended.push(assistantEntry);
        opened.merged.model = model.name;
        await saveContinuation(paths.extensionStorageDir, continuationRecord(opened, model.name));
      }
      log(`participant reply session=${sessionId} chars=${full.length}`);
      return { metadata: { sessionId } };
    } catch (err) {
      const message = describeError(err);
      log(`participant error: ${message}`);
      stream.markdown(`**Error:** ${message}`);
      return undefined;
    }
  };

  const participant = vscode.chat.createChatParticipant(PARTICIPANT_ID, handler);
  participant.iconPath = new vscode.ThemeIcon("arrow-swap");

  context.subscriptions.push(participant);
}
