import os from "node:os";
import path from "node:path";

/** v1 runs as a workspace extension on the Linux remote host (vscode-server). */
export function defaultUserDataDir(homeDir?: string): string {
  return path.join(homeDir ?? os.homedir(), ".vscode-server", "data", "User");
}

export function workspaceStorageRoot(userDataDir: string): string {
  return path.join(userDataDir, "workspaceStorage");
}

export function globalStorageRoot(userDataDir: string): string {
  return path.join(userDataDir, "globalStorage");
}

export function sessionStoreDbPath(userDataDir: string): string {
  return path.join(globalStorageRoot(userDataDir), "github.copilot-chat", "session-store.db");
}

export function transcriptsDir(workspaceStorageDir: string): string {
  return path.join(workspaceStorageDir, "GitHub.copilot-chat", "transcripts");
}
