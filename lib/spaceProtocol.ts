import crypto from 'node:crypto';
import {
  isValidDriveId,
  sanitizeFilename,
  type SealedCapabilityPayload,
  resolveOwnerAccessToken,
} from './dropProtocol.js';

const globalForKey = globalThis as typeof globalThis & { __dsEphemeralKey?: Buffer };

function getSpaceKey(): Buffer {
  const envKey = process.env.DROP_MASTER_KEY;
  if (envKey && envKey.trim().length >= 16) {
    return crypto.createHash('sha256').update(envKey.trim()).digest();
  }
  if (!globalForKey.__dsEphemeralKey) {
    globalForKey.__dsEphemeralKey = crypto.randomBytes(32);
  }
  return globalForKey.__dsEphemeralKey;
}

export const SPACE_STATE_FILENAME = 'driveshield_space_state.json';
const SPACE_AAD = Buffer.from('driveshield-space-v1');

export interface SpaceCapabilityPayload {
  v: 1;
  id: string;
  label: string;
  folderId: string;
  createdAt: number;
  credType: 'refresh' | 'access';
  cred: string;
  ownerEmail?: string;
  expiresAt?: number | null;
  passcodeHash?: string;
  maxBytes: number;
  /** 'edit' (default) allows editing & uploading; 'view' restricts to read & download only */
  role?: 'edit' | 'view';
}

export interface HlcTs {
  wall: number;
  logical: number;
  deviceId: string;
}

export interface SpaceClipEntry {
  id: string;
  content: string;
  kind: 'text' | 'url' | 'code' | 'image';
  pinned: boolean;
  deleted?: boolean;
  deviceId: string;
  deviceLabel: string;
  hlc: HlcTs;
  createdAt: number;
}

export interface SpaceFileEntry {
  id: string;
  driveFileId: string;
  name: string;
  size: number;
  mimeType: string;
  uploadedBy: string;
  createdAt: number;
  deleted?: boolean;
  hlc: HlcTs;
}

export interface SpaceStateDoc {
  schemaVersion: 1;
  label: string;
  liveText: string;
  liveHlc: HlcTs;
  liveUpdatedBy: string;
  items: Record<string, SpaceClipEntry>;
  history: Record<string, SpaceClipEntry>;
  files: Record<string, SpaceFileEntry>;
  revoked?: boolean;
  updatedAt: number;
}

export function sealSpaceCapability(payload: SpaceCapabilityPayload): string {
  const key = getSpaceKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(SPACE_AAD);
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv, tag, encrypted].map(buf => buf.toString('base64url')).join('.');
}

export function unsealSpaceCapability(token: string): SpaceCapabilityPayload | null {
  try {
    if (!token || typeof token !== 'string' || token.length > 4096) return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [ivB64, tagB64, dataB64] = parts;
    const iv = Buffer.from(ivB64, 'base64url');
    const tag = Buffer.from(tagB64, 'base64url');
    const data = Buffer.from(dataB64, 'base64url');
    if (iv.length !== 12 || tag.length !== 16 || data.length === 0) return null;

    const key = getSpaceKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(SPACE_AAD);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(data), decipher.final()]);
    const parsed = JSON.parse(decrypted.toString('utf8')) as SpaceCapabilityPayload;
    if (
      parsed.v !== 1 ||
      !isValidDriveId(parsed.folderId) ||
      typeof parsed.cred !== 'string' ||
      !parsed.cred
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function isSpaceExpired(cap: SpaceCapabilityPayload): boolean {
  return typeof cap.expiresAt === 'number' && cap.expiresAt > 0 && Date.now() >= cap.expiresAt;
}

export async function resolveSpaceAccessToken(cap: SpaceCapabilityPayload): Promise<string> {
  const shim: SealedCapabilityPayload = {
    v: 1,
    id: cap.id,
    label: cap.label,
    folderId: cap.folderId,
    folderName: cap.label,
    maxBytes: cap.maxBytes,
    allowText: true,
    epoch: 1,
    createdAt: cap.createdAt,
    credType: cap.credType,
    cred: cap.cred,
    ownerEmail: cap.ownerEmail,
  };
  return resolveOwnerAccessToken(shim);
}

export function createEmptySpaceState(label: string): SpaceStateDoc {
  return {
    schemaVersion: 1,
    label: sanitizeFilename(label || 'Shared Space', 'Shared Space').slice(0, 80),
    liveText: '',
    liveHlc: { wall: 0, logical: 0, deviceId: 'init' },
    liveUpdatedBy: '',
    items: {},
    history: {},
    files: {},
    revoked: false,
    updatedAt: Date.now(),
  };
}

export function compareHlcTs(a: HlcTs, b: HlcTs): number {
  if (a.wall !== b.wall) return a.wall - b.wall;
  if (a.logical !== b.logical) return a.logical - b.logical;
  return String(a.deviceId || '').localeCompare(String(b.deviceId || ''));
}

export async function getSpaceStateModifiedTime(
  accessToken: string,
  folderId: string
): Promise<{ fileId: string | null; modifiedMs: number }> {
  const q = encodeURIComponent(
    `'${folderId}' in parents and name = '${SPACE_STATE_FILENAME}' and trashed = false`
  );
  const listRes = await fetch(
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,modifiedTime)&pageSize=1`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  if (!listRes.ok) {
    throw new Error(`Could not inspect shared space (${listRes.status})`);
  }
  const listData = (await listRes.json()) as {
    files?: Array<{ id?: string; modifiedTime?: string }>;
  };
  const file = listData.files?.[0];
  if (!file?.id) return { fileId: null, modifiedMs: 0 };
  const ms = file.modifiedTime ? Date.parse(file.modifiedTime) : 0;
  return { fileId: file.id, modifiedMs: Number.isFinite(ms) ? ms : 0 };
}

export async function findOrReadSpaceState(
  accessToken: string,
  folderId: string,
  fallbackLabel: string
): Promise<{ fileId: string | null; state: SpaceStateDoc }> {
  const q = encodeURIComponent(
    `'${folderId}' in parents and name = '${SPACE_STATE_FILENAME}' and trashed = false`
  );
  const listRes = await fetch(
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)&pageSize=1`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  if (!listRes.ok) {
    throw new Error(`Could not inspect shared space (${listRes.status})`);
  }
  const listData = (await listRes.json()) as { files?: Array<{ id?: string }> };
  const fileId = listData.files?.[0]?.id || null;
  if (!fileId) {
    return { fileId: null, state: createEmptySpaceState(fallbackLabel) };
  }
  const mediaRes = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  if (!mediaRes.ok) {
    return { fileId, state: createEmptySpaceState(fallbackLabel) };
  }
  try {
    const parsed = (await mediaRes.json()) as SpaceStateDoc;
    if (parsed && parsed.schemaVersion === 1) {
      return {
        fileId,
        state: {
          ...parsed,
          items: parsed.items || {},
          history: parsed.history || {},
          files: parsed.files || {},
        },
      };
    }
  } catch {
    // fall through to clean empty state
  }
  return { fileId, state: createEmptySpaceState(fallbackLabel) };
}

export async function writeSpaceState(
  accessToken: string,
  folderId: string,
  existingFileId: string | null,
  state: SpaceStateDoc
): Promise<string> {
  const payload = JSON.stringify({ ...state, updatedAt: Date.now() });
  if (existingFileId) {
    const patchRes = await fetch(
      `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(existingFileId)}?uploadType=media&fields=id`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: payload,
      }
    );
    if (patchRes.ok) return existingFileId;
    if (patchRes.status !== 404) {
      throw new Error(`Could not update shared space (${patchRes.status})`);
    }
  }

  const boundary = 'ds_space_' + crypto.randomBytes(6).toString('hex');
  const metadata = JSON.stringify({
    name: SPACE_STATE_FILENAME,
    parents: [folderId],
    mimeType: 'application/json',
    appProperties: { ds_source: 'shared_space_state' },
  });
  const body =
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n` +
    `--${boundary}\r\nContent-Type: application/json\r\n\r\n${payload}\r\n` +
    `--${boundary}--`;
  const createRes = await fetch(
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
  if (!createRes.ok) {
    throw new Error(`Could not save shared space (${createRes.status})`);
  }
  const created = (await createRes.json()) as { id?: string };
  if (!created.id) throw new Error('Drive did not return shared space ID');
  return created.id;
}

export function classifySpaceText(raw: string): 'text' | 'url' | 'code' {
  const trimmed = raw.trim();
  if (/^https?:\/\/\S+$/i.test(trimmed)) return 'url';
  if (
    /^(import |export |const |let |var |function |class |def |async )/m.test(trimmed) ||
    trimmed.includes('```')
  ) {
    return 'code';
  }
  return 'text';
}
