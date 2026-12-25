import { get, set, del, keys } from 'idb-keyval';

export interface ResumeJournalEntry {
  key: string;
  tokenHash: string;
  fingerprint: string;
  fileName: string;
  fileSize: number;
  mimeType: string;
  sessionUri: string;
  uploadedBytes: number;
  updatedAt: number;
}

const PREFIX = 'ds_resume:';

export async function makeJournalKey(tokenHash: string, fingerprint: string): Promise<string> {
  return `${PREFIX}${tokenHash}:${fingerprint}`;
}

export async function saveJournalEntry(entry: ResumeJournalEntry): Promise<void> {
  try {
    await set(entry.key, entry);
  } catch {
    // ignore IndexedDB quota/private mode errors
  }
}

export async function loadJournalEntry(key: string): Promise<ResumeJournalEntry | null> {
  try {
    const entry = await get<ResumeJournalEntry>(key);
    if (!entry) return null;
    // Google Drive resumable sessions expire after ~7 days
    if (Date.now() - entry.updatedAt > 6 * 24 * 60 * 60 * 1000) {
      await del(key);
      return null;
    }
    return entry;
  } catch {
    return null;
  }
}

export async function removeJournalEntry(key: string): Promise<void> {
  try {
    await del(key);
  } catch {
    // ignore
  }
}

export async function listPendingJournalEntries(tokenHash: string): Promise<ResumeJournalEntry[]> {
  try {
    const allKeys = await keys();
    const matching = allKeys.filter(
      k => typeof k === 'string' && k.startsWith(`${PREFIX}${tokenHash}:`)
    ) as string[];
    const entries: ResumeJournalEntry[] = [];
    for (const k of matching) {
      const e = await loadJournalEntry(k);
      if (e && e.uploadedBytes > 0 && e.uploadedBytes < e.fileSize) {
        entries.push(e);
      }
    }
    return entries.sort((a, b) => b.updatedAt - a.updatedAt);
  } catch {
    return [];
  }
}
