import type { CanonicalEntry, CanonicalSession } from "../model";

export function nextEntryId(entries: CanonicalEntry[], offset = 0): string {
  let max = -1 + offset;
  for (const e of entries) {
    const m = /^e(\d+)$/.exec(e.id);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `e${max + 1}`;
}

/** Merge a Claude transcript with locally appended continuation turns, renumbering duplicate ids. */
export function mergeWithContinuation(
  session: CanonicalSession,
  appended: CanonicalEntry[],
): { merged: CanonicalSession; appended: CanonicalEntry[] } {
  const baseEntries: CanonicalEntry[] = session.entries.map((e, i) => ({ ...e, id: e.id || `e${i}` }));
  const used = new Set(baseEntries.map((e) => e.id));
  const fixed: CanonicalEntry[] = [];
  for (const entry of appended) {
    let id = entry.id;
    if (!id || used.has(id)) {
      id = nextEntryId([...baseEntries, ...fixed]);
    }
    used.add(id);
    fixed.push({ ...entry, id });
  }
  return {
    merged: { ...session, entries: [...baseEntries, ...fixed] },
    appended: fixed,
  };
}
