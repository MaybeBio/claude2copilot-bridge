import { createHash } from "node:crypto";
import type { CanonicalSession } from "../model";
import { readJsonFile, writeJsonFileAtomic } from "../storage";

export interface ExportRecord {
  copilotSessionId: string;
  claudeSessionId: string;
  claudePath: string;
  fingerprint: string;
  exportedAt: string;
}

export interface ImportRecord {
  claudeSessionId: string;
  fingerprint: string;
  importedAt: string;
}

export interface Manifest {
  version: 1;
  exports: Record<string, ExportRecord>;
  imports: Record<string, ImportRecord>;
}

export function emptyManifest(): Manifest {
  return { version: 1, exports: {}, imports: {} };
}

export function sessionFingerprint(session: CanonicalSession): string {
  return createHash("sha256").update(JSON.stringify(session.entries)).digest("hex");
}

export async function loadManifest(filePath: string): Promise<Manifest> {
  const raw = await readJsonFile<unknown>(filePath, undefined);
  if (
    !raw ||
    typeof raw !== "object" ||
    (raw as any).version !== 1 ||
    typeof (raw as any).imports !== "object" ||
    (raw as any).imports === null ||
    typeof (raw as any).exports !== "object" ||
    (raw as any).exports === null
  ) {
    return emptyManifest();
  }
  return raw as Manifest;
}

export async function saveManifest(filePath: string, manifest: Manifest): Promise<void> {
  await writeJsonFileAtomic(filePath, manifest);
}
