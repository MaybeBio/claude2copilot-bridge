import path from "node:path";
import { defaultClaudeProjectsDir } from "../core/claude/paths";
import { defaultUserDataDir } from "../core/copilot/paths";

export interface ExtensionPaths {
  claudeProjectsDir: string;
  copilotUserDataDir: string;
  extensionStorageDir: string;
  manifestPath: string;
  backupsDir: string;
  reportsDir: string;
}

export function deriveUserDataDir(globalStorageFsPath: string): string {
  return path.resolve(globalStorageFsPath, "..", "..");
}

export function resolveExtensionPaths(args: {
  globalStorageFsPath: string;
  claudeProjectsDir?: string;
  copilotUserDataDir?: string;
  homeDir?: string;
}): ExtensionPaths {
  const extensionStorageDir = args.globalStorageFsPath;
  return {
    claudeProjectsDir: args.claudeProjectsDir || defaultClaudeProjectsDir(args.homeDir),
    copilotUserDataDir:
      args.copilotUserDataDir || deriveUserDataDir(args.globalStorageFsPath) || defaultUserDataDir(),
    extensionStorageDir,
    manifestPath: path.join(extensionStorageDir, "state", "manifest.json"),
    backupsDir: path.join(extensionStorageDir, "backups"),
    reportsDir: path.join(extensionStorageDir, "reports"),
  };
}
