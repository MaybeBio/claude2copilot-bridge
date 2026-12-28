import { describe, expect, it, vi } from "vitest";
import { openChatWithHandoff } from "../../src/extension/chat/open-chat";
import { buildClaudeTree } from "../../src/extension/views/tree-model";
import type { ClaudeSessionRef } from "../../src/core/claude/reader";

describe("openChatWithHandoff", () => {
  it("prefills the chat input via workbench.action.chat.open", async () => {
    const executeCommand = vi.fn(async () => undefined);
    const writeClipboard = vi.fn(async () => undefined);
    const result = await openChatWithHandoff("hello handoff", { executeCommand, writeClipboard });
    expect(result).toBe("prefilled");
    expect(executeCommand).toHaveBeenCalledTimes(1);
    expect(executeCommand).toHaveBeenCalledWith("workbench.action.chat.open", {
      query: "hello handoff",
      isPartialQuery: true,
    });
    expect(writeClipboard).not.toHaveBeenCalled();
  });

  it("falls back to clipboard and opening chat when the prefill command fails", async () => {
    const executeCommand = vi
      .fn()
      .mockRejectedValueOnce(new Error("command failed"))
      .mockResolvedValueOnce(undefined);
    const writeClipboard = vi.fn(async () => undefined);
    const result = await openChatWithHandoff("hello handoff", { executeCommand, writeClipboard });
    expect(result).toBe("clipboard");
    expect(writeClipboard).toHaveBeenCalledWith("hello handoff");
    expect(executeCommand).toHaveBeenLastCalledWith("workbench.action.chat.open");
  });
});

describe("buildClaudeTree", () => {
  function ref(sessionId: string, projectSlug: string, updatedAt: string): ClaudeSessionRef {
    return { sessionId, path: `/p/${projectSlug}/${sessionId}.jsonl`, projectSlug, updatedAt, mtimeMs: 0, size: 0 };
  }

  it("groups by project slug and sorts sessions and groups newest first", () => {
    const groups = buildClaudeTree([
      ref("s1", "-data2-a", "2026-01-01T00:00:00.000Z"),
      ref("s2", "-data2-b", "2026-01-03T00:00:00.000Z"),
      ref("s3", "-data2-a", "2026-01-02T00:00:00.000Z"),
    ]);
    expect(groups.map((g) => g.slug)).toEqual(["-data2-b", "-data2-a"]);
    expect(groups[1].sessions.map((s) => s.sessionId)).toEqual(["s3", "s1"]);
  });
});
