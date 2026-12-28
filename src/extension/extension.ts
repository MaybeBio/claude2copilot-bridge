import * as vscode from "vscode";
import type { ClaudeSessionRef } from "../core/claude/reader";
import { BridgeChatViewProvider } from "./chat/bridge-chat-view";
import { registerBridgeParticipant } from "./chat/participant";
import { registerCommands } from "./commands";
import { getConfig, type BridgeConfig } from "./config";
import { initLogging, log } from "./log";
import { resolveExtensionPaths, type ExtensionPaths } from "./paths";
import { ClaudeTreeProvider } from "./views/claude-tree";
import { CopilotTreeProvider } from "./views/copilot-tree";

export function activate(context: vscode.ExtensionContext): void {
  initLogging();
  log("extension activated");
  let lastReport: string | undefined;

  const readConfig = (): BridgeConfig =>
    getConfig(vscode.workspace.getConfiguration("claude2copilot"));

  const getPaths = (): ExtensionPaths => {
    const cfg = readConfig();
    return resolveExtensionPaths({
      globalStorageFsPath: context.globalStorageUri.fsPath,
      claudeProjectsDir: cfg.claudeProjectsDir || undefined,
      copilotUserDataDir: cfg.copilotUserDataDir || undefined,
    });
  };

  const claudeTree = new ClaudeTreeProvider(() => getPaths().claudeProjectsDir);
  const copilotTree = new CopilotTreeProvider(() => getPaths().copilotUserDataDir);
  const bridgeChat = new BridgeChatViewProvider(context, { getPaths, getConfig: readConfig });

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(BridgeChatViewProvider.viewType, bridgeChat, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.window.registerTreeDataProvider("claude2copilot.claudeSessions", claudeTree),
    vscode.window.registerTreeDataProvider("claude2copilot.copilotSessions", copilotTree),
  );

  registerBridgeParticipant(context, { getPaths, getConfig: readConfig });

  registerCommands(context, {
    getPaths,
    getConfig: readConfig,
    refresh: async () => {
      await Promise.all([claudeTree.refresh(), copilotTree.refresh()]);
    },
    getLastReport: () => lastReport,
    setLastReport: (file) => {
      lastReport = file;
    },
    openBridgeSession: async (ref: ClaudeSessionRef) => {
      await bridgeChat.openSession(ref);
    },
  });

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("claude2copilot")) {
        void claudeTree.refresh();
        void copilotTree.refresh();
      }
    }),
  );

  void claudeTree.refresh();
  void copilotTree.refresh();
}

export function deactivate(): void {}
