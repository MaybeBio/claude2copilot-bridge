export type CanonicalRole = "user" | "assistant" | "tool" | "system";

export type EntryKind =
  | "text"
  | "reasoning"
  | "tool-call"
  | "tool-result"
  | "image"
  | "attachment"
  | "unknown";

export interface CanonicalTool {
  callId: string;
  name?: string;
  arguments?: unknown;
  success?: boolean;
  result?: string;
}

export interface CanonicalEntry {
  id: string;
  role: CanonicalRole;
  kind: EntryKind;
  timestamp?: string;
  text?: string;
  tool?: CanonicalTool;
  model?: string;
  native?: unknown;
}

export interface CanonicalSession {
  source: "claude" | "copilot";
  sourceSessionId: string;
  title?: string;
  cwd?: string;
  createdAt?: string;
  updatedAt?: string;
  model?: string;
  entries: CanonicalEntry[];
}

export interface ConversionIssue {
  code: string;
  message: string;
  entryId?: string;
  count?: number;
}

export function mergeIssues(issues: ConversionIssue[]): ConversionIssue[] {
  const byKey = new Map<string, ConversionIssue>();
  for (const issue of issues) {
    const key = `${issue.code}|${issue.entryId ?? ""}`;
    const existing = byKey.get(key);
    if (existing) {
      existing.count = (existing.count ?? 1) + (issue.count ?? 1);
    } else {
      byKey.set(key, { ...issue, count: issue.count ?? 1 });
    }
  }
  return [...byKey.values()];
}
