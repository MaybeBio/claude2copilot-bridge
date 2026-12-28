import { describe, expect, it } from "vitest";
import {
  extractSessionIdFromText,
  renderChatHistoryMarkdown,
  renderHistoryPage,
  sessionMarker,
} from "../../src/core/convert/chat-history";
import { mergeWithContinuation, nextEntryId } from "../../src/core/convert/session-merge";
import type { CanonicalEntry, CanonicalSession } from "../../src/core/model";

function baseSession(): CanonicalSession {
  return {
    source: "claude",
    sourceSessionId: "sess-1",
    title: "LSY_surpass",
    cwd: "/data2/demo",
    entries: [
      { id: "e0", role: "user", kind: "text", text: "fix login" },
      { id: "e1", role: "assistant", kind: "reasoning", text: "think" },
      { id: "e2", role: "assistant", kind: "text", text: "checking" },
      { id: "e3", role: "tool", kind: "tool-call", tool: { callId: "c1", name: "Bash", arguments: { command: "ls" }, success: true, result: "ok" } },
    ],
  };
}

describe("session marker", () => {
  it("round-trips session ids", () => {
    expect(extractSessionIdFromText(`foo\n${sessionMarker("abc-123")}\nbar`)).toBe("abc-123");
    expect(extractSessionIdFromText("no marker")).toBeUndefined();
  });
});

describe("renderChatHistoryMarkdown", () => {
  it("renders grouped turns with separate User/Assistant labels, collapsible reasoning and tools", () => {
    const md = renderChatHistoryMarkdown(baseSession());
    expect(md).toContain("LSY_surpass");
    expect(md).toContain("**User**");
    expect(md).toContain("fix login");
    expect(md).toContain("**Assistant**");
    expect(md).toContain("checking");
    expect(md).toContain("<summary>reasoning (1 parts");
    expect(md).toContain("<summary>tools (1): Bash</summary>");
    expect(md).toContain("**Bash** (ok)");
    expect(md).toContain('"command":"ls"');
    expect(md).toContain("Model context");
  });

  it("paginates long histories so the newest page stays bounded", () => {
    const entries: CanonicalEntry[] = [];
    for (let i = 0; i < 25; i++) {
      entries.push({ id: `u${i}`, role: "user", kind: "text", text: `question ${i}` });
      entries.push({ id: `a${i}`, role: "assistant", kind: "text", text: `answer ${i}` });
    }
    const s = baseSession();
    s.entries = entries;
    const p1 = renderHistoryPage(s, { page: 1, pageSize: 5 });
    expect(p1.totalTurns).toBe(25);
    expect(p1.totalPages).toBe(5);
    expect(p1.markdown).toContain("question 24");
    expect(p1.markdown).toContain("answer 20");
    expect(p1.markdown).not.toContain("question 0");
    expect(p1.markdown).toContain("/history 2");

    const p2 = renderHistoryPage(s, { page: 2, pageSize: 5 });
    expect(p2.markdown).toContain("question 19");
    expect(p2.markdown).not.toContain("question 24");
    const p5 = renderHistoryPage(s, { page: 5, pageSize: 5 });
    expect(p5.markdown).toContain("question 0");
    expect(p5.markdown).toContain("/history 1");
  });

  it("collapses Claude compaction summaries instead of dumping them inline", () => {
    const s = baseSession();
    s.entries = [
      {
        id: "e0",
        role: "user",
        kind: "text",
        text: "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation. " + "s".repeat(5000),
      },
      { id: "e1", role: "assistant", kind: "text", text: "ok" },
    ];
    const md = renderChatHistoryMarkdown(s);
    expect(md).toContain("<summary>Claude compaction summary");
    expect(md).not.toContain("s".repeat(2500));
  });
});

describe("mergeWithContinuation", () => {
  it("appends new turns after the original history and renumbers duplicate ids", () => {
    const appended: CanonicalEntry[] = [
      { id: "e0", role: "user", kind: "text", text: "new question" },
      { id: "e99", role: "assistant", kind: "text", text: "new answer" },
    ];
    const { merged, appended: fixed } = mergeWithContinuation(baseSession(), appended);
    expect(merged.entries.map((e) => e.text ?? e.kind)).toEqual([
      "fix login",
      "think",
      "checking",
      "tool-call",
      "new question",
      "new answer",
    ]);
    expect(merged.entries.slice(4).map((e) => e.id)).toEqual(["e4", "e99"]);
    expect(fixed).toHaveLength(2);
    expect(nextEntryId(merged.entries)).toBe("e100");
  });
});
