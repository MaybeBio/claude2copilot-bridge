import { describe, expect, it } from "vitest";
import { BridgeChatViewProvider } from "../../src/extension/chat/bridge-chat-view";

describe("Bridge Chat webview", () => {
  it("posts the send message to the extension when the user sends", () => {
    const provider = new BridgeChatViewProvider(
      { globalState: { get: () => undefined, update: async () => undefined } } as any,
      { getPaths: () => ({}) as any, getConfig: () => ({}) as any },
    );
    const html = (provider as any).renderHtml({ cspSource: "vscode-resource:" });
    expect(html).toContain('vscode.postMessage({ type: "send", text, modelId })');
    expect(html).toContain("Thinking with");
  });
});
