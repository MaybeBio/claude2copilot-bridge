import type { CanonicalSession, ConversionIssue } from "../model";

export function convertCopilotToClaude(session: CanonicalSession): {
  session: CanonicalSession;
  issues: ConversionIssue[];
} {
  const issues: ConversionIssue[] = [];
  if (!session.cwd || !session.cwd.trim()) {
    issues.push({ code: "missing-cwd", message: "session has no cwd; cannot choose Claude project directory" });
  }
  if (session.entries.length === 0) {
    issues.push({ code: "empty-session", message: "session has no entries" });
  }
  return { session, issues };
}
