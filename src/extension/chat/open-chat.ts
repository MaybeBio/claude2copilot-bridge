export interface OpenChatDeps {
  executeCommand: (cmd: string, ...args: unknown[]) => Promise<unknown>;
  writeClipboard: (text: string) => Promise<void>;
}

export async function openChatWithHandoff(
  query: string,
  deps: OpenChatDeps,
): Promise<"prefilled" | "clipboard"> {
  try {
    await deps.executeCommand("workbench.action.chat.open", { query, isPartialQuery: true });
    return "prefilled";
  } catch {
    await deps.writeClipboard(query);
    await deps.executeCommand("workbench.action.chat.open");
    return "clipboard";
  }
}
