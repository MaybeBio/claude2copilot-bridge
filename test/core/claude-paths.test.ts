import { describe, expect, it } from "vitest";
import {
  claudeSessionPath,
  decodeProjectSlug,
  defaultClaudeProjectsDir,
  encodeProjectSlug,
} from "../../src/core/claude/paths";

describe("Claude paths", () => {
  it("resolves default projects dir from home", () => {
    expect(defaultClaudeProjectsDir("/home/u")).toBe("/home/u/.claude/projects");
  });

  it("encodes cwd like Claude Code project directories", () => {
    expect(encodeProjectSlug("/data2/My_PhD_Program/04_Virtual_kidney/CURRENT_STATUS")).toBe(
      "-data2-My-PhD-Program-04-Virtual-kidney-CURRENT-STATUS",
    );
    expect(encodeProjectSlug("/data2/claude2copilot-session-manager/refers")).toBe(
      "-data2-claude2copilot-session-manager-refers",
    );
  });

  it("decodes slug for display", () => {
    expect(decodeProjectSlug("-data2-foo")).toBe("/data2/foo");
  });

  it("builds session path and rejects invalid ids", () => {
    expect(claudeSessionPath("/p", "/data2/foo", "abc-123")).toBe("/p/-data2-foo/abc-123.jsonl");
    expect(() => claudeSessionPath("/p", "/data2/foo", "../evil")).toThrow("invalid session id");
    expect(() => claudeSessionPath("/p", "/data2/foo", "")).toThrow("invalid session id");
  });
});
