import type {
  ClipboardDeviceRegister,
  ClipboardItem,
  DeviceDropFileItem,
  DirectTransferSignal,
  HlcTimestamp,
  OnlineDeviceInfo,
  SyncStatusState,
} from '../types/app';

export const HOT_HISTORY_LIMIT = 50;
export const HISTORY_LIMIT = HOT_HISTORY_LIMIT;
const REGISTER_PREFIX = 'driveshield_clip_';
const ARCHIVE_SHARD_PREFIX = 'driveshield_hist_';
const IMAGE_PREFIX = 'driveshield_img_';
const DEVICE_ID_KEY = 'driveshield_device_id_v1';
const LOCAL_CACHE_KEY = 'driveshield_clip_cache_v1';
const MAX_LOCAL_TOMBSTONES = 40;
const ONLINE_WINDOW_MS = 75_000;
const HEARTBEAT_INTERVAL_MS = 45_000;
const SIGNAL_MAX_AGE_MS = 60_000;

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

function shardNameForTimestamp(ts: number): string {
  const d = new Date(ts || Date.now());
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  return `${ARCHIVE_SHARD_PREFIX}${y}_${m}.json`;
}

function pruneHistoryMapWithOverflow(map: Record<string, ClipboardItem>): {
  kept: Record<string, ClipboardItem>;
  overflow: ClipboardItem[];
} {
  const entries = Object.values(map).filter(item => item && item.hlc);
  const activeSorted = entries
    .filter(item => !item.deleted)
    .sort((a, b) => compareHlc(b.hlc, a.hlc));
  const activeKept = activeSorted.slice(0, HOT_HISTORY_LIMIT);
  const overflow = activeSorted.slice(HOT_HISTORY_LIMIT);
  const tombstones = entries
    .filter(item => item.deleted)
    .sort((a, b) => compareHlc(b.hlc, a.hlc))
    .slice(0, MAX_LOCAL_TOMBSTONES);
  const kept: Record<string, ClipboardItem> = {};
  for (const item of [...activeKept, ...tombstones]) {
    kept[item.id] = item;
  }
  return { kept, overflow };
}

function pruneSignalsMap(
  map: Record<string, DirectTransferSignal> | undefined
): Record<string, DirectTransferSignal> {
  const now = Date.now();
  const next: Record<string, DirectTransferSignal> = {};
  for (const [id, sig] of Object.entries(map || {})) {
    if (sig && sig.id && now - sig.createdAt <= SIGNAL_MAX_AGE_MS) {
      next[id] = sig;
    }
  }
  return next;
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
    archivedShards: [],
    deviceFiles: {},
    directSignals: {},
    lastSeenAt: Date.now(),
    updatedAt: Date.now(),
  };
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

export function mergeRegisters(
  registers: ClipboardDeviceRegister[],
  ownDeviceId = '',
  loadedArchiveItems: Iterable<ClipboardItem> = []
): {
  liveText: string;
  liveHlc: HlcTimestamp;
  liveDeviceLabel: string;
  items: ClipboardItem[];
  history: ClipboardItem[];
  archivedShards: string[];
  deviceFiles: DeviceDropFileItem[];
  activeDevices: number;
  onlineDevices: OnlineDeviceInfo[];
  remoteSignals: DirectTransferSignal[];
} {
  let winningLive: { text: string; hlc: HlcTimestamp; label: string } = {
    text: '',
    hlc: { wall: 0, logical: 0, deviceId: '' },
    label: '',
  };

  const mergedItems = new Map<string, ClipboardItem>();
  const mergedHistory = new Map<string, ClipboardItem>();
  const mergedDeviceFiles = new Map<string, DeviceDropFileItem>();
  const mergedShards = new Set<string>();
  const seenDevices = new Set<string>();
  const onlineByDevice = new Map<string, OnlineDeviceInfo>();
  const remoteSignals: DirectTransferSignal[] = [];
  const now = Date.now();

  // Seed loaded archive entries first so hot-register tombstones/updates win cleanly
  for (const archItem of loadedArchiveItems) {
    if (!archItem || !archItem.id || !archItem.hlc) continue;
    const existing = mergedHistory.get(archItem.id);
    if (!existing || compareHlc(archItem.hlc, existing.hlc) > 0) {
      mergedHistory.set(archItem.id, archItem);
    }
  }

  for (const reg of registers) {
    if (!reg || typeof reg !== 'object') continue;
    seenDevices.add(reg.deviceId);
    if (
      ownDeviceId &&
      reg.deviceId !== ownDeviceId &&
      typeof reg.lastSeenAt === 'number' &&
      now - reg.lastSeenAt <= ONLINE_WINDOW_MS
    ) {
      onlineByDevice.set(reg.deviceId, {
        deviceId: reg.deviceId,
        deviceLabel: reg.deviceLabel || reg.deviceId,
        lastSeenAt: reg.lastSeenAt,
      });
    }

    if (Array.isArray(reg.archivedShards)) {
      for (const s of reg.archivedShards) {
        if (typeof s === 'string' && s.startsWith(ARCHIVE_SHARD_PREFIX) && s.endsWith('.json')) {
          mergedShards.add(s);
        }
      }
    }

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

    if (ownDeviceId && reg.deviceId !== ownDeviceId && reg.directSignals) {
      for (const sig of Object.values(reg.directSignals)) {
        if (
          sig &&
          sig.toDeviceId === ownDeviceId &&
          now - sig.createdAt <= SIGNAL_MAX_AGE_MS
        ) {
          remoteSignals.push(sig);
        }
      }
    }
  }

  const visibleItems = Array.from(mergedItems.values())
    .filter(item => !item.deleted)
    .sort((a, b) => compareHlc(b.hlc, a.hlc));

  const visibleHistory = Array.from(mergedHistory.values())
    .filter(item => !item.deleted)
    .sort((a, b) => compareHlc(b.hlc, a.hlc));

  const visibleDeviceFiles = Array.from(mergedDeviceFiles.values())
    .filter(file => !file.deleted)
    .sort((a, b) => compareHlc(b.hlc, a.hlc));

  const archivedShards = Array.from(mergedShards).sort((a, b) => b.localeCompare(a));
  const onlineDevices = Array.from(onlineByDevice.values()).sort(
    (a, b) => b.lastSeenAt - a.lastSeenAt
  );

  return {
    liveText: winningLive.text,
    liveHlc: winningLive.hlc,
    liveDeviceLabel: winningLive.label,
    items: visibleItems,
    history: visibleHistory,
    archivedShards,
    deviceFiles: visibleDeviceFiles,
    activeDevices: Math.max(1, seenDevices.size),
    onlineDevices,
    remoteSignals,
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
        archivedShards: Array.isArray(parsed.archivedShards) ? parsed.archivedShards : [],
        deviceFiles: parsed.deviceFiles || {},
        directSignals: {},
      };
    }
  } catch {
    // ignore corrupt local cache
  }
  return createEmptyRegister(deviceId);
}

export function saveLocalRegisterCache(reg: ClipboardDeviceRegister): void {
  const withoutSignals: ClipboardDeviceRegister = {
    ...reg,
    directSignals: undefined,
  };
  try {
    localStorage.setItem(LOCAL_CACHE_KEY, JSON.stringify(withoutSignals));
  } catch {
    // Limitless clipboard text can exceed localStorage quota; keep lightweight metadata locally
    try {
      const compact: ClipboardDeviceRegister = {
        ...withoutSignals,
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
  archivedShards: string[];
  hasMoreHistory: boolean;
  isLoadingArchive: boolean;
  deviceFiles: DeviceDropFileItem[];
  activeDevices: number;
  onlineDevices: OnlineDeviceInfo[];
  remoteSignals: DirectTransferSignal[];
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
  private shardFileIds = new Map<string, string>();
  private loadedShards = new Set<string>();
  private loadedArchiveItems = new Map<string, ClipboardItem>();
  private pendingArchiveQueue: ClipboardItem[] = [];
  private isFlushingArchive = false;
  private isLoadingArchive = false;
  private imageCache = new Map<string, Blob>();
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private consecutivePollErrors = 0;
  private writeTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  private autoTrashTimer: ReturnType<typeof setInterval> | null = null;
  private historySnapshotTimer: ReturnType<typeof setTimeout> | null = null;
  private isSweepingExpired = false;
  private isDestroyed = false;
  private isWriting = false;
  private hasPendingWrite = false;
  private hasUserDirtyWrite = false;
  private lastHeartbeatAt = 0;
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

  getDeviceLabel(): string {
    return this.deviceLabel;
  }

  getLocalSnapshot(): DriveClipboardSnapshot {
    return this.buildSnapshot();
  }

  start(accessToken: string): void {
    this.accessToken = accessToken;
    this.isDestroyed = false;
    this.lastActivityAt = Date.now();
    this.lastHeartbeatAt = Date.now();
    this.localRegister = {
      ...this.localRegister,
      deviceLabel: this.deviceLabel,
      lastSeenAt: Date.now(),
    };
    this.emit();
    this.bootstrap().catch(err => this.handleError(err));
    this.scheduleNextHeartbeat();
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.handleVisibilityChange);
    }
  }

  updateToken(accessToken: string): void {
    this.accessToken = accessToken;
    if (!this.isDestroyed) {
      this.syncNow(false).catch(err => this.handleError(err));
    }
  }

  stop(): void {
    this.isDestroyed = true;
    this.accessToken = null;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    if (this.writeTimer) clearTimeout(this.writeTimer);
    if (this.heartbeatTimer) clearTimeout(this.heartbeatTimer);
    if (this.autoTrashTimer) clearInterval(this.autoTrashTimer);
    if (this.historySnapshotTimer) clearTimeout(this.historySnapshotTimer);
    this.pollTimer = null;
    this.writeTimer = null;
    this.heartbeatTimer = null;
    this.autoTrashTimer = null;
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
    const { kept, overflow } = pruneHistoryMapWithOverflow({
      ...(this.localRegister.history || {}),
      [id]: entry,
    });
    if (overflow.length > 0) {
      this.queueOverflowForArchive(overflow);
    }
    this.localRegister = {
      ...this.localRegister,
      deviceLabel: this.deviceLabel,
      history: kept,
      lastSeenAt: Date.now(),
      updatedAt: Date.now(),
    };
    saveLocalRegisterCache(this.localRegister);
    this.emit();
    this.scheduleWrite(220);
    return entry;
  }

  async uploadClipboardImage(blob: Blob, name?: string): Promise<ClipboardItem | null> {
    if (!this.accessToken || this.isDestroyed || blob.size === 0) return null;
    let width: number | undefined;
    let height: number | undefined;
    try {
      if (typeof createImageBitmap === 'function') {
        const bmp = await createImageBitmap(blob);
        width = bmp.width;
        height = bmp.height;
        bmp.close();
      }
    } catch {
      // keep dimensions optional if browser cannot decode
    }

    const mime = blob.type || 'image/png';
    const ext = mime.includes('jpeg') || mime.includes('jpg')
      ? 'jpg'
      : mime.includes('webp')
      ? 'webp'
      : mime.includes('gif')
      ? 'gif'
      : 'png';
    const id = 'h_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
    const fileName = `${IMAGE_PREFIX}${id}.${ext}`;
    const displayName = name || `clipboard_${new Date().toISOString().slice(11, 19).replace(/:/g, '-')}.${ext}`;

    const boundary = 'ds_img_' + Math.random().toString(36).slice(2, 12);
    const metadata = JSON.stringify({
      name: fileName,
      parents: ['appDataFolder'],
      mimeType: mime,
    });
    const body = new Blob(
      [
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n`,
        `--${boundary}\r\nContent-Type: ${mime}\r\n\r\n`,
        blob,
        `\r\n--${boundary}--`,
      ],
      { type: `multipart/related; boundary=${boundary}` }
    );

    const res = await this.authFetch(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id',
      {
        method: 'POST',
        headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
        body,
      }
    );
    if (!res.ok) throw new Error(`Image sync failed (${res.status})`);
    const data = (await res.json()) as { id?: string };
    if (!data.id) throw new Error('Google Drive did not return an image ID.');

    this.imageCache.set(data.id, blob);
    this.lastActivityAt = Date.now();
    const hlc = tickHlc(this.getLatestHlc(), this.deviceId);
    const entry: ClipboardItem = {
      id,
      content: '',
      kind: 'image',
      pinned: false,
      deleted: false,
      deviceId: this.deviceId,
      deviceLabel: this.deviceLabel,
      hlc,
      createdAt: Date.now(),
      imageFileId: data.id,
      imageMime: mime,
      imageSize: blob.size,
      imageName: displayName,
      imageWidth: width,
      imageHeight: height,
    };

    const { kept, overflow } = pruneHistoryMapWithOverflow({
      ...(this.localRegister.history || {}),
      [id]: entry,
    });
    if (overflow.length > 0) {
      this.queueOverflowForArchive(overflow);
    }
    this.localRegister = {
      ...this.localRegister,
      deviceLabel: this.deviceLabel,
      history: kept,
      lastSeenAt: Date.now(),
      updatedAt: Date.now(),
    };
    saveLocalRegisterCache(this.localRegister);
    this.emit();
    this.scheduleWrite(80);
    return entry;
  }

  async downloadClipboardImage(imageFileId: string): Promise<Blob> {
    const cached = this.imageCache.get(imageFileId);
    if (cached) return cached;
    const res = await this.authFetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(imageFileId)}?alt=media`
    );
    if (!res.ok) throw new Error(`Image unavailable (${res.status})`);
    const blob = await res.blob();
    this.imageCache.set(imageFileId, blob);
    return blob;
  }

  private async deleteDriveAppFile(fileId: string | undefined): Promise<void> {
    if (!fileId || !this.accessToken) return;
    this.imageCache.delete(fileId);
    try {
      await this.authFetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`,
        { method: 'DELETE' }
      );
    } catch {
      // best-effort cleanup
    }
  }

  publishSignal(signal: DirectTransferSignal): void {
    this.lastActivityAt = Date.now();
    const pruned = pruneSignalsMap(this.localRegister.directSignals);
    pruned[signal.id] = signal;
    this.localRegister = {
      ...this.localRegister,
      deviceLabel: this.deviceLabel,
      directSignals: pruned,
      lastSeenAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.scheduleWrite(40, true);
  }

  async loadOlderHistory(): Promise<number> {
    if (!this.accessToken || this.isDestroyed || this.isLoadingArchive) return 0;
    const snap = this.buildSnapshot();
    const nextShard = snap.archivedShards.find(name => !this.loadedShards.has(name));
    if (!nextShard) return 0;

    this.isLoadingArchive = true;
    this.emit();
    try {
      let fileId = this.shardFileIds.get(nextShard);
      if (!fileId) {
        const listRes = await this.authFetch(
          `https://www.googleapis.com/drive/v3/files?spaces=appDataFolder&pageSize=10&q=${encodeURIComponent(
            `name = '${nextShard}' and trashed = false`
          )}&fields=files(id,name)`
        );
        if (listRes.ok) {
          const listData = await listRes.json();
          const hit = (listData.files || [])[0];
          if (hit?.id) {
            fileId = hit.id;
            this.shardFileIds.set(nextShard, hit.id);
          }
        }
      }
      if (!fileId) {
        this.loadedShards.add(nextShard);
        return 0;
      }

      const res = await this.authFetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`
      );
      if (!res.ok) {
        this.loadedShards.add(nextShard);
        return 0;
      }
      const data = (await res.json()) as { items?: ClipboardItem[] };
      const items = Array.isArray(data?.items) ? data.items : [];
      for (const item of items) {
        if (item && item.id && item.hlc) {
          const ex = this.loadedArchiveItems.get(item.id);
          if (!ex || compareHlc(item.hlc, ex.hlc) > 0) {
            this.loadedArchiveItems.set(item.id, item);
          }
        }
      }
      this.loadedShards.add(nextShard);
      return items.length;
    } catch {
      return 0;
    } finally {
      this.isLoadingArchive = false;
      this.emit();
    }
  }

  private queueOverflowForArchive(items: ClipboardItem[]): void {
    for (const item of items) {
      if (!item || item.deleted) continue;
      this.loadedArchiveItems.set(item.id, item);
      this.pendingArchiveQueue.push(item);
    }
    void this.flushArchiveQueue();
  }

  private async flushArchiveQueue(): Promise<void> {
    if (this.isFlushingArchive || !this.accessToken || this.isDestroyed) return;
    if (this.pendingArchiveQueue.length === 0) return;
    this.isFlushingArchive = true;
    try {
      while (this.pendingArchiveQueue.length > 0 && this.accessToken && !this.isDestroyed) {
        const batch = this.pendingArchiveQueue.splice(0, this.pendingArchiveQueue.length);
        const byShard = new Map<string, ClipboardItem[]>();
        for (const item of batch) {
          const shard = shardNameForTimestamp(item.createdAt);
          const list = byShard.get(shard) || [];
          list.push(item);
          byShard.set(shard, list);
        }

        const nextShards = new Set(this.localRegister.archivedShards || []);
        for (const [shardName, entries] of byShard.entries()) {
          await this.mergeIntoShard(shardName, entries);
          nextShards.add(shardName);
          this.loadedShards.add(shardName);
        }

        this.localRegister = {
          ...this.localRegister,
          archivedShards: Array.from(nextShards).sort((a, b) => b.localeCompare(a)),
          updatedAt: Date.now(),
        };
        saveLocalRegisterCache(this.localRegister);
        this.scheduleWrite(150);
      }
    } finally {
      this.isFlushingArchive = false;
    }
  }

  private async mergeIntoShard(shardName: string, incoming: ClipboardItem[]): Promise<void> {
    let fileId = this.shardFileIds.get(shardName);
    if (!fileId) {
      const listRes = await this.authFetch(
        `https://www.googleapis.com/drive/v3/files?spaces=appDataFolder&pageSize=10&q=${encodeURIComponent(
          `name = '${shardName}' and trashed = false`
        )}&fields=files(id,name)`
      );
      if (listRes.ok) {
        const listData = await listRes.json();
        const hit = (listData.files || [])[0];
        if (hit?.id) {
          fileId = hit.id;
          this.shardFileIds.set(shardName, hit.id);
        }
      }
    }

    const merged = new Map<string, ClipboardItem>();
    if (fileId) {
      try {
        const res = await this.authFetch(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`
        );
        if (res.ok) {
          const existing = (await res.json()) as { items?: ClipboardItem[] };
          for (const item of existing.items || []) {
            if (item && item.id && item.hlc) merged.set(item.id, item);
          }
        }
      } catch {
        // overwrite only with new batch if unreadable
      }
    }

    for (const item of incoming) {
      const ex = merged.get(item.id);
      if (!ex || compareHlc(item.hlc, ex.hlc) > 0) {
        merged.set(item.id, item);
      }
    }

    const payload = JSON.stringify({
      schemaVersion: 1,
      items: Array.from(merged.values()).sort((a, b) => compareHlc(b.hlc, a.hlc)),
      updatedAt: Date.now(),
    });

    if (fileId) {
      const res = await this.authFetch(
        `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(fileId)}?uploadType=media`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: payload,
        }
      );
      if (res.status === 404) {
        this.shardFileIds.delete(shardName);
        fileId = undefined;
      }
    }

    if (!fileId) {
      const boundary = 'ds_shard_' + Math.random().toString(36).slice(2);
      const metadata = JSON.stringify({
        name: shardName,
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
      if (res.ok) {
        const created = (await res.json()) as { id?: string };
        if (created.id) this.shardFileIds.set(shardName, created.id);
      }
    }
  }

  deleteHistoryItem(id: string): void {
    this.lastActivityAt = Date.now();
    const merged = this.buildSnapshot().history.find(h => h.id === id);
    if (merged?.imageFileId) {
      void this.deleteDriveAppFile(merged.imageFileId);
    }
    this.loadedArchiveItems.delete(id);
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
    const { kept, overflow } = pruneHistoryMapWithOverflow({
      ...(this.localRegister.history || {}),
      [id]: tombstone,
    });
    if (overflow.length > 0) {
      this.queueOverflowForArchive(overflow);
    }
    this.localRegister = {
      ...this.localRegister,
      history: kept,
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
    if (merged?.imageFileId) {
      void this.deleteDriveAppFile(merged.imageFileId);
    }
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
    maxDownloads?: number | null;
    expiresAt?: number | null;
  }): DeviceDropFileItem {
    this.lastActivityAt = Date.now();
    const id = 'f_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
    const hlc = tickHlc(this.getLatestHlc(), this.deviceId);
    const normalizedMax =
      typeof meta.maxDownloads === 'number' && meta.maxDownloads > 0
        ? Math.floor(meta.maxDownloads)
        : meta.autoDeleteAfterDownload
        ? 1
        : null;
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
      autoDeleteAfterDownload: Boolean(normalizedMax === 1 || meta.autoDeleteAfterDownload),
      maxDownloads: normalizedMax,
      downloadCount: 0,
      expiresAt: typeof meta.expiresAt === 'number' && meta.expiresAt > 0 ? meta.expiresAt : null,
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

  recordDeviceFileDownload(id: string): { nextCount: number; shouldBurn: boolean } {
    this.lastActivityAt = Date.now();
    const existing = this.buildSnapshot().deviceFiles.find(f => f.id === id);
    if (!existing) return { nextCount: 0, shouldBurn: false };
    const nextCount = (existing.downloadCount || 0) + 1;
    const maxLimit = existing.maxDownloads ?? (existing.autoDeleteAfterDownload ? 1 : null);
    const shouldBurn = Boolean(maxLimit && nextCount >= maxLimit);
    if (!shouldBurn) {
      const hlc = tickHlc(existing.hlc || this.getLatestHlc(), this.deviceId);
      const updated: DeviceDropFileItem = {
        ...existing,
        downloadCount: nextCount,
        hlc,
      };
      this.localRegister = {
        ...this.localRegister,
        deviceLabel: this.deviceLabel,
        deviceFiles: { ...(this.localRegister.deviceFiles || {}), [id]: updated },
        updatedAt: Date.now(),
      };
      saveLocalRegisterCache(this.localRegister);
      this.emit();
      this.scheduleWrite(120);
    }
    return { nextCount, shouldBurn };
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

  async syncNow(userInitiated = true): Promise<void> {
    if (!this.accessToken || this.isDestroyed) return;
    if (!this.startPageToken) {
      await this.bootstrap();
      return;
    }
    if (userInitiated) {
      this.status = { ...this.status, phase: 'syncing', error: undefined };
      this.emit();
    }
    await this.pollChanges(userInitiated);
    if (this.hasPendingWrite) {
      await this.flushWrite(!userInitiated);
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
      // Silently refresh remote changes on focus; send heartbeat only if stale (>30s)
      if (Date.now() - this.lastHeartbeatAt > 30_000) {
        this.sendHeartbeat();
      }
      this.syncNow(false).catch(err => this.handleError(err));
      this.scheduleNextPoll();
      this.scheduleNextHeartbeat();
    } else {
      if (this.pollTimer) {
        clearTimeout(this.pollTimer);
        this.pollTimer = null;
      }
      if (this.heartbeatTimer) {
        clearTimeout(this.heartbeatTimer);
        this.heartbeatTimer = null;
      }
    }
  };

  private sendHeartbeat(): void {
    if (this.isDestroyed || !this.accessToken) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    this.lastHeartbeatAt = Date.now();
    this.localRegister = {
      ...this.localRegister,
      deviceLabel: this.deviceLabel,
      directSignals: pruneSignalsMap(this.localRegister.directSignals),
      lastSeenAt: Date.now(),
    };
    this.scheduleWrite(120, true);
  }

  private scheduleNextHeartbeat(): void {
    if (this.isDestroyed || !this.accessToken) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    if (this.heartbeatTimer) clearTimeout(this.heartbeatTimer);
    this.heartbeatTimer = setTimeout(() => {
      this.sendHeartbeat();
      this.scheduleNextHeartbeat();
    }, HEARTBEAT_INTERVAL_MS);
  }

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
    const merged = mergeRegisters(allRegisters, this.deviceId, this.loadedArchiveItems.values());
    const hasMoreHistory = merged.archivedShards.some(name => !this.loadedShards.has(name));
    return {
      ...merged,
      hasMoreHistory,
      isLoadingArchive: this.isLoadingArchive,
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

    // 2. List all device register & monthly history shard files in hidden appDataFolder
    const listRes = await this.authFetch(
      `https://www.googleapis.com/drive/v3/files?spaces=appDataFolder&pageSize=100&q=${encodeURIComponent(
        `(name contains '${REGISTER_PREFIX}' or name contains '${ARCHIVE_SHARD_PREFIX}') and trashed = false`
      )}&fields=files(id,name,modifiedTime)`
    );
    if (!listRes.ok) throw new Error(`Failed to list sync registers (${listRes.status})`);
    const listData = await listRes.json();
    const files: Array<{ id: string; name: string }> = listData.files || [];

    const ownName = `${REGISTER_PREFIX}${this.deviceId}.json`;

    await Promise.all(
      files.map(async file => {
        if (file.name.startsWith(ARCHIVE_SHARD_PREFIX) && file.name.endsWith('.json')) {
          this.shardFileIds.set(file.name, file.id);
          return;
        }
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
            const { kept: mergedHistory, overflow } = pruneHistoryMapWithOverflow(
              mergeRecordByHlc(remoteOwn.history, this.localRegister.history)
            );
            if (overflow.length > 0) {
              this.queueOverflowForArchive(overflow);
            }
            const mergedShards = Array.from(
              new Set([
                ...(remoteOwn.archivedShards || []),
                ...(this.localRegister.archivedShards || []),
              ])
            ).sort((a, b) => b.localeCompare(a));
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
              archivedShards: mergedShards,
              deviceFiles: mergedDeviceFiles,
              lastSeenAt: Date.now(),
            };
            saveLocalRegisterCache(this.localRegister);
          }
          return;
        }
        const remote = await this.downloadRegister(file.id);
        if (remote) this.remoteRegisters.set(devId, remote);
      })
    );

    // Ensure our own register exists on Drive and advertise presence for fast device transfer
    await this.flushWrite(false);

    this.status = {
      phase: 'synced',
      lastSyncedAt: Date.now(),
      activeDevices: this.buildSnapshot().activeDevices,
      error: undefined,
    };
    this.emit();
    this.scheduleNextPoll();
    // Quietly auto-trash expired DriveShield-tagged files once shortly after sign-in and every 30 min
    if (this.autoTrashTimer) clearInterval(this.autoTrashTimer);
    setTimeout(() => {
      void this.runExpiredAutoTrashSweep();
    }, 6_000);
    this.autoTrashTimer = setInterval(() => {
      void this.runExpiredAutoTrashSweep();
    }, 30 * 60_000);
  }

  private async runExpiredAutoTrashSweep(): Promise<void> {
    if (this.isDestroyed || !this.accessToken || this.isSweepingExpired) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    this.isSweepingExpired = true;
    try {
      const now = Date.now();
      // 1. Clean up expired My Devices registry entries (trash Drive file + tombstone)
      const currentFiles = this.buildSnapshot().deviceFiles;
      for (const f of currentFiles) {
        if (typeof f.expiresAt === 'number' && f.expiresAt > 0 && now >= f.expiresAt) {
          if (f.driveFileId) {
            await this.authFetch(
              `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(f.driveFileId)}`,
              {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ trashed: true }),
              }
            ).catch(() => {});
          }
          this.deleteDeviceFile(f.id);
        }
      }

      // 2. Silently trash Drive files tagged with ds_expires_at in the past (ID + appProperties only — zero filenames read)
      const q = encodeURIComponent(
        `trashed = false and (appProperties has { key='ds_source' and value='blind_drop' } or appProperties has { key='ds_source' and value='blind_drop_note' } or appProperties has { key='ds_source' and value='device_inbox' })`
      );
      const res = await this.authFetch(
        `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,appProperties)&pageSize=100`
      );
      if (!res.ok) return;
      const data = (await res.json()) as {
        files?: Array<{ id?: string; appProperties?: Record<string, string> }>;
      };
      for (const file of data.files || []) {
        if (!file?.id) continue;
        const expRaw = Number(file.appProperties?.ds_expires_at || 0);
        if (Number.isFinite(expRaw) && expRaw > 0 && now >= expRaw) {
          await this.authFetch(
            `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.id)}`,
            {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ trashed: true }),
            }
          ).catch(() => {});
        }
      }
    } catch {
      // Background hygiene only — never surface errors or spinners to the user
    } finally {
      this.isSweepingExpired = false;
    }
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

  private async pollChanges(userInitiated = false): Promise<void> {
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

        if (name.startsWith(ARCHIVE_SHARD_PREFIX) && name.endsWith('.json')) {
          this.shardFileIds.set(name, ch.fileId);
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
    const prevPhase = this.status.phase;
    const prevDevices = this.status.activeDevices;
    const nextDevices = this.buildSnapshot().activeDevices;
    this.status = {
      phase: 'synced',
      lastSyncedAt: Date.now(),
      activeDevices: nextDevices,
      error: undefined,
    };
    const shouldEmit =
      sawRemoteChange ||
      userInitiated ||
      prevPhase !== 'synced' ||
      prevDevices !== nextDevices;
    if (shouldEmit) {
      this.emit();
    }
  }

  private scheduleWrite(delayMs: number, silent = false): void {
    this.hasPendingWrite = true;
    if (!silent) {
      this.hasUserDirtyWrite = true;
    }
    if (this.writeTimer) clearTimeout(this.writeTimer);
    this.writeTimer = setTimeout(() => {
      this.flushWrite(!this.hasUserDirtyWrite).catch(err => this.handleError(err));
    }, delayMs);
  }

  private async flushWrite(silent = false): Promise<void> {
    if (this.isDestroyed || !this.accessToken) return;
    if (this.isWriting) {
      this.hasPendingWrite = true;
      if (!silent) this.hasUserDirtyWrite = true;
      return;
    }

    const shouldShowSyncing = !silent || this.hasUserDirtyWrite;
    this.isWriting = true;
    this.hasPendingWrite = false;
    this.hasUserDirtyWrite = false;
    if (shouldShowSyncing) {
      this.status = { ...this.status, phase: 'syncing', error: undefined };
      this.emit();
    }

    try {
      this.localRegister = {
        ...this.localRegister,
        directSignals: pruneSignalsMap(this.localRegister.directSignals),
        lastSeenAt: Date.now(),
      };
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

      const prevPhase = this.status.phase;
      const prevDevices = this.status.activeDevices;
      const nextDevices = this.buildSnapshot().activeDevices;
      this.status = {
        phase: 'synced',
        lastSyncedAt: Date.now(),
        activeDevices: nextDevices,
        error: undefined,
      };
      if (shouldShowSyncing || prevPhase !== 'synced' || prevDevices !== nextDevices) {
        this.emit();
      }
    } finally {
      this.isWriting = false;
      if (this.hasPendingWrite && !this.isDestroyed && this.accessToken) {
        this.scheduleWrite(180, !this.hasUserDirtyWrite);
      }
    }
  }

  private scheduleNextPoll(): void {
    if (this.isDestroyed || !this.accessToken) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) return;
    if (this.pollTimer) clearTimeout(this.pollTimer);

    const idleMs = Date.now() - this.lastActivityAt;
    // Quota-smart adaptive delta polling (changes.list startPageToken):
    // 4s active -> 10s warm -> 30s idle -> 60s deep idle (~90% fewer API calls)
    const baseInterval =
      idleMs < 20_000
        ? 4_000
        : idleMs < 120_000
        ? 10_000
        : idleMs < 600_000
        ? 30_000
        : 60_000;

    // Exponential backoff on errors / 429 rate limits (capped at 60s)
    const interval =
      this.consecutivePollErrors > 0
        ? Math.min(60_000, baseInterval * Math.pow(2, Math.min(this.consecutivePollErrors, 4)))
        : baseInterval;

    this.pollTimer = setTimeout(async () => {
      try {
        await this.pollChanges();
        this.consecutivePollErrors = 0;
      } catch (err) {
        this.consecutivePollErrors += 1;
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
