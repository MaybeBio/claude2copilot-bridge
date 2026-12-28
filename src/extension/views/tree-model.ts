import type { ClaudeSessionRef } from "../../core/claude/reader";
import type { CopilotSessionRef } from "../../core/copilot/discovery";

export interface ClaudeProjectGroup {
  slug: string;
  cwd?: string;
  sessions: ClaudeSessionRef[];
}

function timeOf(updatedAt: string | undefined, mtimeMs: number): number {
  const t = updatedAt ? Date.parse(updatedAt) : NaN;
  return Number.isNaN(t) ? mtimeMs : t;
}

export function buildClaudeTree(refs: ClaudeSessionRef[]): ClaudeProjectGroup[] {
  const bySlug = new Map<string, ClaudeProjectGroup>();
  for (const ref of refs) {
    let group = bySlug.get(ref.projectSlug);
    if (!group) {
      group = { slug: ref.projectSlug, cwd: ref.cwd, sessions: [] };
      bySlug.set(ref.projectSlug, group);
    }
    group.cwd ??= ref.cwd;
    group.sessions.push(ref);
  }
  const groups = [...bySlug.values()];
  for (const group of groups) {
    group.sessions.sort(
      (a, b) => timeOf(b.updatedAt, b.mtimeMs) - timeOf(a.updatedAt, a.mtimeMs),
    );
  }
  groups.sort((a, b) => groupTime(b) - groupTime(a));
  return groups;
}

function groupTime(group: ClaudeProjectGroup): number {
  const first = group.sessions[0];
  return first ? timeOf(first.updatedAt, first.mtimeMs) : 0;
}

export interface CopilotGroup {
  storageId: string;
  sessions: CopilotSessionRef[];
}

export function buildCopilotTree(refs: CopilotSessionRef[]): CopilotGroup[] {
  const byId = new Map<string, CopilotGroup>();
  const seen = new Set<string>();
  for (const ref of refs) {
    if (seen.has(ref.sessionId)) continue;
    seen.add(ref.sessionId);
    const storageId = ref.workspaceStorageId ?? "session-store";
    let group = byId.get(storageId);
    if (!group) {
      group = { storageId, sessions: [] };
      byId.set(storageId, group);
    }
    group.sessions.push(ref);
  }
  const groups = [...byId.values()];
  for (const group of groups) {
    group.sessions.sort(
      (a, b) => (Date.parse(b.updatedAt ?? "") || 0) - (Date.parse(a.updatedAt ?? "") || 0),
    );
  }
  groups.sort((a, b) => {
    const ta = Date.parse(b.sessions[0]?.updatedAt ?? "") || 0;
    const tb = Date.parse(a.sessions[0]?.updatedAt ?? "") || 0;
    return ta - tb;
  });
  return groups;
}
