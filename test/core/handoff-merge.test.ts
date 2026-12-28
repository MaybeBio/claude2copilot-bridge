import { describe, expect, it } from "vitest";
import {
  appendNativeEntries,
  buildEntriesFromStoredTurns,
  extractAppendedQuestion,
  extractFromTranscriptAt,
  extractNativeHandoffTurns,
  findAssistantMatchIndex,
  findHandoffTurnIndex,
} from "../../src/core/convert/handoff-merge";
import { buildHandoffPrompt } from "../../src/core/convert/handoff";
import type { CanonicalEntry, CanonicalSession } from "../../src/core/model";

function handoffUserEntry(sessionId: string, appendedQuestion?: string): CanonicalEntry {
  const session: CanonicalSession = {
    source: "claude",
    sourceSessionId: sessionId,
    title: "Benchmark2",
    cwd: "/data2/demo",
    entries: [{ id: "e0", role: "user", kind: "text", text: "original task" }],
  };
  const { prompt } = buildHandoffPrompt(session, { maxChars: 24000, tailEntries: 20 });
  return {
    id: "u0",
    role: "user",
    kind: "text",
    text: appendedQuestion ? `${prompt}\n\n${appendedQuestion}` : prompt,
    timestamp: "2026-12-23T00:00:00.000Z",
  };
}

describe("extractNativeHandoffTurns", () => {
  it("drops the handoff prompt and keeps turns after it", () => {
    const entries: CanonicalEntry[] = [
      handoffUserEntry("ccdcbd7b-9e33-426f-818a-16c30ccd9970"),
      { id: "a1", role: "assistant", kind: "text", text: "native answer", timestamp: "2026-12-23T00:01:00.000Z" },
      { id: "u2", role: "user", kind: "text", text: "follow up", timestamp: "2026-12-23T00:02:00.000Z" },
      { id: "a2", role: "assistant", kind: "text", text: "second answer", timestamp: "2026-12-23T00:03:00.000Z" },
    ];
    const result = extractNativeHandoffTurns(entries, "ccdcbd7b-9e33-426f-818a-16c30ccd9970");
    expect(result).toBeTruthy();
    expect(result!.entries.map((e) => e.text)).toEqual(["native answer", "follow up", "second answer"]);
    expect(result!.appendedQuestion).toBeUndefined();
  });

  it("recovers a question appended after the instruction tail", () => {
    const entries: CanonicalEntry[] = [
      handoffUserEntry("sess-1", "请解释 score.py 每个函数"),
      { id: "a1", role: "assistant", kind: "text", text: "answer", timestamp: "2026-12-23T00:01:00.000Z" },
    ];
    const result = extractNativeHandoffTurns(entries, "sess-1");
    expect(result!.appendedQuestion).toBe("请解释 score.py 每个函数");
    expect(result!.entries.map((e) => e.text)).toEqual(["请解释 score.py 每个函数", "answer"]);
  });

  it("returns undefined when no handoff marker matches", () => {
    const entries: CanonicalEntry[] = [
      { id: "u0", role: "user", kind: "text", text: "just a normal message" },
    ];
    expect(extractNativeHandoffTurns(entries, "sess-x")).toBeUndefined();
  });
});

describe("appendNativeEntries", () => {
  it("appends native entries and renumbers colliding ids", () => {
    const base: CanonicalEntry[] = [
      { id: "e0", role: "user", kind: "text", text: "a" },
      { id: "e1", role: "assistant", kind: "text", text: "b" },
    ];
    const native: CanonicalEntry[] = [
      { id: "e0", role: "user", kind: "text", text: "native q" },
      { id: "h1", role: "assistant", kind: "text", text: "native a" },
    ];
    const result = appendNativeEntries(base, native);
    expect(result.map((e) => e.text)).toEqual(["a", "b", "native q", "native a"]);
    expect(result.map((e) => e.id)).toEqual(["e0", "e1", "e2", "h1"]);
  });
});

describe("session-store fallback helpers", () => {
  it("finds the handoff turn by marker within stored user messages", () => {
    const turns = [
      { userMessage: "hello", assistantResponse: "hi" },
      { userMessage: "[claude2copilot handoff] source=sess-1 cwd=/data2/demo\n...body...", assistantResponse: "reply" },
    ];
    expect(findHandoffTurnIndex(turns, "sess-1")).toBe(1);
    expect(findHandoffTurnIndex(turns, "other")).toBe(-1);
  });

  it("recovers an appended question from the handoff prompt", () => {
    expect(
      extractAppendedQuestion("... context and continue with the user's next request in this chat.\n\n帮我看看 score.py"),
    ).toBe("帮我看看 score.py");
    expect(
      extractAppendedQuestion("... context and continue with the user's next request in this chat.\n"),
    ).toBeUndefined();
  });

  it("matches the transcript assistant reply to the stored assistant response", () => {
    const entries: CanonicalEntry[] = [
      { id: "e0", role: "user", kind: "text", text: "old" },
      { id: "e1", role: "assistant", kind: "text", text: "Old reply unrelated." },
      { id: "e2", role: "assistant", kind: "text", text: "要将 claude2copilot-session-bridge 发布到 VS Code Marketplace，按下面步骤操作即可" },
      { id: "e3", role: "user", kind: "text", text: "现在就开始操作" },
    ];
    expect(
      findAssistantMatchIndex(entries, "要将 claude2copilot-session-bridge 发布到 VS Code Marketplace，按下面步骤操作即可。\n更多细节"),
    ).toBe(2);
    expect(findAssistantMatchIndex(entries, "completely different response text that is long enough")).toBe(-1);
    expect(findAssistantMatchIndex(entries, "")).toBe(-1);
  });

  it("extracts transcript entries from the matched assistant reply, prepending the appended question", () => {
    const entries: CanonicalEntry[] = [
      { id: "e0", role: "assistant", kind: "text", text: "native reply" },
      { id: "e1", role: "user", kind: "text", text: "follow up" },
      { id: "e2", role: "assistant", kind: "text", text: "second reply" },
    ];
    const out = extractFromTranscriptAt(entries, 0, "解释一下", "2026-12-28T10:39:28.000Z");
    expect(out.map((e) => [e.role, e.text])).toEqual([
      ["user", "解释一下"],
      ["assistant", "native reply"],
      ["user", "follow up"],
      ["assistant", "second reply"],
    ]);
    expect(out.map((e) => e.id)).toEqual(["h0", "h1", "h2", "h3"]);
  });

  it("rebuilds entries from stored turns when no transcript is available", () => {
    const turns = [
      { userMessage: "handoff prompt", assistantResponse: "first reply", timestamp: "t1" },
      { userMessage: "follow up", assistantResponse: "second reply", timestamp: "t2" },
    ];
    const out = buildEntriesFromStoredTurns(turns, 0, "appended q");
    expect(out.map((e) => [e.role, e.text])).toEqual([
      ["user", "appended q"],
      ["assistant", "first reply"],
      ["user", "follow up"],
      ["assistant", "second reply"],
    ]);
  });
});
