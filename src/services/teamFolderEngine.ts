import type {
  ClipboardItem,
  DriveFolderOption,
  HlcTimestamp,
  SharedSpaceFileItem,
  TeamSpaceRecord,
} from '../types/app';
import {
  classifyContent,
  compareHlc,
  getDeviceLabel,
  getOrCreateDeviceId,
  tickHlc,
} from './driveClipboardEngine';

const TEAM_SPACES_STORAGE_KEY = 'ds_team_spaces_v1';
const TEAM_SPACES_REGISTRY_FILE = 'driveshield_spaces_registry.json';
const TEAM_REGISTER_PREFIX = 'driveshield_team_';
const MAX_TEAM_HISTORY = 40;
const MAX_TEAM_ITEMS = 60;
const MAX_TEAM_FILES = 60;
const POLL_INTERVAL_MS = 3000;

export interface TeamDeviceRegister {
  schemaVersion: 1;
  deviceId: string;
  deviceLabel: string;
  liveText: string;
  liveHlc: HlcTimestamp;
  items: Record<string, ClipboardItem>;
  history: Record<string, ClipboardItem>;
  files: Record<string, SharedSpaceFileItem>;
  updatedAt: number;
}

export interface TeamFolderSnapshot {
  liveText: string;
  liveHlc: HlcTimestamp;
  liveUpdatedBy: string;
  items: ClipboardItem[];
  history: ClipboardItem[];
  files: SharedSpaceFileItem[];
  participants: number;
  lastSyncedAt: number | null;
  phase: 'idle' | 'syncing' | 'synced' | 'error';
  error?: string;
}

// ---------------------------------------------------------------------------
// Local saved spaces list (stores room metadata only — never owner secrets)
// ---------------------------------------------------------------------------

export function loadSavedTeamSpaces(): TeamSpaceRecord[] {
  try {
    const raw = localStorage.getItem(TEAM_SPACES_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is TeamSpaceRecord =>
        item &&
        typeof item.id === 'string' &&
        typeof item.label === 'string' &&
        (item.mode === 'folder' || item.mode === 'link')
    );
  } catch {
    return [];
  }
}

export function saveSavedTeamSpaces(spaces: TeamSpaceRecord[]): void {
  try {
    localStorage.setItem(TEAM_SPACES_STORAGE_KEY, JSON.stringify(spaces));
  } catch {
    // ignore storage quota failures
  }
}

function mergeSpaceRecords(
  local: TeamSpaceRecord[],
  remote: TeamSpaceRecord[]
): TeamSpaceRecord[] {
  const byId = new Map<string, TeamSpaceRecord>();
  for (const s of [...local, ...remote]) {
    if (!s?.id) continue;
    const prev = byId.get(s.id);
    const sTs = s.updatedAt || s.createdAt || 0;
    const prevTs = prev ? prev.updatedAt || prev.createdAt || 0 : -1;
    if (!prev || sTs >= prevTs) {
      byId.set(s.id, s);
    }
  }
  return Array.from(byId.values())
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .slice(0, 60);
}

async function findSpacesRegistryFileId(accessToken: string): Promise<string | null> {
  const q = encodeURIComponent(`name = '${TEAM_SPACES_REGISTRY_FILE}' and trashed = false`);
  const res = await fetch(
    `https://www.googleapis.com/drive/v3/files?spaces=appDataFolder&q=${q}&fields=files(id)&pageSize=1`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  if (!res.ok) return null;
  const data = (await res.json()) as { files?: Array<{ id?: string }> };
  return data.files?.[0]?.id || null;
}

export async function syncTeamSpacesRegistry(
  accessToken: string,
  localSpaces: TeamSpaceRecord[]
): Promise<TeamSpaceRecord[]> {
  try {
    const fileId = await findSpacesRegistryFileId(accessToken);
    let remoteSpaces: TeamSpaceRecord[] = [];
    if (fileId) {
      const res = await fetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`,
        { headers: { Authorization: `Bearer ${accessToken}` }, cache: 'no-store' }
      );
      if (res.ok) {
        const parsed = (await res.json().catch(() => null)) as {
          schemaVersion?: number;
          spaces?: TeamSpaceRecord[];
        } | null;
        if (parsed?.schemaVersion === 1 && Array.isArray(parsed.spaces)) {
          remoteSpaces = parsed.spaces;
        }
      }
    }
    const merged = mergeSpaceRecords(localSpaces, remoteSpaces);
    const activeOnly = merged.filter(s => !s.deleted);
    saveSavedTeamSpaces(activeOnly);
    // Keep remote copy fresh if local had additions not yet uploaded
    if (merged.length > 0 && merged.length !== remoteSpaces.length) {
      void saveTeamSpacesRegistry(accessToken, merged, fileId).catch(() => {});
    }
    return activeOnly;
  } catch {
    return localSpaces.filter(s => !s.deleted);
  }
}

export async function saveTeamSpacesRegistry(
  accessToken: string,
  spaces: TeamSpaceRecord[],
  knownFileId?: string | null
): Promise<string | null> {
  try {
    const fileId = knownFileId ?? (await findSpacesRegistryFileId(accessToken));
    // Never store passcodes in Drive — metadata & sealed tokens only
    const sanitized = spaces.slice(0, 60).map(s => ({
      id: s.id,
      label: s.label,
      mode: s.mode,
      role: s.role,
      folderId: s.folderId,
      token: s.token,
      hasPasscode: s.hasPasscode,
      expiresAt: s.expiresAt ?? null,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt || Date.now(),
      deleted: Boolean(s.deleted),
      isOfflineCapable: s.isOfflineCapable,
    }));
    const payload = JSON.stringify({
      schemaVersion: 1,
      spaces: sanitized,
      updatedAt: Date.now(),
    });

    if (fileId) {
      const patchRes = await fetch(
        `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(fileId)}?uploadType=media`,
        {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: payload,
        }
      );
      if (patchRes.ok) return fileId;
      if (patchRes.status !== 404) return null;
    }

    const boundary = 'ds_sp_reg_' + Date.now().toString(36);
    const metadata = JSON.stringify({
      name: TEAM_SPACES_REGISTRY_FILE,
      parents: ['appDataFolder'],
      mimeType: 'application/json',
    });
    const body =
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n` +
      `--${boundary}\r\nContent-Type: application/json\r\n\r\n${payload}\r\n--${boundary}--`;
    const res = await fetch(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': `multipart/related; boundary=${boundary}`,
        },
        body,
      }
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { id?: string };
    return data.id || null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Drive folder helpers for Option A (separate Gmail accounts)
// ---------------------------------------------------------------------------

export async function listSharedWithMeFolders(accessToken: string): Promise<DriveFolderOption[]> {
  const q = encodeURIComponent(
    "mimeType = 'application/vnd.google-apps.folder' and trashed = false and sharedWithMe = true"
  );
  const res = await fetch(
    `https://www.googleapis.com/drive/v3/files?q=${q}&pageSize=40&fields=files(id,name)&orderBy=modifiedTime%20desc`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  if (!res.ok) {
    throw new Error(`Could not list shared folders (${res.status})`);
  }
  const data = (await res.json()) as { files?: Array<{ id?: string; name?: string }> };
  return (data.files || [])
    .filter((f): f is { id: string; name: string } => Boolean(f.id && f.name))
    .map(f => ({ id: f.id, name: f.name }));
}

export async function createTeamDriveFolder(
  accessToken: string,
  label: string
): Promise<DriveFolderOption> {
  const cleanName = `DriveShield Team - ${label.trim() || 'Shared Clipboard'}`.slice(0, 90);
  const res = await fetch('https://www.googleapis.com/drive/v3/files?fields=id,name', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      name: cleanName,
      mimeType: 'application/vnd.google-apps.folder',
      appProperties: { ds_source: 'team_clipboard_folder' },
    }),
  });
  if (!res.ok) {
    throw new Error(`Could not create Google Drive folder (${res.status})`);
  }
  const data = (await res.json()) as { id?: string; name?: string };
  if (!data.id) throw new Error('Google Drive did not return a folder ID');
  return { id: data.id, name: data.name || cleanName };
}

export async function verifyAccessibleDriveFolder(
  accessToken: string,
  folderId: string
): Promise<DriveFolderOption> {
  const trimmed = folderId.trim();
  if (!/^[a-zA-Z0-9_-]{10,120}$/.test(trimmed)) {
    throw new Error('Enter a valid Google Drive Folder ID.');
  }
  const res = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(trimmed)}?fields=id,name,mimeType,trashed`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  if (!res.ok) {
    throw new Error(
      'Could not open that folder. Make sure the owner shared it with this Gmail account as Editor.'
    );
  }
  const data = (await res.json()) as {
    id?: string;
    name?: string;
    mimeType?: string;
    trashed?: boolean;
  };
  if (data.trashed || data.mimeType !== 'application/vnd.google-apps.folder' || !data.id) {
    throw new Error('That ID does not belong to an active Google Drive folder.');
  }
  return { id: data.id, name: data.name || 'Shared Folder' };
}

export function extractFolderIdFromInput(input: string): string {
  const trimmed = input.trim();
  const match = /\/folders\/([a-zA-Z0-9_-]{10,120})/.exec(trimmed);
  if (match) return match[1];
  return trimmed;
}

// ---------------------------------------------------------------------------
// Per-device CRDT engine inside any shared Google Drive folder (Option A)
// ---------------------------------------------------------------------------

export class TeamFolderEngine {
  private readonly folderId: string;
  private readonly deviceId: string;
  private readonly deviceLabel: string;
  private readonly onUpdate: (snap: TeamFolderSnapshot) => void;

  private accessToken: string;
  private actorLabel: string;
  private ownFileId: string | null = null;
  private localReg: TeamDeviceRegister;
  private remoteRegs: Map<string, TeamDeviceRegister> = new Map();
  private peerModifiedTimes: Map<string, string> = new Map();
  private peerDocCache: Map<string, TeamDeviceRegister> = new Map();

  private pollTimer: number | null = null;
  private pushTimer: number | null = null;
  private stopped = false;
  private isSyncing = false;
  private dirty = false;
  private lastSyncedAt: number | null = null;
  private lastError: string | undefined;

  constructor(
    folderId: string,
    accessToken: string,
    actorLabel: string,
    onUpdate: (snap: TeamFolderSnapshot) => void
  ) {
    this.folderId = folderId;
    this.accessToken = accessToken;
    this.deviceId = getOrCreateDeviceId();
    this.deviceLabel = getDeviceLabel();
    this.actorLabel = actorLabel || this.deviceLabel;
    this.onUpdate = onUpdate;
    this.localReg = {
      schemaVersion: 1,
      deviceId: this.deviceId,
      deviceLabel: this.actorLabel,
      liveText: '',
      liveHlc: { wall: 0, logical: 0, deviceId: this.deviceId },
      items: {},
      history: {},
      files: {},
      updatedAt: Date.now(),
    };
  }

  public updateToken(nextToken: string): void {
    this.accessToken = nextToken;
  }

  public updateActorLabel(nextLabel: string): void {
    const clean = nextLabel.trim() || this.deviceLabel;
    this.actorLabel = clean;
    this.localReg.deviceLabel = clean;
  }

  public start(): void {
    this.stopped = false;
    this.emit('syncing');
    void this.syncNow(true);
    this.pollTimer = window.setInterval(() => {
      if (this.stopped || document.hidden) return;
      void this.syncNow(false);
    }, POLL_INTERVAL_MS);
  }

  public stop(): void {
    this.stopped = true;
    if (this.pollTimer !== null) {
      window.clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.pushTimer !== null) {
      window.clearTimeout(this.pushTimer);
      this.pushTimer = null;
    }
  }

  private nextHlc(): HlcTimestamp {
    let maxPrev = this.localReg.liveHlc;
    for (const reg of this.remoteRegs.values()) {
      if (compareHlc(reg.liveHlc, maxPrev) > 0) maxPrev = reg.liveHlc;
      for (const item of Object.values(reg.items || {})) {
        if (item?.hlc && compareHlc(item.hlc, maxPrev) > 0) maxPrev = item.hlc;
      }
      for (const f of Object.values(reg.files || {})) {
        if (f?.hlc && compareHlc(f.hlc, maxPrev) > 0) maxPrev = f.hlc;
      }
    }
    return tickHlc(maxPrev, this.deviceId);
  }

  private schedulePush(): void {
    this.dirty = true;
    if (this.pushTimer !== null) window.clearTimeout(this.pushTimer);
    this.pushTimer = window.setTimeout(() => {
      this.pushTimer = null;
      void this.syncNow(false);
    }, 550);
  }

  public setLiveText(text: string): void {
    this.localReg.liveText = text.slice(0, 200_000);
    this.localReg.liveHlc = this.nextHlc();
    this.localReg.deviceLabel = this.actorLabel;
    this.localReg.updatedAt = Date.now();
    this.emit('synced');
    this.schedulePush();
  }

  public recordHistory(text: string): void {
    if (!text.trim()) return;
    const hlc = this.nextHlc();
    const id = `th_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    this.localReg.history[id] = {
      id,
      content: text.slice(0, 100_000),
      kind: classifyContent(text),
      pinned: false,
      deleted: false,
      deviceId: this.deviceId,
      deviceLabel: this.actorLabel,
      hlc,
      createdAt: Date.now(),
    };
    this.trimLocalHistory();
    this.emit('synced');
    this.schedulePush();
  }

  public pinItem(text: string): void {
    if (!text.trim()) return;
    const hlc = this.nextHlc();
    const id = `ti_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    this.localReg.items[id] = {
      id,
      content: text.slice(0, 100_000),
      kind: classifyContent(text),
      pinned: true,
      deleted: false,
      deviceId: this.deviceId,
      deviceLabel: this.actorLabel,
      hlc,
      createdAt: Date.now(),
    };
    this.emit('synced');
    this.schedulePush();
  }

  public deleteItem(id: string): void {
    const hlc = this.nextHlc();
    const existing = this.findItem(id);
    this.localReg.items[id] = {
      id,
      content: '',
      kind: existing?.kind || 'text',
      pinned: false,
      deleted: true,
      deviceId: this.deviceId,
      deviceLabel: this.actorLabel,
      hlc,
      createdAt: existing?.createdAt || Date.now(),
    };
    this.emit('synced');
    this.schedulePush();
  }

  public async uploadFile(
    file: File,
    onProgress?: (percent: number) => void
  ): Promise<SharedSpaceFileItem> {
    if (!file || file.size <= 0) {
      throw new Error('Cannot upload an empty (0-byte) file.');
    }
    const safeName = file.name.replace(/[/\\:*?"<>|]/g, '_').slice(0, 180) || 'shared_file.bin';
    const mimeType = file.type || 'application/octet-stream';
    let driveFileId = '';
    let reportedSize = 0;

    if (file.size <= 25 * 1024 * 1024) {
      const fileBytes = await file.arrayBuffer();
      if (fileBytes.byteLength === 0) {
        throw new Error('Selected file could not be read (0 bytes).');
      }
      const boundary = 'ds_team_' + Date.now().toString(36);
      const metadata = JSON.stringify({
        name: safeName,
        parents: [this.folderId],
        mimeType,
        appProperties: { ds_source: 'team_clipboard_file' },
      });
      const body = new Blob([
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n`,
        `--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`,
        fileBytes,
        `\r\n--${boundary}--`,
      ]);
      onProgress?.(35);
      const res = await fetch(
        'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,size',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.accessToken}`,
            'Content-Type': `multipart/related; boundary=${boundary}`,
          },
          body,
        }
      );
      if (!res.ok) {
        throw new Error(`Upload failed (${res.status}). Check folder Editor permission.`);
      }
      const data = (await res.json()) as { id?: string; size?: string };
      driveFileId = data.id || '';
      reportedSize = Number(data.size || 0);
      onProgress?.(100);
    } else {
      const initRes = await fetch(
        'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,size',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.accessToken}`,
            'Content-Type': 'application/json; charset=UTF-8',
            'X-Upload-Content-Type': mimeType,
            'X-Upload-Content-Length': String(file.size),
          },
          body: JSON.stringify({
            name: safeName,
            parents: [this.folderId],
            mimeType,
            appProperties: { ds_source: 'team_clipboard_file' },
          }),
        }
      );
      if (!initRes.ok) {
        throw new Error(`Could not start large upload (${initRes.status}).`);
      }
      const sessionUri = initRes.headers.get('location') || initRes.headers.get('Location');
      if (!sessionUri) {
        throw new Error('Google Drive did not return an upload session URL.');
      }
      const uploaded = await new Promise<{ id?: string; size?: string }>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('PUT', sessionUri);
        xhr.setRequestHeader('Content-Type', mimeType);
        xhr.upload.onprogress = e => {
          if (e.lengthComputable) onProgress?.(Math.round((e.loaded / e.total) * 100));
        };
        xhr.onload = () => {
          if (xhr.status >= 200 && xhr.status < 300) {
            try {
              resolve(JSON.parse(xhr.responseText || '{}'));
            } catch {
              resolve({});
            }
          } else {
            reject(new Error(`Large upload failed (${xhr.status}).`));
          }
        };
        xhr.onerror = () => reject(new Error('Network error during file upload.'));
        xhr.send(file);
      });
      driveFileId = uploaded.id || '';
      reportedSize = Number(uploaded.size || 0);
    }

    if (!driveFileId || reportedSize <= 0) {
      if (driveFileId) {
        await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveFileId)}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${this.accessToken}` },
        }).catch(() => {});
      }
      throw new Error('Upload verification failed: Google Drive saved 0 bytes.');
    }

    const hlc = this.nextHlc();
    const record: SharedSpaceFileItem = {
      id: `tf_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      driveFileId,
      name: safeName,
      size: reportedSize,
      mimeType,
      uploadedBy: this.actorLabel,
      createdAt: Date.now(),
      deleted: false,
      hlc,
    };
    this.localReg.files[record.id] = record;
    this.emit('synced');
    await this.pushOwnRegister();
    return record;
  }

  public async downloadFile(file: SharedSpaceFileItem): Promise<void> {
    const res = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.driveFileId)}?alt=media`,
      {
        headers: { Authorization: `Bearer ${this.accessToken}` },
        cache: 'no-store',
      }
    );
    if (!res.ok) {
      throw new Error(`Could not download file (${res.status}).`);
    }
    const blob = await res.blob();
    if (file.size > 0 && blob.size === 0) {
      throw new Error('Download verification failed: received an empty (0-byte) file.');
    }
    if (file.size > 0 && blob.size < file.size) {
      throw new Error('Download was incomplete. Please try again.');
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = file.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  public async deleteFile(file: SharedSpaceFileItem): Promise<void> {
    await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.driveFileId)}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ trashed: true }),
    }).catch(() => {});

    const hlc = this.nextHlc();
    this.localReg.files[file.id] = {
      ...file,
      deleted: true,
      size: 0,
      hlc,
    };
    this.emit('synced');
    this.schedulePush();
  }

  public async syncNow(forceReloadOwn = false): Promise<void> {
    if (this.stopped || this.isSyncing) return;
    this.isSyncing = true;
    try {
      const q = encodeURIComponent(
        `'${this.folderId}' in parents and name contains '${TEAM_REGISTER_PREFIX}' and trashed = false`
      );
      const listRes = await fetch(
        `https://www.googleapis.com/drive/v3/files?q=${q}&pageSize=50&fields=files(id,name,modifiedTime)`,
        { headers: { Authorization: `Bearer ${this.accessToken}` } }
      );
      if (!listRes.ok) {
        if (listRes.status === 404 || listRes.status === 403) {
          throw new Error('Folder access denied. Check that this Gmail account has Editor access.');
        }
        throw new Error(`Sync failed (${listRes.status})`);
      }
      const listData = (await listRes.json()) as {
        files?: Array<{ id?: string; name?: string }>;
      };
      const ownName = `${TEAM_REGISTER_PREFIX}${this.deviceId}.json`;
      const nextRemote = new Map<string, TeamDeviceRegister>();

      await Promise.all(
        (listData.files || []).map(async f => {
          if (!f.id || !f.name) return;
          if (f.name === ownName) {
            this.ownFileId = f.id;
            if (!forceReloadOwn || this.dirty) return;
          }

          // Smart polling: skip re-downloading peer JSON when Drive modifiedTime is unchanged
          const modTime = (f as { modifiedTime?: string }).modifiedTime || '';
          const cachedDoc = this.peerDocCache.get(f.id);
          if (
            f.name !== ownName &&
            modTime &&
            cachedDoc &&
            this.peerModifiedTimes.get(f.id) === modTime
          ) {
            nextRemote.set(cachedDoc.deviceId, cachedDoc);
            return;
          }

          const contentRes = await fetch(
            `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(f.id)}?alt=media`,
            {
              headers: { Authorization: `Bearer ${this.accessToken}` },
              cache: 'no-store',
            }
          );
          if (!contentRes.ok) return;
          const doc = (await contentRes.json().catch(() => null)) as TeamDeviceRegister | null;
          if (!doc || doc.schemaVersion !== 1 || !doc.deviceId) return;

          if (doc.deviceId === this.deviceId) {
            if (!this.dirty && compareHlc(doc.liveHlc, this.localReg.liveHlc) > 0) {
              this.localReg = doc;
            }
          } else {
            if (modTime) this.peerModifiedTimes.set(f.id, modTime);
            this.peerDocCache.set(f.id, doc);
            nextRemote.set(doc.deviceId, doc);
          }
        })
      );

      this.remoteRegs = nextRemote;

      if (this.dirty || !this.ownFileId) {
        await this.pushOwnRegister();
      }

      this.lastSyncedAt = Date.now();
      this.lastError = undefined;
      this.emit('synced');
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : 'Shared folder sync failed';
      this.emit('error');
    } finally {
      this.isSyncing = false;
    }
  }

  private async pushOwnRegister(): Promise<void> {
    this.dirty = false;
    this.localReg.updatedAt = Date.now();
    this.localReg.deviceLabel = this.actorLabel;
    const payload = JSON.stringify(this.localReg);
    const ownName = `${TEAM_REGISTER_PREFIX}${this.deviceId}.json`;

    if (this.ownFileId) {
      const res = await fetch(
        `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(this.ownFileId)}?uploadType=media`,
        {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${this.accessToken}`,
            'Content-Type': 'application/json',
          },
          body: payload,
        }
      );
      if (res.ok) return;
      if (res.status !== 404) {
        this.dirty = true;
        throw new Error(`Could not save shared clipboard update (${res.status})`);
      }
      this.ownFileId = null;
    }

    const boundary = 'ds_team_reg_' + Date.now().toString(36);
    const metadata = JSON.stringify({
      name: ownName,
      parents: [this.folderId],
      mimeType: 'application/json',
      appProperties: { ds_source: 'team_clipboard_state' },
    });
    const body =
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n` +
      `--${boundary}\r\nContent-Type: application/json\r\n\r\n${payload}\r\n--${boundary}--`;
    const res = await fetch(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.accessToken}`,
          'Content-Type': `multipart/related; boundary=${boundary}`,
        },
        body,
      }
    );
    if (!res.ok) {
      this.dirty = true;
      throw new Error(`Could not initialize shared state (${res.status})`);
    }
    const created = (await res.json()) as { id?: string };
    if (created.id) this.ownFileId = created.id;
  }

  private trimLocalHistory(): void {
    const entries = Object.values(this.localReg.history)
      .sort((a, b) => compareHlc(b.hlc, a.hlc))
      .slice(0, MAX_TEAM_HISTORY);
    this.localReg.history = Object.fromEntries(entries.map(e => [e.id, e]));
  }

  private findItem(id: string): ClipboardItem | undefined {
    if (this.localReg.items[id]) return this.localReg.items[id];
    for (const reg of this.remoteRegs.values()) {
      if (reg.items?.[id]) return reg.items[id];
    }
    return undefined;
  }

  private buildMergedSnapshot(phase: TeamFolderSnapshot['phase']): TeamFolderSnapshot {
    const allRegs = [this.localReg, ...this.remoteRegs.values()];

    let liveWinner = this.localReg;
    for (const reg of allRegs) {
      if (compareHlc(reg.liveHlc, liveWinner.liveHlc) > 0) {
        liveWinner = reg;
      }
    }

    const itemsMap = new Map<string, ClipboardItem>();
    const historyMap = new Map<string, ClipboardItem>();
    const filesMap = new Map<string, SharedSpaceFileItem>();

    for (const reg of allRegs) {
      for (const item of Object.values(reg.items || {})) {
        if (!item?.id || !item.hlc) continue;
        const prev = itemsMap.get(item.id);
        if (!prev || compareHlc(item.hlc, prev.hlc) > 0) {
          itemsMap.set(item.id, item);
        }
      }
      for (const h of Object.values(reg.history || {})) {
        if (!h?.id || !h.hlc) continue;
        const prev = historyMap.get(h.id);
        if (!prev || compareHlc(h.hlc, prev.hlc) > 0) {
          historyMap.set(h.id, h);
        }
      }
      for (const f of Object.values(reg.files || {})) {
        if (!f?.id || !f.hlc) continue;
        const prev = filesMap.get(f.id);
        if (!prev || compareHlc(f.hlc, prev.hlc) > 0) {
          filesMap.set(f.id, f);
        }
      }
    }

    return {
      liveText: liveWinner.liveText || '',
      liveHlc: liveWinner.liveHlc,
      liveUpdatedBy: liveWinner.deviceLabel || '',
      items: Array.from(itemsMap.values())
        .filter(i => !i.deleted)
        .sort((a, b) => compareHlc(b.hlc, a.hlc))
        .slice(0, MAX_TEAM_ITEMS),
      history: Array.from(historyMap.values())
        .filter(h => !h.deleted)
        .sort((a, b) => compareHlc(b.hlc, a.hlc))
        .slice(0, MAX_TEAM_HISTORY),
      files: Array.from(filesMap.values())
        .filter(f => !f.deleted)
        .sort((a, b) => compareHlc(b.hlc, a.hlc))
        .slice(0, MAX_TEAM_FILES),
      participants: allRegs.length,
      lastSyncedAt: this.lastSyncedAt,
      phase,
      error: this.lastError,
    };
  }

  private emit(phase: TeamFolderSnapshot['phase']): void {
    this.onUpdate(this.buildMergedSnapshot(phase));
  }
}
