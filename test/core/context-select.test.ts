import { describe, expect, it } from "vitest";
import {
  buildModelContext,
  formatContextNote,
  selectEntriesForContext,
} from "../../src/core/convert/context-select";
import type { CanonicalEntry } from "../../src/core/model";

function conversation(turns: number): CanonicalEntry[] {
  const entries: CanonicalEntry[] = [];
  for (let i = 0; i < turns; i++) {
    entries.push({ id: `u${i}`, role: "user", kind: "text", text: `question ${i}` });
    entries.push({ id: `a${i}`, role: "assistant", kind: "text", text: `answer ${i}` });
  }
  return entries;
}

describe("selectEntriesForContext", () => {
  it("keeps everything when the session is short", () => {
    const entries = conversation(3);
    const sel = selectEntriesForContext(entries, 10);
    expect(sel.entries).toHaveLength(6);
    expect(sel.omittedEntries).toBe(0);
    expect(sel.totalUserTurns).toBe(3);
  });

  it("keeps the opening task intent plus the last N turns", () => {
    const entries = conversation(25);
    const sel = selectEntriesForContext(entries, 3);
    expect(sel.totalUserTurns).toBe(25);
    expect(sel.includedUserTurns).toBe(4);
    expect(sel.omittedEntries).toBe((25 - 4) * 2);
    const ids = sel.entries.map((e) => e.id);
    expect(ids.slice(0, 2)).toEqual(["u0", "a0"]);
    expect(ids.slice(2)).toEqual(["u22", "a22", "u23", "a23", "u24", "a24"]);
  });

  it("tailTurns <= 0 selects all entries", () => {
    const entries = conversation(25);
    const sel = selectEntriesForContext(entries, 0);
    expect(sel.entries).toHaveLength(50);
    expect(sel.omittedEntries).toBe(0);
  });
});

describe("buildModelContext", () => {
  it("reports stats and clips/omits honestly", () => {
    const entries = conversation(30);
    entries.push({
      id: "tool",
      role: "tool",
      kind: "tool-call",
      tool: { callId: "c1", name: "Bash", arguments: { cmd: "x" }, success: true, result: "r".repeat(5000) },
    });
    const built = buildModelContext(entries, { tailTurns: 2, maxInputTokens: 8000 });
    expect(built.stats.totalUserTurns).toBe(30);
    expect(built.stats.includedUserTurns).toBe(3);
    expect(built.stats.omittedEntries).toBeGreaterThan(0);
    expect(built.stats.toolEntriesClipped).toBe(1);
    expect(built.stats.chars).toBeGreaterThan(0);
    expect(built.stats.chars).toBeLessThanOrEqual(built.stats.budgetChars);
    expect(built.messages[0].text).toContain("question 0");
    expect(built.messages.some((m) => m.text.includes("question 29"))).toBe(true);

    const note = formatContextNote(built.stats, "Test Model");
    expect(note).toContain("context sent to Test Model");
    expect(note).toContain("tokens (est.");
    expect(note).toContain("tool outputs clipped");
    expect(note).toContain("turns 3/30");
  });

  it("drops messages when the selected turns exceed a small window", () => {
    const entries: CanonicalEntry[] = [];
    for (let i = 0; i < 10; i++) {
      entries.push({ id: `u${i}`, role: "user", kind: "text", text: `q${i} ` + "x".repeat(3000) });
      entries.push({ id: `a${i}`, role: "assistant", kind: "text", text: `a${i} ` + "y".repeat(3000) });
    }
    const built = buildModelContext(entries, { tailTurns: 10, maxInputTokens: 1000 });
    expect(built.stats.chars).toBeLessThanOrEqual(built.stats.budgetChars);
    expect(built.stats.omittedMessagesByBudget).toBeGreaterThan(0);
    expect(formatContextNote(built.stats, "Tiny")).toContain("dropped to fit 1000-token window");
  });
});
