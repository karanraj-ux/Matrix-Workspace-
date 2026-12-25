import type {
  ClipboardDeviceRegister,
  ClipboardItem,
  DeviceDropFileItem,
  HlcTimestamp,
  SyncStatusState,
} from '../types/app';

export const HISTORY_LIMIT = 100;
const REGISTER_PREFIX = 'driveshield_clip_';
const DEVICE_ID_KEY = 'driveshield_device_id_v1';
const LOCAL_CACHE_KEY = 'driveshield_clip_cache_v1';
const MAX_LOCAL_TOMBSTONES = 40;

// ---------------------------------------------------------------------------
// Hybrid Logical Clock (HLC) helpers for lock-free multi-device ordering
// ---------------------------------------------------------------------------

export function compareHlc(a: HlcTimestamp, b: HlcTimestamp): number {
  if (a.wall !== b.wall) return a.wall - b.wall;
  if (a.logical !== b.logical) return a.logical - b.logical;
  return a.deviceId.localeCompare(b.deviceId);
}

export function tickHlc(prev: HlcTimestamp | null, deviceId: string): HlcTimestamp {
  const now = Date.now();
  if (!prev) return { wall: now, logical: 0, deviceId };
  if (now > prev.wall) return { wall: now, logical: 0, deviceId };
  return { wall: prev.wall, logical: prev.logical + 1, deviceId };
}

export function observeHlc(local: HlcTimestamp, remote: HlcTimestamp, deviceId: string): HlcTimestamp {
  const now = Date.now();
  const maxWall = Math.max(now, local.wall, remote.wall);
  let logical = 0;
  if (maxWall === local.wall && maxWall === remote.wall) {
    logical = Math.max(local.logical, remote.logical) + 1;
  } else if (maxWall === local.wall) {
    logical = local.logical + 1;
  } else if (maxWall === remote.wall) {
    logical = remote.logical + 1;
  }
  return { wall: maxWall, logical, deviceId };
}

// ---------------------------------------------------------------------------
// Device identity & content classification
// ---------------------------------------------------------------------------

export function getOrCreateDeviceId(): string {
  try {
    const existing = localStorage.getItem(DEVICE_ID_KEY);
    if (existing && /^[a-zA-Z0-9_-]{8,32}$/.test(existing)) return existing;
    const random = new Uint8Array(6);
    crypto.getRandomValues(random);
    const id = 'd_' + Array.from(random, b => b.toString(16).padStart(2, '0')).join('');
    localStorage.setItem(DEVICE_ID_KEY, id);
    return id;
  } catch {
    return 'd_' + Math.random().toString(36).slice(2, 12);
  }
}

export function getDeviceLabel(): string {
  if (typeof navigator === 'undefined') return 'Browser';
  const ua = navigator.userAgent;
  let os = 'Device';
  if (/Android/i.test(ua)) os = 'Android';
  else if (/iPhone|iPad|iPod/i.test(ua)) os = 'iOS';
  else if (/Windows/i.test(ua)) os = 'Windows';
  else if (/Mac OS X|Macintosh/i.test(ua)) os = 'Mac';
  else if (/Linux/i.test(ua)) os = 'Linux';

  let browser = 'Browser';
  if (/SamsungBrowser/i.test(ua)) browser = 'Samsung';
  else if (/Edg\//i.test(ua)) browser = 'Edge';
  else if (/Chrome\//i.test(ua) && !/OPR\//i.test(ua)) browser = 'Chrome';
  else if (/Firefox\//i.test(ua)) browser = 'Firefox';
  else if (/Safari\//i.test(ua)) browser = 'Safari';

  return `${browser} · ${os}`;
}

export function classifyContent(raw: string): 'text' | 'url' | 'code' {
  const trimmed = raw.trim();
  if (!trimmed) return 'text';
  if (/^https?:\/\/\S+$/i.test(trimmed)) return 'url';
  const codeSignals = [
    /^(import |export |const |let |var |function |class |def |async |return |SELECT |CREATE )/m,
    /[{};]\s*$/m,
    /=>/,
    /<\/[a-zA-Z0-9-]+>/,
    /^\s{2,}\S/m,
    /```/,
  ];
  if (codeSignals.filter(re => re.test(trimmed)).length >= 2 || trimmed.includes('```')) {
    return 'code';
  }
  return 'text';
}

export function getSafeExternalUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export function createEmptyRegister(deviceId: string): ClipboardDeviceRegister {
  return {
    schemaVersion: 1,
    deviceId,
    deviceLabel: getDeviceLabel(),
    liveText: '',
    liveHlc: { wall: 0, logical: 0, deviceId },
    items: {},
    history: {},
    deviceFiles: {},
    updatedAt: Date.now(),
  };
}

function pruneHistoryMap(map: Record<string, ClipboardItem>): Record<string, ClipboardItem> {
  const entries = Object.values(map).filter(item => item && item.hlc);
  const active = entries
    .filter(item => !item.deleted)
    .sort((a, b) => compareHlc(b.hlc, a.hlc))
    .slice(0, HISTORY_LIMIT);
  const tombstones = entries
    .filter(item => item.deleted)
    .sort((a, b) => compareHlc(b.hlc, a.hlc))
    .slice(0, MAX_LOCAL_TOMBSTONES);
  const next: Record<string, ClipboardItem> = {};
  for (const item of [...active, ...tombstones]) {
    next[item.id] = item;
  }
  return next;
}

function mergeRecordByHlc<T extends { hlc: HlcTimestamp }>(
  a: Record<string, T> | undefined,
  b: Record<string, T> | undefined
): Record<string, T> {
  const out: Record<string, T> = { ...(a || {}) };
  for (const [id, item] of Object.entries(b || {})) {
    if (!item || !item.hlc) continue;
    const ex = out[id];
    if (!ex || compareHlc(item.hlc, ex.hlc) > 0) {
      out[id] = item;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// CRDT merge: LWW-Register for liveText + LWW-Element-Set for pinned/history/files
// ---------------------------------------------------------------------------

export function mergeRegisters(registers: ClipboardDeviceRegister[]): {
  liveText: string;
  liveHlc: HlcTimestamp;
  liveDeviceLabel: string;
  items: ClipboardItem[];
  history: ClipboardItem[];
  deviceFiles: DeviceDropFileItem[];
  activeDevices: number;
} {
  let winningLive: { text: string; hlc: HlcTimestamp; label: string } = {
    text: '',
    hlc: { wall: 0, logical: 0, deviceId: '' },
    label: '',
  };

  const mergedItems = new Map<string, ClipboardItem>();
  const mergedHistory = new Map<string, ClipboardItem>();
  const mergedDeviceFiles = new Map<string, DeviceDropFileItem>();
  const seenDevices = new Set<string>();

  for (const reg of registers) {
    if (!reg || typeof reg !== 'object') continue;
    seenDevices.add(reg.deviceId);
    if (reg.liveHlc && compareHlc(reg.liveHlc, winningLive.hlc) > 0) {
      winningLive = {
        text: typeof reg.liveText === 'string' ? reg.liveText : '',
        hlc: reg.liveHlc,
        label: reg.deviceLabel || reg.deviceId,
      };
    }

    if (reg.items && typeof reg.items === 'object') {
      for (const [id, item] of Object.entries(reg.items)) {
        if (!item || !item.hlc) continue;
        const existing = mergedItems.get(id);
        if (!existing || compareHlc(item.hlc, existing.hlc) > 0) {
          mergedItems.set(id, item);
        }
      }
    }

    if (reg.history && typeof reg.history === 'object') {
      for (const [id, item] of Object.entries(reg.history)) {
        if (!item || !item.hlc) continue;
        const existing = mergedHistory.get(id);
        if (!existing || compareHlc(item.hlc, existing.hlc) > 0) {
          mergedHistory.set(id, item);
        }
      }
    }

    if (reg.deviceFiles && typeof reg.deviceFiles === 'object') {
      for (const [id, file] of Object.entries(reg.deviceFiles)) {
        if (!file || !file.hlc) continue;
        const existing = mergedDeviceFiles.get(id);
        if (!existing || compareHlc(file.hlc, existing.hlc) > 0) {
          mergedDeviceFiles.set(id, file);
        }
      }
    }
  }

  const visibleItems = Array.from(mergedItems.values())
    .filter(item => !item.deleted)
    .sort((a, b) => compareHlc(b.hlc, a.hlc));

  const visibleHistory = Array.from(mergedHistory.values())
    .filter(item => !item.deleted)
    .sort((a, b) => compareHlc(b.hlc, a.hlc))
    .slice(0, HISTORY_LIMIT);

  const visibleDeviceFiles = Array.from(mergedDeviceFiles.values())
    .filter(file => !file.deleted)
    .sort((a, b) => compareHlc(b.hlc, a.hlc));

  return {
    liveText: winningLive.text,
    liveHlc: winningLive.hlc,
    liveDeviceLabel: winningLive.label,
    items: visibleItems,
    history: visibleHistory,
    deviceFiles: visibleDeviceFiles,
    activeDevices: Math.max(1, seenDevices.size),
  };
}

// ---------------------------------------------------------------------------
// Local cache helpers (instant startup & offline resilience)
// ---------------------------------------------------------------------------

export function loadLocalRegisterCache(deviceId: string): ClipboardDeviceRegister {
  try {
    const raw = localStorage.getItem(LOCAL_CACHE_KEY);
    if (!raw) return createEmptyRegister(deviceId);
    const parsed = JSON.parse(raw) as ClipboardDeviceRegister;
    if (parsed && parsed.schemaVersion === 1 && parsed.deviceId === deviceId) {
      return {
        ...parsed,
        items: parsed.items || {},
        history: parsed.history || {},
        deviceFiles: parsed.deviceFiles || {},
      };
    }
  } catch {
    // ignore corrupt local cache
  }
  return createEmptyRegister(deviceId);
}

export function saveLocalRegisterCache(reg: ClipboardDeviceRegister): void {
  try {
    localStorage.setItem(LOCAL_CACHE_KEY, JSON.stringify(reg));
  } catch {
    // Limitless clipboard text can exceed localStorage quota; keep lightweight metadata locally
    try {
      const compact: ClipboardDeviceRegister = {
        ...reg,
        liveText: '',
        history: {},
      };
      localStorage.setItem(LOCAL_CACHE_KEY, JSON.stringify(compact));
    } catch {
      // ignore if storage is completely disabled
    }
  }
}

// ---------------------------------------------------------------------------
// Pure Google Drive appDataFolder Change-Feed + Register Transport
// ---------------------------------------------------------------------------

export interface DriveClipboardSnapshot {
  liveText: string;
  liveHlc: HlcTimestamp;
  liveDeviceLabel: string;
  items: ClipboardItem[];
  history: ClipboardItem[];
  deviceFiles: DeviceDropFileItem[];
  activeDevices: number;
  status: SyncStatusState;
}

export class DriveClipboardEngine {
  private deviceId: string;
  private deviceLabel: string;
  private accessToken: string | null = null;
  private ownFileId: string | null = null;
  private startPageToken: string | null = null;
  private localRegister: ClipboardDeviceRegister;
  private remoteRegisters = new Map<string, ClipboardDeviceRegister>();
  private fileIdToDeviceId = new Map<string, string>();
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private writeTimer: ReturnType<typeof setTimeout> | null = null;
  private historySnapshotTimer: ReturnType<typeof setTimeout> | null = null;
  private isDestroyed = false;
  private isWriting = false;
  private hasPendingWrite = false;
  private lastActivityAt = Date.now();
  private onUpdate: (snapshot: DriveClipboardSnapshot) => void;
  private status: SyncStatusState = {
    phase: 'idle',
    lastSyncedAt: null,
    activeDevices: 1,
  };
  private onTokenExpired?: () => void;

  constructor(
    onUpdate: (snapshot: DriveClipboardSnapshot) => void,
    onTokenExpired?: () => void
  ) {
    this.deviceId = getOrCreateDeviceId();
    this.deviceLabel = getDeviceLabel();
    this.localRegister = loadLocalRegisterCache(this.deviceId);
    this.onUpdate = onUpdate;
    this.onTokenExpired = onTokenExpired;
  }

  getDeviceId(): string {
    return this.deviceId;
  }

  getLocalSnapshot(): DriveClipboardSnapshot {
    return this.buildSnapshot();
  }

  start(accessToken: string): void {
    this.accessToken = accessToken;
    this.isDestroyed = false;
    this.lastActivityAt = Date.now();
    this.emit();
    this.bootstrap().catch(err => this.handleError(err));
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.handleVisibilityChange);
    }
  }

  updateToken(accessToken: string): void {
    this.accessToken = accessToken;
    if (!this.isDestroyed) {
      this.syncNow().catch(err => this.handleError(err));
    }
  }

  stop(): void {
    this.isDestroyed = true;
    this.accessToken = null;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    if (this.writeTimer) clearTimeout(this.writeTimer);
    if (this.historySnapshotTimer) clearTimeout(this.historySnapshotTimer);
    this.pollTimer = null;
    this.writeTimer = null;
    this.historySnapshotTimer = null;
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.handleVisibilityChange);
    }
  }

  // Mutations (instant optimistic local update + debounced Drive write)
  // Live clipboard text is intentionally limitless (no word or character cap).
  setLiveText(text: string): void {
    this.lastActivityAt = Date.now();
    const nextHlc = tickHlc(this.localRegister.liveHlc, this.deviceId);
    this.localRegister = {
      ...this.localRegister,
      deviceLabel: this.deviceLabel,
      liveText: text,
      liveHlc: nextHlc,
      updatedAt: Date.now(),
    };
    saveLocalRegisterCache(this.localRegister);
    this.emit();
    this.scheduleWrite(320);

    // Auto-record a history snapshot after 2.5s of idle typing (never per keystroke)
    if (this.historySnapshotTimer) clearTimeout(this.historySnapshotTimer);
    if (text.trim()) {
      const snapshotText = text;
      this.historySnapshotTimer = setTimeout(() => {
        this.historySnapshotTimer = null;
        this.recordHistory(snapshotText);
      }, 2500);
    }
  }

  recordHistory(content: string): ClipboardItem | null {
    if (!content.trim()) return null;
    if (this.historySnapshotTimer) {
      clearTimeout(this.historySnapshotTimer);
      this.historySnapshotTimer = null;
    }

    // Deduplicate consecutive identical entries against newest merged history item
    const latestMerged = this.buildSnapshot().history[0];
    if (latestMerged && latestMerged.content === content) {
      return null;
    }

    this.lastActivityAt = Date.now();
    const id = 'h_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
    const hlc = tickHlc(this.getLatestHlc(), this.deviceId);
    const entry: ClipboardItem = {
      id,
      content,
      kind: classifyContent(content),
      pinned: false,
      deleted: false,
      deviceId: this.deviceId,
      deviceLabel: this.deviceLabel,
      hlc,
      createdAt: Date.now(),
    };
    const nextHistory = pruneHistoryMap({
      ...(this.localRegister.history || {}),
      [id]: entry,
    });
    this.localRegister = {
      ...this.localRegister,
      deviceLabel: this.deviceLabel,
      history: nextHistory,
      updatedAt: Date.now(),
    };
    saveLocalRegisterCache(this.localRegister);
    this.emit();
    this.scheduleWrite(220);
    return entry;
  }

  deleteHistoryItem(id: string): void {
    this.lastActivityAt = Date.now();
    const merged = this.buildSnapshot().history.find(h => h.id === id);
    const baseHlc = merged?.hlc || this.getLatestHlc();
    const hlc = tickHlc(baseHlc, this.deviceId);
    const tombstone: ClipboardItem = {
      id,
      content: '',
      kind: 'text',
      pinned: false,
      deleted: true,
      deviceId: this.deviceId,
      deviceLabel: this.deviceLabel,
      hlc,
      createdAt: Date.now(),
    };
    const nextHistory = pruneHistoryMap({
      ...(this.localRegister.history || {}),
      [id]: tombstone,
    });
    this.localRegister = {
      ...this.localRegister,
      history: nextHistory,
      updatedAt: Date.now(),
    };
    saveLocalRegisterCache(this.localRegister);
    this.emit();
    this.scheduleWrite(150);
  }

  clearHistory(): void {
    this.lastActivityAt = Date.now();
    const active = this.buildSnapshot().history;
    if (active.length === 0) return;
    let cursor = this.getLatestHlc();
    const nextHistory: Record<string, ClipboardItem> = { ...(this.localRegister.history || {}) };
    const now = Date.now();
    for (const item of active) {
      cursor = tickHlc(cursor, this.deviceId);
      nextHistory[item.id] = {
        id: item.id,
        content: '',
        kind: 'text',
        pinned: false,
        deleted: true,
        deviceId: this.deviceId,
        deviceLabel: this.deviceLabel,
        hlc: cursor,
        createdAt: now,
      };
    }
    this.localRegister = {
      ...this.localRegister,
      history: nextHistory,
      updatedAt: now,
    };
    saveLocalRegisterCache(this.localRegister);
    this.emit();
    this.scheduleWrite(150);
  }

  pinItem(content: string): ClipboardItem | null {
    const trimmed = content.trim();
    if (!trimmed) return null;
    this.lastActivityAt = Date.now();
    const id = 'i_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
    const hlc = tickHlc(this.getLatestHlc(), this.deviceId);
    const item: ClipboardItem = {
      id,
      content,
      kind: classifyContent(content),
      pinned: true,
      deleted: false,
      deviceId: this.deviceId,
      deviceLabel: this.deviceLabel,
      hlc,
      createdAt: Date.now(),
    };
    this.localRegister = {
      ...this.localRegister,
      deviceLabel: this.deviceLabel,
      items: { ...this.localRegister.items, [id]: item },
      updatedAt: Date.now(),
    };
    saveLocalRegisterCache(this.localRegister);
    this.emit();
    this.scheduleWrite(150);
    return item;
  }

  deleteItem(id: string): void {
    this.lastActivityAt = Date.now();
    const merged = this.buildSnapshot().items.find(i => i.id === id);
    const baseHlc = merged?.hlc || this.getLatestHlc();
    const hlc = tickHlc(baseHlc, this.deviceId);
    const tombstone: ClipboardItem = {
      id,
      content: '',
      kind: 'text',
      pinned: false,
      deleted: true,
      deviceId: this.deviceId,
      deviceLabel: this.deviceLabel,
      hlc,
      createdAt: Date.now(),
    };
    this.localRegister = {
      ...this.localRegister,
      items: { ...this.localRegister.items, [id]: tombstone },
      updatedAt: Date.now(),
    };
    saveLocalRegisterCache(this.localRegister);
    this.emit();
    this.scheduleWrite(120);
  }

  addDeviceFile(meta: {
    driveFileId: string;
    name: string;
    size: number;
    mimeType: string;
    folderId: string;
    autoDeleteAfterDownload?: boolean;
  }): DeviceDropFileItem {
    this.lastActivityAt = Date.now();
    const id = 'f_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
    const hlc = tickHlc(this.getLatestHlc(), this.deviceId);
    const record: DeviceDropFileItem = {
      id,
      driveFileId: meta.driveFileId,
      name: meta.name,
      size: meta.size,
      mimeType: meta.mimeType || 'application/octet-stream',
      folderId: meta.folderId,
      deviceId: this.deviceId,
      deviceLabel: this.deviceLabel,
      hlc,
      createdAt: Date.now(),
      deleted: false,
      autoDeleteAfterDownload: Boolean(meta.autoDeleteAfterDownload),
    };
    this.localRegister = {
      ...this.localRegister,
      deviceLabel: this.deviceLabel,
      deviceFiles: { ...(this.localRegister.deviceFiles || {}), [id]: record },
      updatedAt: Date.now(),
    };
    saveLocalRegisterCache(this.localRegister);
    this.emit();
    this.scheduleWrite(120);
    return record;
  }

  deleteDeviceFile(id: string): void {
    this.lastActivityAt = Date.now();
    const existing = this.buildSnapshot().deviceFiles.find(f => f.id === id);
    const baseHlc = existing?.hlc || this.getLatestHlc();
    const hlc = tickHlc(baseHlc, this.deviceId);
    const tombstone: DeviceDropFileItem = {
      id,
      driveFileId: existing?.driveFileId || '',
      name: existing?.name || '',
      size: 0,
      mimeType: 'application/octet-stream',
      folderId: existing?.folderId || '',
      deviceId: this.deviceId,
      deviceLabel: this.deviceLabel,
      hlc,
      createdAt: Date.now(),
      deleted: true,
    };
    this.localRegister = {
      ...this.localRegister,
      deviceFiles: { ...(this.localRegister.deviceFiles || {}), [id]: tombstone },
      updatedAt: Date.now(),
    };
    saveLocalRegisterCache(this.localRegister);
    this.emit();
    this.scheduleWrite(120);
  }

  clearLiveText(): void {
    // Save current text to auto-history before clearing so accidental clears are recoverable
    const current = this.buildSnapshot().liveText;
    if (current.trim()) {
      this.recordHistory(current);
    }
    this.setLiveText('');
  }

  async syncNow(): Promise<void> {
    if (!this.accessToken || this.isDestroyed) return;
    if (!this.startPageToken) {
      await this.bootstrap();
      return;
    }
    await this.pollChanges();
    if (this.hasPendingWrite) {
      await this.flushWrite();
    }
  }

  // -------------------------------------------------------------------------
  // Internal sync machinery
  // -------------------------------------------------------------------------

  private handleVisibilityChange = () => {
    if (typeof document === 'undefined' || this.isDestroyed) return;
    if (document.visibilityState === 'visible') {
      this.lastActivityAt = Date.now();
      if (this.pollTimer) clearTimeout(this.pollTimer);
      this.syncNow().catch(err => this.handleError(err));
      this.scheduleNextPoll();
    } else if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  };

  private getLatestHlc(): HlcTimestamp {
    let latest = this.localRegister.liveHlc;
    const scanMap = (map: Record<string, { hlc: HlcTimestamp }> | undefined) => {
      if (!map) return;
      for (const item of Object.values(map)) {
        if (item?.hlc && compareHlc(item.hlc, latest) > 0) latest = item.hlc;
      }
    };
    scanMap(this.localRegister.items);
    scanMap(this.localRegister.history);
    scanMap(this.localRegister.deviceFiles);
    for (const reg of this.remoteRegisters.values()) {
      if (reg.liveHlc && compareHlc(reg.liveHlc, latest) > 0) latest = reg.liveHlc;
      scanMap(reg.items);
      scanMap(reg.history);
      scanMap(reg.deviceFiles);
    }
    return latest;
  }

  private buildSnapshot(): DriveClipboardSnapshot {
    const allRegisters = [this.localRegister, ...Array.from(this.remoteRegisters.values())];
    const merged = mergeRegisters(allRegisters);
    return {
      ...merged,
      status: { ...this.status, activeDevices: merged.activeDevices },
    };
  }

  private emit(): void {
    this.onUpdate(this.buildSnapshot());
  }

  private async authFetch(url: string, init: RequestInit = {}): Promise<Response> {
    if (!this.accessToken) throw new Error('Not signed in');
    const res = await fetch(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        ...(init.headers || {}),
      },
    });
    if (res.status === 401) {
      this.status = { ...this.status, phase: 'error', error: 'Session expired. Reconnect Google Drive.' };
      this.emit();
      this.onTokenExpired?.();
      throw new Error('401 Unauthorized');
    }
    return res;
  }

  private async bootstrap(): Promise<void> {
    this.status = { ...this.status, phase: 'syncing', error: undefined };
    this.emit();

    // 1. Capture Drive Change Feed startPageToken FIRST so no concurrent writes are missed
    const tokenRes = await this.authFetch(
      'https://www.googleapis.com/drive/v3/changes/startPageToken?spaces=appDataFolder'
    );
    if (!tokenRes.ok) throw new Error(`Change feed unavailable (${tokenRes.status})`);
    const tokenData = await tokenRes.json();
    this.startPageToken = tokenData.startPageToken;

    // 2. List all device register files in hidden appDataFolder
    const listRes = await this.authFetch(
      `https://www.googleapis.com/drive/v3/files?spaces=appDataFolder&pageSize=100&q=${encodeURIComponent(
        `name contains '${REGISTER_PREFIX}' and trashed = false`
      )}&fields=files(id,name,modifiedTime)`
    );
    if (!listRes.ok) throw new Error(`Failed to list sync registers (${listRes.status})`);
    const listData = await listRes.json();
    const files: Array<{ id: string; name: string }> = listData.files || [];

    const ownName = `${REGISTER_PREFIX}${this.deviceId}.json`;

    await Promise.all(
      files.map(async file => {
        if (!file.name.startsWith(REGISTER_PREFIX) || !file.name.endsWith('.json')) return;
        const devId = file.name.slice(REGISTER_PREFIX.length, -'.json'.length);
        this.fileIdToDeviceId.set(file.id, devId);
        if (file.name === ownName) {
          this.ownFileId = file.id;
          // Merge remote copy of our own register in case localStorage was cleared
          const remoteOwn = await this.downloadRegister(file.id);
          if (remoteOwn) {
            const nextHlc = observeHlc(this.localRegister.liveHlc, remoteOwn.liveHlc, this.deviceId);
            const mergedLive =
              compareHlc(remoteOwn.liveHlc, this.localRegister.liveHlc) > 0
                ? remoteOwn.liveText
                : this.localRegister.liveText;
            const mergedItems = mergeRecordByHlc(remoteOwn.items, this.localRegister.items);
            const mergedHistory = pruneHistoryMap(
              mergeRecordByHlc(remoteOwn.history, this.localRegister.history)
            );
            const mergedDeviceFiles = mergeRecordByHlc(
              remoteOwn.deviceFiles,
              this.localRegister.deviceFiles
            );
            this.localRegister = {
              ...this.localRegister,
              liveText: mergedLive,
              liveHlc: compareHlc(remoteOwn.liveHlc, this.localRegister.liveHlc) > 0 ? remoteOwn.liveHlc : nextHlc,
              items: mergedItems,
              history: mergedHistory,
              deviceFiles: mergedDeviceFiles,
            };
            saveLocalRegisterCache(this.localRegister);
          }
          return;
        }
        const remote = await this.downloadRegister(file.id);
        if (remote) this.remoteRegisters.set(devId, remote);
      })
    );

    // Ensure our own register exists on Drive
    const hasLocalData =
      Boolean(this.localRegister.liveText) ||
      Object.keys(this.localRegister.items || {}).length > 0 ||
      Object.keys(this.localRegister.history || {}).length > 0 ||
      Object.keys(this.localRegister.deviceFiles || {}).length > 0;
    if (!this.ownFileId && hasLocalData) {
      await this.flushWrite();
    }

    this.status = {
      phase: 'synced',
      lastSyncedAt: Date.now(),
      activeDevices: this.buildSnapshot().activeDevices,
      error: undefined,
    };
    this.emit();
    this.scheduleNextPoll();
  }

  private async downloadRegister(fileId: string): Promise<ClipboardDeviceRegister | null> {
    try {
      const res = await this.authFetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`
      );
      if (!res.ok) return null;
      const data = (await res.json()) as ClipboardDeviceRegister;
      if (data && data.schemaVersion === 1 && data.deviceId) return data;
      return null;
    } catch {
      return null;
    }
  }

  private async pollChanges(): Promise<void> {
    if (!this.startPageToken || !this.accessToken || this.isDestroyed) return;
    let pageToken = this.startPageToken;
    let sawRemoteChange = false;

    while (pageToken) {
      const url = `https://www.googleapis.com/drive/v3/changes?pageToken=${encodeURIComponent(
        pageToken
      )}&spaces=appDataFolder&fields=nextPageToken,newStartPageToken,changes(fileId,removed,file(id,name,trashed))`;
      const res = await this.authFetch(url);
      if (!res.ok) throw new Error(`Change poll failed (${res.status})`);
      const data = await res.json();
      const changes: Array<{
        fileId: string;
        removed?: boolean;
        file?: { id: string; name?: string; trashed?: boolean };
      }> = data.changes || [];

      for (const ch of changes) {
        const name = ch.file?.name || '';
        const knownDevId = this.fileIdToDeviceId.get(ch.fileId);

        if (ch.removed || ch.file?.trashed) {
          if (knownDevId && knownDevId !== this.deviceId) {
            this.remoteRegisters.delete(knownDevId);
            sawRemoteChange = true;
          }
          continue;
        }

        if (!name.startsWith(REGISTER_PREFIX) || !name.endsWith('.json')) continue;
        const devId = name.slice(REGISTER_PREFIX.length, -'.json'.length);
        this.fileIdToDeviceId.set(ch.fileId, devId);
        if (devId === this.deviceId) {
          this.ownFileId = ch.fileId;
          continue;
        }
        const remote = await this.downloadRegister(ch.fileId);
        if (remote) {
          this.remoteRegisters.set(devId, remote);
          sawRemoteChange = true;
        }
      }

      if (data.newStartPageToken) {
        this.startPageToken = data.newStartPageToken;
        break;
      }
      pageToken = data.nextPageToken || '';
    }

    if (sawRemoteChange) {
      this.lastActivityAt = Date.now();
    }
    this.status = {
      phase: 'synced',
      lastSyncedAt: Date.now(),
      activeDevices: this.buildSnapshot().activeDevices,
      error: undefined,
    };
    this.emit();
  }

  private scheduleWrite(delayMs: number): void {
    this.hasPendingWrite = true;
    if (this.writeTimer) clearTimeout(this.writeTimer);
    this.writeTimer = setTimeout(() => {
      this.flushWrite().catch(err => this.handleError(err));
    }, delayMs);
  }

  private async flushWrite(): Promise<void> {
    if (this.isDestroyed || !this.accessToken) return;
    if (this.isWriting) {
      this.hasPendingWrite = true;
      return;
    }

    this.isWriting = true;
    this.hasPendingWrite = false;
    this.status = { ...this.status, phase: 'syncing', error: undefined };
    this.emit();

    try {
      const payload = JSON.stringify(this.localRegister);
      const fileName = `${REGISTER_PREFIX}${this.deviceId}.json`;

      if (!this.ownFileId) {
        // Create multipart register file in appDataFolder
        const boundary = 'ds_boundary_' + Math.random().toString(36).slice(2);
        const metadata = JSON.stringify({
          name: fileName,
          parents: ['appDataFolder'],
          mimeType: 'application/json',
        });
        const body =
          `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n` +
          `--${boundary}\r\nContent-Type: application/json\r\n\r\n${payload}\r\n` +
          `--${boundary}--`;
        const res = await this.authFetch(
          'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id',
          {
            method: 'POST',
            headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
            body,
          }
        );
        if (!res.ok) throw new Error(`Register create failed (${res.status})`);
        const data = await res.json();
        this.ownFileId = data.id;
        this.fileIdToDeviceId.set(data.id, this.deviceId);
      } else {
        // Fast direct media PATCH update
        const res = await this.authFetch(
          `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(this.ownFileId)}?uploadType=media`,
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: payload,
          }
        );
        if (res.status === 404) {
          this.ownFileId = null;
          this.hasPendingWrite = true;
        } else if (!res.ok) {
          throw new Error(`Register update failed (${res.status})`);
        }
      }

      this.status = {
        phase: 'synced',
        lastSyncedAt: Date.now(),
        activeDevices: this.buildSnapshot().activeDevices,
        error: undefined,
      };
      this.emit();
    } finally {
      this.isWriting = false;
      if (this.hasPendingWrite && !this.isDestroyed && this.accessToken) {
        this.scheduleWrite(180);
      }
    }
  }

  private scheduleNextPoll(): void {
    if (this.isDestroyed || !this.accessToken) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    if (this.pollTimer) clearTimeout(this.pollTimer);

    const idleMs = Date.now() - this.lastActivityAt;
    // Adaptive polling: 1.2s active -> 2.5s warm -> 6s idle
    const interval = idleMs < 15_000 ? 1200 : idleMs < 60_000 ? 2500 : 6000;

    this.pollTimer = setTimeout(async () => {
      try {
        await this.pollChanges();
      } catch (err) {
        this.handleError(err);
      } finally {
        this.scheduleNextPoll();
      }
    }, interval);
  }

  private handleError(err: unknown): void {
    if (this.isDestroyed) return;
    const message = err instanceof Error ? err.message : 'Sync interrupted';
    if (message.includes('401')) return;
    const isOffline = typeof navigator !== 'undefined' && !navigator.onLine;
    this.status = {
      ...this.status,
      phase: isOffline ? 'offline' : 'error',
      error: isOffline ? 'Offline — changes queued locally' : message,
    };
    this.emit();
  }
}
