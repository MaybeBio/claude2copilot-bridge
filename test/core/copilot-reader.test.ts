import { writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import {
  defaultUserDataDir,
  sessionStoreDbPath,
  transcriptsDir,
} from "../../src/core/copilot/paths";
import { parseCopilotTranscript } from "../../src/core/copilot/transcript-reader";

const fixture = path.join(__dirname, "..", "fixtures", "copilot-basic.jsonl");
const temps: string[] = [];

afterEach(async () => {
  while (temps.length) await rm(temps.pop()!, { recursive: true, force: true });
});

describe("Copilot paths", () => {
  it("derives Linux remote server layout", () => {
    expect(defaultUserDataDir("/home/u")).toBe("/home/u/.vscode-server/data/User");
    expect(sessionStoreDbPath("/u/User")).toBe(
      "/u/User/globalStorage/github.copilot-chat/session-store.db",
    );
    expect(transcriptsDir("/w/ws")).toBe("/w/ws/GitHub.copilot-chat/transcripts");
  });
});

describe("parseCopilotTranscript", () => {
  it("maps transcript events to canonical entries and issues", async () => {
    const { session, issues, meta } = await parseCopilotTranscript(fixture);

    expect(meta.sessionId).toBe("cs-1");
    expect(session.createdAt).toBe("2026-01-02T00:00:00.000Z");
    expect(session.source).toBe("copilot");
    expect(session.sourceSessionId).toBe("cs-1");

    expect(session.entries.map((e) => [e.role, e.kind])).toEqual([
      ["user", "text"],
      ["assistant", "reasoning"],
      ["tool", "tool-call"],
      ["user", "text"],
      ["assistant", "text"],
    ]);

    const call = session.entries.find((e) => e.kind === "tool-call")!;
    expect(call.tool).toMatchObject({
      callId: "call_1",
      name: "read_file",
      arguments: { filePath: "a.ts" },
      success: true,
      result: "file body",
    });

    expect(issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "attachments-dropped", count: 1 }),
        expect.objectContaining({ code: "unknown-event", count: 1 }),
        expect.objectContaining({ code: "invalid-json-row", count: 1 }),
      ]),
    );
  });

  it("emits a tool-result entry when completion has no matching call", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "c2c-copilot-"));
    temps.push(dir);
    const file = path.join(dir, "t.jsonl");
    await writeFile(
      file,
      [
        JSON.stringify({ type: "session.start", data: { sessionId: "cs-x", startTime: "2026-01-01T00:00:00.000Z" } }),
        JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "nope", success: false, result: { content: "boom" } } }),
      ].join("\n") + "\n",
    );
    const { session, issues } = await parseCopilotTranscript(file);
    expect(session.entries.map((e) => [e.role, e.kind])).toEqual([["tool", "tool-result"]]);
    expect(session.entries[0].tool).toMatchObject({ callId: "nope", success: false, result: "boom" });
    expect(issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "tool-result-unpaired", count: 1 })]),
    );
  });
});
