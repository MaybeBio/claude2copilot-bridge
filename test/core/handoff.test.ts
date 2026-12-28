import { describe, expect, it } from "vitest";
import { buildHandoffPrompt, renderSessionMarkdown } from "../../src/core/convert/handoff";
import type { CanonicalSession } from "../../src/core/model";

function makeSession(entries: CanonicalSession["entries"]): CanonicalSession {
  return {
    source: "claude",
    sourceSessionId: "sess-1",
    title: "Fix login",
    cwd: "/data2/demo",
    model: "claude-x",
    entries,
  };
}

describe("buildHandoffPrompt", () => {
  it("includes provenance, opening intent, tail, and truncates long tool results", () => {
    const longResult = "x".repeat(1500);
    const session = makeSession([
      { id: "e0", role: "user", kind: "text", text: "Fix login" },
      { id: "e1", role: "assistant", kind: "text", text: "Checking things" },
      {
        id: "e2",
        role: "tool",
        kind: "tool-call",
        tool: { callId: "c1", name: "Bash", arguments: { command: "ls" }, success: true, result: longResult },
      },
      { id: "e3", role: "user", kind: "text", text: "Now do the small task" },
      { id: "e4", role: "assistant", kind: "text", text: "Last assistant message" },
    ]);

    const { prompt, issues } = buildHandoffPrompt(session, { maxChars: 5000, tailEntries: 2 });

    expect(prompt.startsWith("[claude2copilot handoff]")).toBe(true);
    expect(prompt).toContain("source=sess-1");
    expect(prompt).toContain("cwd=/data2/demo");
    expect(prompt).toContain("Fix login");
    expect(prompt).toContain("Last assistant message");
    expect(prompt).toContain("Now do the small task");
    expect(prompt).toContain("Bash");
    expect(prompt).toContain("…");
    expect(prompt).not.toContain("x".repeat(600));
    expect(prompt.length).toBeLessThanOrEqual(5000);
    expect(prompt.toLowerCase()).toContain("continue");
    expect(issues.find((i) => i.code === "context-trimmed")).toBeUndefined();
    expect(issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "entry-truncated", count: 1 })]),
    );
  });

  it("honors contextMaxChars below 500 and reports the hard truncation", () => {
    const session = makeSession([
      { id: "e0", role: "user", kind: "text", text: "x".repeat(2000) },
      { id: "e1", role: "assistant", kind: "text", text: "y".repeat(2000) },
    ]);
    const { prompt, issues } = buildHandoffPrompt(session, { maxChars: 300, tailEntries: 1 });
    expect(prompt.length).toBeLessThanOrEqual(300);
    expect(issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "context-truncated-hard" })]),
    );
  });

  it("trims middle entries to stay within budget and reports context-trimmed", () => {
    const entries: CanonicalSession["entries"] = [];
    for (let i = 0; i < 30; i++) {
      entries.push({
        id: `e${i}`,
        role: i % 2 === 0 ? "user" : "assistant",
        kind: "text",
        text: `message number ${i} ` + "y".repeat(400),
      });
    }
    const session = makeSession(entries);
    const { prompt, issues } = buildHandoffPrompt(session, { maxChars: 3000, tailEntries: 2 });

    expect(prompt.length).toBeLessThanOrEqual(3000);
    expect(prompt).toContain("entries omitted");
    expect(prompt).toContain("message number 0");
    expect(prompt).toContain("message number 29");
    expect(issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "context-trimmed" })]),
    );
    const trimmed = issues.find((i) => i.code === "context-trimmed")!;
    expect(trimmed.count).toBeGreaterThan(0);
  });
});

describe("renderSessionMarkdown", () => {
  it("renders title and entries as markdown", () => {
    const md = renderSessionMarkdown(
      makeSession([
        { id: "e0", role: "user", kind: "text", text: "Fix login" },
        { id: "e1", role: "tool", kind: "tool-call", tool: { callId: "c1", name: "Bash", arguments: { command: "ls" } } },
      ]),
    );
    expect(md).toContain("# Fix login");
    expect(md).toContain("Fix login");
    expect(md).toContain("Bash");
  });
});
