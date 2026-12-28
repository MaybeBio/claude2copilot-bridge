import * as vscode from "vscode";
import { decodeProjectSlug } from "../../core/claude/paths";
import { discoverClaudeSessions, type ClaudeSessionRef } from "../../core/claude/reader";
import {
  buildClaudeTree,
  type ClaudeProjectGroup,
} from "./tree-model";

export type ClaudeNode =
  | { kind: "project"; group: ClaudeProjectGroup }
  | { kind: "session"; ref: ClaudeSessionRef };

export class ClaudeTreeProvider implements vscode.TreeDataProvider<ClaudeNode> {
  private readonly emitter = new vscode.EventEmitter<ClaudeNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private groups: ClaudeProjectGroup[] = [];

  constructor(private readonly projectsDir: () => string) {}

  async refresh(): Promise<void> {
    this.groups = buildClaudeTree(await discoverClaudeSessions(this.projectsDir()));
    this.emitter.fire(undefined);
  }

  getTreeData(): ClaudeProjectGroup[] {
    return this.groups;
  }

  getChildren(element?: ClaudeNode): ClaudeNode[] {
    if (!element) return this.groups.map((group) => ({ kind: "project", group }));
    if (element.kind === "project") {
      return element.group.sessions.map((ref) => ({ kind: "session", ref }));
    }
    return [];
  }

  getTreeItem(node: ClaudeNode): vscode.TreeItem {
    if (node.kind === "project") {
      const label = node.group.cwd ?? decodeProjectSlug(node.group.slug);
      const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.Expanded);
      item.description = `${node.group.sessions.length} sessions`;
      item.tooltip = node.group.slug;
      item.contextValue = "claudeProject";
      return item;
    }
    const ref = node.ref;
    const item = new vscode.TreeItem(ref.title ?? ref.sessionId, vscode.TreeItemCollapsibleState.None);
    item.description = ref.updatedAt ? ref.updatedAt.slice(0, 16).replace("T", " ") : "";
    item.tooltip = ref.path;
    item.contextValue = "claudeSession";
    item.command = {
      command: "claude2copilot.importSession",
      title: "Open in Bridge Chat",
      arguments: [node],
    };
    return item;
  }
}
