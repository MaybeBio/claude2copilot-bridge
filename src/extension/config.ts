import type * as vscode from "vscode";

export interface BridgeConfig {
  claudeProjectsDir: string;
  copilotUserDataDir: string;
  contextMaxChars: number;
  contextTailEntries: number;
  experimentalNativeWrite: boolean;
  backupBeforeWrite: boolean;
}

export function getConfig(cfg: vscode.WorkspaceConfiguration): BridgeConfig {
  return {
    claudeProjectsDir: String(cfg.get("claudeProjectsDir") ?? "").trim(),
    copilotUserDataDir: String(cfg.get("copilotUserDataDir") ?? "").trim(),
    contextMaxChars: Number(cfg.get("contextMaxChars") ?? 24000) || 24000,
    contextTailEntries: Number(cfg.get("contextTailEntries") ?? 20) || 20,
    experimentalNativeWrite: Boolean(cfg.get("experimental.nativeWrite") ?? false),
    backupBeforeWrite: Boolean(cfg.get("backupBeforeWrite") ?? true),
  };
}
