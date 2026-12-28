import path from "node:path";
import type { ConversionIssue } from "../core/model";
import { writeFileAtomic } from "../core/storage";

export function renderReport(title: string, summaryLines: string[], issues: ConversionIssue[]): string {
  const lines = [`# ${title}`, "", ...summaryLines.map((l) => `- ${l}`), ""];
  if (issues.length === 0) {
    lines.push("No conversion diagnostics.", "");
  } else {
    lines.push("## Diagnostics", "");
    for (const issue of issues) {
      lines.push(`- \`${issue.code}\` (${issue.count ?? 1}): ${issue.message}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

export async function recordReport(dir: string, name: string, markdown: string): Promise<string> {
  const safe = name.replace(/[^A-Za-z0-9._-]/g, "_");
  const file = path.join(dir, `${safe}.md`);
  await writeFileAtomic(file, markdown);
  return file;
}
