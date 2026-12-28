import * as vscode from "vscode";
import { access } from "node:fs/promises";
import path from "node:path";
import { discoverClaudeSessions, parseClaudeTranscript, type ClaudeSessionRef } from "../core/claude/reader";
import { writeClaudeSession } from "../core/claude/writer";
import { convertCopilotToClaude } from "../core/convert/copilot-to-claude";
import { planClaudeExport, readCopilotSessionForExport } from "../core/convert/copilot-export";
import { buildHandoffPrompt, renderSessionMarkdown } from "../core/convert/handoff";
import { DEFAULT_TAIL_TURNS, selectEntriesForContext } from "../core/convert/context-select";
import { loadContinuation } from "../core/sync/continuations";
import { discoverCopilotSessions, type CopilotSessionRef } from "../core/copilot/discovery";
import { mergeIssues, type ConversionIssue } from "../core/model";
import { backupFile } from "../core/storage";
import { loadManifest, saveManifest, sessionFingerprint } from "../core/sync/manifest";
import type { BridgeConfig } from "./config";
import { openChatWithHandoff } from "./chat/open-chat";
import type { ExtensionPaths } from "./paths";
import { recordReport, renderReport } from "./reports";
import type { ClaudeNode } from "./views/claude-tree";
import type { CopilotNode } from "./views/copilot-tree";

export interface CommandDeps {
  getPaths: () => ExtensionPaths;
  getConfig: () => BridgeConfig;
  refresh: () => Promise<void>;
  getLastReport: () => string | undefined;
  setLastReport: (file: string | undefined) => void;
  openBridgeSession: (ref: ClaudeSessionRef) => Promise<void>;
}

async function showMarkdown(content: string): Promise<void> {
  const doc = await vscode.workspace.openTextDocument({ content, language: "markdown" });
  await vscode.window.showTextDocument(doc, { preview: true });
}

async function openReportFile(filePath: string): Promise<void> {
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
  await vscode.window.showTextDocument(doc, { preview: true });
}

async function resolveClaudeRef(arg: unknown, projectsDir: string): Promise<ClaudeSessionRef | undefined> {
  const node = arg as Partial<ClaudeNode> & Partial<ClaudeSessionRef> | undefined;
  if (node && node.kind === "session" && node.ref) return node.ref;
  if (node && typeof node.path === "string" && typeof node.sessionId === "string" && typeof node.projectSlug === "string") {
    return node as ClaudeSessionRef;
  }
  const refs = await discoverClaudeSessions(projectsDir);
  if (refs.length === 0) {
    void vscode.window.showWarningMessage("No Claude Code sessions found in the projects directory.");
    return undefined;
  }
  const pick = await vscode.window.showQuickPick(
    refs.map((ref) => ({
      label: ref.title ?? ref.sessionId,
      description: ref.cwd ?? ref.projectSlug,
      detail: ref.updatedAt,
      ref,
    })),
    { placeHolder: "Select a Claude Code session" },
  );
  return pick?.ref;
}

function reportName(prefix: string, id: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return `${prefix}-${id.slice(0, 40)}-${stamp}`;
}

async function resolveCopilotRef(arg: unknown, userDataDir: string): Promise<CopilotSessionRef | undefined> {
  const node = arg as Partial<CopilotNode> & Partial<CopilotSessionRef> | undefined;
  if (node && node.kind === "session" && node.ref) return node.ref;
  if (node && typeof node.sessionId === "string" && typeof node.hasTranscript === "boolean") {
    return node as CopilotSessionRef;
  }
  const refs = await discoverCopilotSessions(userDataDir);
  if (refs.length === 0) {
    void vscode.window.showWarningMessage("No Copilot Chat sessions found.");
    return undefined;
  }
  const pick = await vscode.window.showQuickPick(
    refs.map((ref) => ({
      label: ref.title ?? ref.sessionId,
      description: ref.cwd ?? ref.workspaceStorageId ?? "",
      detail: ref.updatedAt,
      ref,
    })),
    { placeHolder: "Select a Copilot Chat session" },
  );
  return pick?.ref;
}

async function resolveTargetCwd(
  sessionCwd: string | undefined,
  refCwd: string | undefined,
  projectsDir: string,
): Promise<string | undefined> {
  const direct = (sessionCwd ?? "").trim() || (refCwd ?? "").trim();
  if (direct) return direct;

  const workspaceCwds = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
  const refs = await discoverClaudeSessions(projectsDir);
  const knownCwds = [...new Set(refs.map((r) => r.cwd).filter((c): c is string => Boolean(c)))];
  const candidates = [...new Set([...workspaceCwds, ...knownCwds])];
  const items: Array<{ label: string; description?: string; manual?: boolean }> = candidates.map((dir) => ({
    label: dir,
    description: workspaceCwds.includes(dir) ? "current workspace" : "existing Claude project",
  }));
  items.push({ label: "$(edit) Enter path...", manual: true });

  const pick = await vscode.window.showQuickPick(items, {
    placeHolder: "Select the target Claude Code project directory (session has no recorded cwd)",
  });
  if (!pick) return undefined;
  if (pick.manual) {
    const entered = await vscode.window.showInputBox({
      prompt: "Absolute path of the target project working directory",
      validateInput: (value) => (value.trim() ? undefined : "Path is required"),
    });
    return entered?.trim() || undefined;
  }
  return pick.label.trim() || undefined;
}

async function fileExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

export function registerCommands(context: vscode.ExtensionContext, deps: CommandDeps): void {
  const importSession = vscode.commands.registerCommand("claude2copilot.importSession", async (arg?: unknown) => {
    try {
      const paths = deps.getPaths();
      const ref = await resolveClaudeRef(arg, paths.claudeProjectsDir);
      if (!ref) return;
      await deps.openBridgeSession(ref);
    } catch (err) {
      void vscode.window.showErrorMessage(`Open session failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  const prefillChat = vscode.commands.registerCommand("claude2copilot.prefillChat", async (arg?: unknown) => {
    try {
      const paths = deps.getPaths();
      const cfg = deps.getConfig();
      const ref = await resolveClaudeRef(arg, paths.claudeProjectsDir);
      if (!ref) return;

      const { session, issues: parseIssues } = await parseClaudeTranscript(ref.path);
      const importedAt = new Date().toISOString();
      const cont = await loadContinuation(paths.extensionStorageDir, session.sourceSessionId);
      const tailTurns = cont?.tailTurns === undefined ? DEFAULT_TAIL_TURNS : cont.tailTurns;
      const selection = selectEntriesForContext(session.entries, tailTurns);
      const selectedSession = { ...session, entries: selection.entries };
      const { prompt, issues: handoffIssues } = buildHandoffPrompt(selectedSession, {
        maxChars: cfg.contextMaxChars,
        tailEntries: cfg.contextTailEntries,
        importedAt,
      });

      const mode = await openChatWithHandoff(prompt, {
        executeCommand: async (cmd, ...args) => vscode.commands.executeCommand(cmd, ...args),
        writeClipboard: async (text) => {
          await vscode.env.clipboard.writeText(text);
        },
      });

      const manifest = await loadManifest(paths.manifestPath);
      manifest.imports[session.sourceSessionId] = {
        claudeSessionId: session.sourceSessionId,
        fingerprint: sessionFingerprint(session),
        importedAt,
      };
      await saveManifest(paths.manifestPath, manifest);

      const issues = mergeIssues([...parseIssues, ...handoffIssues]);
      const report = renderReport(`Prefill Claude session: ${session.title ?? session.sourceSessionId}`, [
        `source: \`${ref.path}\``,
        `turns: ${selection.includedUserTurns}/${selection.totalUserTurns} (${tailTurns <= 0 ? "all" : `opening intent + last ${tailTurns} turns`})`,
        `entries: ${selection.entries.length}/${session.entries.length} (${selection.omittedEntries} older omitted)`,
        `prompt chars: ${prompt.length} (max ${cfg.contextMaxChars})`,
        `chat prefill: ${mode === "prefilled" ? "prefilled input box" : "copied to clipboard (fallback)"}`,
      ], issues);
      const reportPath = await recordReport(paths.reportsDir, reportName("import", session.sourceSessionId), report);
      deps.setLastReport(reportPath);
      void vscode.window.showInformationMessage(
        `Handoff prepared (${session.entries.length} entries, ${issues.length} diagnostics)` +
          (mode === "clipboard" ? " — copied to clipboard." : " — pick a model and send."),
      );
    } catch (err) {
      void vscode.window.showErrorMessage(`Prefill failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  const previewClaudeSession = vscode.commands.registerCommand(
    "claude2copilot.previewClaudeSession",
    async (arg?: unknown) => {
      try {
        const paths = deps.getPaths();
        const node = arg as Partial<ClaudeNode> & Partial<ClaudeSessionRef> | undefined;
        let filePath: string | undefined;
        if (node && node.kind === "session" && node.ref) filePath = node.ref.path;
        else if (node && typeof node.path === "string") filePath = node.path;
        if (!filePath) {
          const ref = await resolveClaudeRef(arg, paths.claudeProjectsDir);
          filePath = ref?.path;
        }
        if (!filePath) return;
        const { session } = await parseClaudeTranscript(filePath);
        await showMarkdown(renderSessionMarkdown(session));
      } catch (err) {
        void vscode.window.showErrorMessage(`Preview failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  const showLastReport = vscode.commands.registerCommand("claude2copilot.showLastReport", async () => {
    const file = deps.getLastReport();
    if (!file) {
      void vscode.window.showInformationMessage("No conversion report has been generated yet.");
      return;
    }
    try {
      await openReportFile(file);
    } catch (err) {
      void vscode.window.showErrorMessage(`Cannot open report: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  const refresh = vscode.commands.registerCommand("claude2copilot.refresh", async () => {
    await deps.refresh();
  });

  const exportSession = vscode.commands.registerCommand("claude2copilot.exportSession", async (arg?: unknown) => {
    try {
      const paths = deps.getPaths();
      const cfg = deps.getConfig();
      const ref = await resolveCopilotRef(arg, paths.copilotUserDataDir);
      if (!ref) return;

      const issues: ConversionIssue[] = [];
      const session = await readCopilotSessionForExport(ref, paths.copilotUserDataDir, issues);
      if (!session) {
        void vscode.window.showWarningMessage("Selected Copilot session has neither a transcript nor database turns to export.");
        return;
      }
      const cwd = await resolveTargetCwd(session.cwd, ref.cwd, paths.claudeProjectsDir);
      if (!cwd) {
        void vscode.window.showWarningMessage("Cannot determine the target Claude Code project directory; export cancelled.");
        return;
      }
      session.cwd = cwd;
      const { session: checked, issues: convertIssues } = convertCopilotToClaude(session);
      issues.push(...convertIssues);

      const manifest = await loadManifest(paths.manifestPath);
      const existingRecord = manifest.exports[ref.sessionId];
      const existingFileExists = existingRecord ? await fileExists(existingRecord.claudePath) : false;
      const plan = planClaudeExport(manifest, ref.sessionId, existingFileExists);

      let backupPath: string | undefined;
      if (plan.backup && existingRecord && cfg.backupBeforeWrite) {
        const backupDir = path.join(paths.backupsDir, new Date().toISOString().replace(/[:.]/g, "-"));
        backupPath = await backupFile(existingRecord.claudePath, backupDir);
      }

      const result = await writeClaudeSession(paths.claudeProjectsDir, checked, {
        newSessionId: plan.reuseSessionId,
        overwrite: plan.overwrite,
      });
      issues.push(...result.issues);

      manifest.exports[ref.sessionId] = {
        copilotSessionId: ref.sessionId,
        claudeSessionId: result.sessionId,
        claudePath: result.path,
        fingerprint: sessionFingerprint(checked),
        exportedAt: new Date().toISOString(),
      };
      await saveManifest(paths.manifestPath, manifest);

      const merged = mergeIssues(issues);
      const title = session.title ?? ref.sessionId;
      const report = renderReport(`Export Copilot session: ${title}`, [
        `source copilot session: \`${ref.sessionId}\``,
        `transcript: \`${ref.transcriptPath ?? "(none; session-store turns fallback)"}\``,
        `target file: \`${result.path}\``,
        `entries: ${checked.entries.length}`,
        `mode: ${plan.overwrite ? "overwrote existing exported file" : "created new Claude session"}`,
        ...(backupPath ? [`backup: \`${backupPath}\``] : []),
      ], merged);
      const reportPath = await recordReport(paths.reportsDir, reportName("export", ref.sessionId), report);
      deps.setLastReport(reportPath);

      const action = await vscode.window.showInformationMessage(
        `Exported "${title}" to Claude Code (${checked.entries.length} entries, ${merged.length} diagnostics): ${result.path}`,
        "Show Report",
      );
      if (action === "Show Report") await openReportFile(reportPath);
    } catch (err) {
      void vscode.window.showErrorMessage(`Export failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  const previewCopilotSession = vscode.commands.registerCommand(
    "claude2copilot.previewCopilotSession",
    async (arg?: unknown) => {
      try {
        const paths = deps.getPaths();
        const ref = await resolveCopilotRef(arg, paths.copilotUserDataDir);
        if (!ref) return;
        const issues: ConversionIssue[] = [];
        const session = await readCopilotSessionForExport(ref, paths.copilotUserDataDir, issues);
        if (!session) {
          void vscode.window.showWarningMessage("Session has no readable content to preview.");
          return;
        }
        await showMarkdown(renderSessionMarkdown(session));
      } catch (err) {
        void vscode.window.showErrorMessage(`Preview failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  context.subscriptions.push(
    importSession,
    prefillChat,
    previewClaudeSession,
    showLastReport,
    refresh,
    exportSession,
    previewCopilotSession,
  );
}
