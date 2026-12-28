import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { discoverClaudeSessions, parseClaudeTranscript } from "../../src/core/claude/reader";

const fixturesDir = path.join(__dirname, "..", "fixtures");
const claudeFixture = path.join(fixturesDir, "claude-basic.jsonl");
const temps: string[] = [];

afterEach(async () => {
  while (temps.length) await rm(temps.pop()!, { recursive: true, force: true });
});

describe("parseClaudeTranscript", () => {
  it("parses main-chain entries, pairs tools, skips noise and reports issues", async () => {
    const { session, issues } = await parseClaudeTranscript(claudeFixture);

    expect(session.title).toBe("Fix login");
    expect(session.cwd).toBe("/data2/demo");
    expect(session.sourceSessionId).toBe("sess-1");
    expect(session.model).toBe("claude-x");
    expect(session.source).toBe("claude");

    expect(session.entries.map((e) => [e.role, e.kind])).toEqual([
      ["user", "text"],
      ["assistant", "reasoning"],
      ["assistant", "text"],
      ["tool", "tool-call"],
      ["user", "text"],
      ["user", "attachment"],
      ["user", "text"],
    ]);

    const toolEntry = session.entries.find((e) => e.kind === "tool-call")!;
    expect(toolEntry.tool).toMatchObject({
      callId: "call_1",
      name: "Bash",
      success: true,
      result: "ok",
    });
    expect(session.entries.filter((e) => e.role === "user" && e.text === "Fix login")).toHaveLength(1);
    expect(session.entries.some((e) => e.text === "sidechain text")).toBe(false);

    expect(issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "injected-message-skipped", count: 1 }),
        expect.objectContaining({ code: "invalid-json-row", count: 1 }),
        expect.objectContaining({ code: "attachment-placeholder", count: 1 }),
      ]),
    );
  });
});

describe("discoverClaudeSessions", () => {
  it("lists transcripts per project and ignores memory directory", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "c2c-claude-"));
    temps.push(dir);
    const projectDir = path.join(dir, "-data2-demo");
    await mkdir(projectDir, { recursive: true });
    await cp(claudeFixture, path.join(projectDir, "sess-1.jsonl"));
    await mkdir(path.join(dir, "memory"), { recursive: true });
    await cp(claudeFixture, path.join(dir, "memory", "note.jsonl"));

    const refs = await discoverClaudeSessions(dir);
    expect(refs).toHaveLength(1);
    expect(refs[0]).toMatchObject({
      sessionId: "sess-1",
      projectSlug: "-data2-demo",
      cwd: "/data2/demo",
      title: "Fix login",
    });
  });
});

describe("discoverClaudeSessions empty sessions", () => {
  it("skips metadata-only transcripts with no user/assistant content", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "c2c-empty-"));
    temps.push(dir);
    const projectDir = path.join(dir, "-data2-demo");
    await mkdir(projectDir, { recursive: true });
    await writeFile(
      path.join(projectDir, "empty-sess.jsonl"),
      [
        { type: "last-prompt", sessionId: "empty-sess" },
        { type: "system", subtype: "local_command", content: "<command-name>/resume</command-name>", sessionId: "empty-sess" },
        { type: "attachment", attachment: { type: "hook_success" }, cwd: "/data2/demo", sessionId: "empty-sess" },
      ].map((l) => JSON.stringify(l)).join("\n") + "\n",
    );
    await cp(claudeFixture, path.join(projectDir, "sess-1.jsonl"));
    const refs = await discoverClaudeSessions(dir);
    expect(refs.map((r) => r.sessionId)).toEqual(["sess-1"]);
  });
});

describe("Claude session titles", () => {
  async function parseLines(lines: unknown[]) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "c2c-title-"));
    temps.push(dir);
    const file = path.join(dir, "s.jsonl");
    await writeFile(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    return (await parseClaudeTranscript(file)).session;
  }

  it("prefers custom-title / agent-name over ai-title and first message", async () => {
    const session = await parseLines([
      { type: "ai-title", aiTitle: "auto title", sessionId: "s" },
      { type: "user", uuid: "u1", isSidechain: false, cwd: "/data2/x", sessionId: "s", message: { role: "user", content: "hello" } },
      { type: "custom-title", customTitle: "LSY_surpass", sessionId: "s" },
      { type: "agent-name", agentName: "LSY_surpass", sessionId: "s" },
      { type: "custom-title", customTitle: "renamed branch", sessionId: "s" },
    ]);
    expect(session.title).toBe("renamed branch");
  });

  it("uses agent-name when no custom-title exists", async () => {
    const session = await parseLines([
      { type: "agent-name", agentName: "my_branch", sessionId: "s" },
      { type: "ai-title", aiTitle: "auto title", sessionId: "s" },
    ]);
    expect(session.title).toBe("my_branch");
  });

  it("falls back to the first user message instead of a hash id", async () => {
    const session = await parseLines([
      { type: "user", uuid: "u1", isSidechain: false, cwd: "/data2/x", sessionId: "s", message: { role: "user", content: "<system-reminder>ignore</system-reminder>" } },
      { type: "user", uuid: "u2", isSidechain: false, cwd: "/data2/x", sessionId: "s", message: { role: "user", content: "Please fix the login flow" } },
    ]);
    expect(session.title).toBe("Please fix the login flow");
  });
});
