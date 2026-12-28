import os from "node:os";
import path from "node:path";

export function defaultClaudeProjectsDir(homeDir?: string): string {
  return path.join(homeDir ?? os.homedir(), ".claude", "projects");
}

export function encodeProjectSlug(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, "-");
}

export function decodeProjectSlug(slug: string): string {
  return `/${slug.replace(/^-/, "").replace(/-/g, "/")}`;
}

export function claudeSessionPath(projectsDir: string, cwd: string, sessionId: string): string {
  if (!sessionId || sessionId.includes("/") || sessionId.includes("\\") || sessionId.includes("..")) {
    throw new Error("invalid session id");
  }
  return path.join(projectsDir, encodeProjectSlug(cwd), `${sessionId}.jsonl`);
}
