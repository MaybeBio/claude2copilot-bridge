import * as vscode from "vscode";

let channel: vscode.OutputChannel | undefined;

export function initLogging(): void {
  if (!channel) channel = vscode.window.createOutputChannel("Claude <-> Copilot Bridge");
}

export function log(message: string): void {
  try {
    if (!channel) initLogging();
    channel?.appendLine(`[${new Date().toISOString()}] ${message}`);
  } catch {
    // logging must never break the flow
  }
}
