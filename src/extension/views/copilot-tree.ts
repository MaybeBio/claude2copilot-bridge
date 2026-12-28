import * as vscode from "vscode";
import { discoverCopilotSessions, type CopilotSessionRef } from "../../core/copilot/discovery";
import { buildCopilotTree, type CopilotGroup } from "./tree-model";

export type CopilotNode =
  | { kind: "group"; group: CopilotGroup }
  | { kind: "session"; ref: CopilotSessionRef };

export class CopilotTreeProvider implements vscode.TreeDataProvider<CopilotNode> {
  private readonly emitter = new vscode.EventEmitter<CopilotNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private groups: CopilotGroup[] = [];

  constructor(private readonly userDataDir: () => string) {}

  async refresh(): Promise<void> {
    this.groups = buildCopilotTree(await discoverCopilotSessions(this.userDataDir()));
    this.emitter.fire(undefined);
  }

  getTreeData(): CopilotGroup[] {
    return this.groups;
  }

  getChildren(element?: CopilotNode): CopilotNode[] {
    if (!element) return this.groups.map((group) => ({ kind: "group", group }));
    if (element.kind === "group") {
      return element.group.sessions.map((ref) => ({ kind: "session", ref }));
    }
    return [];
  }

  getTreeItem(node: CopilotNode): vscode.TreeItem {
    if (node.kind === "group") {
      const item = new vscode.TreeItem(node.group.storageId, vscode.TreeItemCollapsibleState.Expanded);
      item.description = `${node.group.sessions.length} sessions`;
      item.contextValue = "copilotGroup";
      return item;
    }
    const ref = node.ref;
    const item = new vscode.TreeItem(ref.title ?? ref.sessionId, vscode.TreeItemCollapsibleState.None);
    const badges: string[] = [];
    if (ref.hasTranscript) badges.push("transcript");
    if (ref.hasDbRow) badges.push("db");
    item.description = [ref.updatedAt?.slice(0, 16).replace("T", " "), ...badges].filter(Boolean).join(" · ");
    item.tooltip = ref.transcriptPath ?? ref.sessionId;
    item.contextValue = "copilotSession";
    item.command = {
      command: "claude2copilot.previewCopilotSession",
      title: "Preview",
      arguments: [node],
    };
    return item;
  }
}
