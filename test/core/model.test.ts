import { describe, expect, it } from "vitest";
import { mergeIssues } from "../../src/core/model";

describe("mergeIssues", () => {
  it("merges same code+entryId and sums counts", () => {
    const merged = mergeIssues([
      { code: "injected-message-skipped", message: "x", count: 2 },
      { code: "injected-message-skipped", message: "x", count: 3 },
      { code: "invalid-json-row", message: "y", count: 1 },
    ]);
    expect(merged).toEqual([
      { code: "injected-message-skipped", message: "x", count: 5 },
      { code: "invalid-json-row", message: "y", count: 1 },
    ]);
  });
});
