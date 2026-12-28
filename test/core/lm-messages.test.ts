import { describe, expect, it } from "vitest";
import {
  entriesToLmMessages,
  fitLmMessages,
} from "../../src/core/convert/lm-messages";
import type { CanonicalEntry } from "../../src/core/model";

describe("entriesToLmMessages", () => {
  it("keeps multi-turn structure and folds tool calls into assistant turns", () => {
    const entries: CanonicalEntry[] = [
      { id: "e0", role: "user", kind: "text", text: "Fix login" },
      { id: "e1", role: "assistant", kind: "reasoning", text: "plan" },
      { id: "e2", role: "assistant", kind: "text", text: "Checking" },
      {
        id: "e3",
        role: "tool",
        kind: "tool-call",
        tool: { callId: "c1", name: "Bash", arguments: { command: "ls" }, success: true, result: "ok" },
      },
      { id: "e4", role: "user", kind: "text", text: "Next" },
      { id: "e5", role: "assistant", kind: "text", text: "Done" },
    ];
    const messages = entriesToLmMessages(entries);
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(messages[0].text).toBe("Fix login");
    expect(messages[1].text).toContain("Checking");
    expect(messages[1].text).toContain("Bash");
    expect(messages[1].text).toContain("ok");
    expect(messages[2].text).toBe("Next");
    expect(messages[3].text).toBe("Done");
  });

  it("merges consecutive same-role entries", () => {
    const messages = entriesToLmMessages([
      { id: "e0", role: "user", kind: "text", text: "a" },
      { id: "e1", role: "user", kind: "text", text: "b" },
    ]);
    expect(messages).toEqual([{ role: "user", text: "a\n\nb" }]);
  });
});

describe("fitLmMessages", () => {
  it("keeps everything when under budget", () => {
    const messages = [
      { role: "user" as const, text: "hello" },
      { role: "assistant" as const, text: "hi" },
    ];
    expect(fitLmMessages(messages, 100)).toEqual({ messages, omitted: 0 });
  });

  it("keeps the first user message and recent turns within budget", () => {
    const messages = [
      { role: "user" as const, text: "task " + "a".repeat(100) },
      { role: "assistant" as const, text: "m1 " + "b".repeat(500) },
      { role: "user" as const, text: "m2 " + "c".repeat(500) },
      { role: "assistant" as const, text: "latest" },
    ];
    const result = fitLmMessages(messages, 300);
    expect(result.omitted).toBeGreaterThan(0);
    expect(result.messages[0].text).toContain("task");
    expect(result.messages[result.messages.length - 1].text).toBe("latest");
    const total = result.messages.reduce((s, m) => s + m.text.length, 0);
    expect(total).toBeLessThanOrEqual(300);
  });
});
