import crypto from 'node:crypto';

// ---------------------------------------------------------------------------
// Stateless Envelope Encryption (AES-256-GCM)
// Uses DROP_MASTER_KEY from server env; ephemeral fallback only for local preview
// ---------------------------------------------------------------------------

const globalForKey = globalThis as typeof globalThis & { __dsEphemeralKey?: Buffer };

function getMasterKey(): { key: Buffer; isPersistent: boolean } {
  const envKey = process.env.DROP_MASTER_KEY;
  if (envKey && envKey.trim().length >= 16) {
    const derived = crypto.createHash('sha256').update(envKey.trim()).digest();
    return { key: derived, isPersistent: true };
  }
  if (!globalForKey.__dsEphemeralKey) {
    globalForKey.__dsEphemeralKey = crypto.randomBytes(32);
  }
  return { key: globalForKey.__dsEphemeralKey, isPersistent: false };
}

export interface SealedCapabilityPayload {
  v: 1;
  id: string;
  label: string;
  folderId: string;
  folderName: string;
  maxBytes: number;
  allowText: boolean;
  epoch: number;
  createdAt: number;
  /** Either an offline refresh_token OR a temporary owner access_token */
  credType: 'refresh' | 'access';
  cred: string;
  /** Optional owner hint for logging/verification only */
  ownerEmail?: string;
  /** Optional exact expiry timestamp in ms (e.g., tonight 12:00 AM) */
  expiresAt?: number | null;
  /** Optional scrypt salt:hash passcode protecting the drop link */
  passcodeHash?: string;
  /** Optional max number of uploaded files/notes allowed on this link */
  maxFiles?: number | null;
  /** Optional max cumulative bytes allowed across uploads on this link */
  maxTotalBytes?: number | null;
  /** Block duplicate files by fingerprint (defaults to true) */
  blockDuplicates?: boolean;
  /** Ask senders for their name and prepend it to uploaded filenames */
  requireSenderName?: boolean;
  /** Automatically organize uploads into SenderName - YYYY-MM-DD subfolders */
  autoSubfolder?: boolean;
  /** Show an optional message/note field alongside file uploads */
  askSenderNote?: boolean;
  /** Auto-trash schedule in hours for uploaded files (tagged in Drive appProperties) */
  autoTrashHours?: number | null;
  /** Optional lowercase file extension allowlist (e.g. ["pdf","png"]) */
  allowedExtensions?: string[];
  /** Optional plain-text thank-you message shown after upload/note completes */
  thankYouMessage?: string;
  /** Optional plain-text instructions line shown above the drop zone */
  instructions?: string;
}

export function isPersistentKeyConfigured(): boolean {
  return getMasterKey().isPersistent;
}

export function isOfflineOAuthConfigured(): boolean {
  const cid = process.env.GOOGLE_CLIENT_ID?.trim() || '';
  const secret = process.env.GOOGLE_CLIENT_SECRET?.trim() || '';
  return Boolean(cid && secret);
}

export function getServerConfigStatus(): {
  offlineEnabled: boolean;
  hasMasterKey: boolean;
  hasClientId: boolean;
  hasClientSecret: boolean;
} {
  const hasClientId = Boolean(process.env.GOOGLE_CLIENT_ID?.trim());
  const hasClientSecret = Boolean(process.env.GOOGLE_CLIENT_SECRET?.trim());
  return {
    offlineEnabled: hasClientId && hasClientSecret,
    hasMasterKey: isPersistentKeyConfigured(),
    hasClientId,
    hasClientSecret,
  };
}

export function sealCapability(payload: SealedCapabilityPayload): string {
  const { key } = getMasterKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from('driveshield-drop-v1'));
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv, tag, encrypted].map(buf => buf.toString('base64url')).join('.');
}

export function unsealCapability(token: string): SealedCapabilityPayload | null {
  try {
    if (!token || typeof token !== 'string' || token.length > 4096) return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [ivB64, tagB64, dataB64] = parts;
    const iv = Buffer.from(ivB64, 'base64url');
    const tag = Buffer.from(tagB64, 'base64url');
    const data = Buffer.from(dataB64, 'base64url');
    if (iv.length !== 12 || tag.length !== 16 || data.length === 0) return null;

    const { key } = getMasterKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from('driveshield-drop-v1'));
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(data), decipher.final()]);
    const parsed = JSON.parse(decrypted.toString('utf8')) as SealedCapabilityPayload;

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

// ---------------------------------------------------------------------------
// Input validation & filename sanitization
// ---------------------------------------------------------------------------

export function isValidDriveId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{6,200}$/.test(value);
}

export function sanitizeFilename(raw: unknown, fallback = 'upload.bin'): string {
  if (typeof raw !== 'string') return fallback;
  const base = raw.split(/[/\\]/).pop() || fallback;
  const clean = base.replace(/[\x00-\x1f\x7f<>:"|?*]/g, '_').trim().slice(0, 180);
  if (!clean || clean === '.' || clean === '..') return fallback;
  return clean;
}

export function sanitizeSenderPrefix(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, '')
    .replace(/\s+/g, '_')
    .replace(/[^a-zA-Z0-9._-]/g, '')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
}

export function normalizeAllowedExtensions(raw: unknown): string[] {
  const parts = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
    ? raw.split(/[\s,;]+/)
    : [];
  const seen = new Set<string>();
  for (const item of parts) {
    if (typeof item !== 'string') continue;
    const cleaned = item.trim().toLowerCase().replace(/^\.+/, '');
    if (/^[a-z0-9]{1,10}$/.test(cleaned)) {
      seen.add(cleaned);
    }
    if (seen.size >= 20) break;
  }
  return Array.from(seen);
}

export function isAllowedFilenameExtension(
  fileName: unknown,
  allowedExtensions: string[] | undefined
): boolean {
  if (!allowedExtensions || allowedExtensions.length === 0) return true;
  if (typeof fileName !== 'string') return false;
  const base = fileName.split(/[/\\]/).pop() || '';
  const dotIdx = base.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === base.length - 1) return false;
  const ext = base.slice(dotIdx + 1).toLowerCase();
  return allowedExtensions.includes(ext);
}

export function sanitizeThankYouMessage(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim()
    .slice(0, 240);
}

export function sanitizeInstructions(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim()
    .slice(0, 240);
}

export function isCapabilityExpired(cap: SealedCapabilityPayload): boolean {
  return typeof cap.expiresAt === 'number' && cap.expiresAt > 0 && Date.now() >= cap.expiresAt;
}

export function hashPasscode(passcode: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(passcode, salt, 32).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPasscode(passcode: unknown, storedHash: string | undefined): boolean {
  if (!storedHash) return true;
  if (typeof passcode !== 'string' || !passcode) return false;
  try {
    const parts = storedHash.split(':');
    if (parts.length !== 2) return false;
    const [salt, expectedHex] = parts;
    const derived = crypto.scryptSync(passcode, salt, 32);
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export function isAllowedCallerOrigin(origin: string | undefined, hostHeader: string | undefined): string | null {
  if (!origin) return null;
  try {
    const parsed = new URL(origin);
    // Allow Tauri desktop WebView origins (macOS: tauri://localhost, Windows: http(s)://tauri.localhost)
    if (
      parsed.protocol === 'tauri:' && parsed.hostname === 'localhost'
    ) {
      return origin;
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (parsed.hostname === 'tauri.localhost') {
      return parsed.origin;
    }
    if (hostHeader && parsed.host.toLowerCase() === hostHeader.toLowerCase()) {
      return parsed.origin;
    }
    if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') {
      return parsed.origin;
    }
    return null;
  } catch {
    return null;
  }
}

// Reject obviously spoofed executable headers (PE/MZ, ELF, Mach-O)
export function hasBlockedExecutableSignature(headerHex: string | undefined): boolean {
  if (!headerHex || typeof headerHex !== 'string') return false;
  const hex = headerHex.trim().toLowerCase().replace(/[^0-9a-f]/g, '');
  if (hex.startsWith('4d5a')) return true; // Windows PE / EXE / DLL
  if (hex.startsWith('7f454c46')) return true; // Linux ELF
  if (hex.startsWith('feedface') || hex.startsWith('feedfacf') || hex.startsWith('cafebabe')) {
    return true; // Mach-O / fat binary
  }
  return false;
}

// ---------------------------------------------------------------------------
// Adaptive Proof-of-Work (SHA-256 Hashcash, lightweight for humans)
// ---------------------------------------------------------------------------

const POW_DIFFICULTY_BITS = 12; // ~4096 hashes (~10-40ms in browser worker)

export function createPowChallenge(linkId: string): { nonce: string; difficulty: number; ts: number; sig: string } {
  const { key } = getMasterKey();
  const nonce = crypto.randomBytes(12).toString('base64url');
  const ts = Date.now();
  const sig = crypto
    .createHmac('sha256', key)
    .update(`${linkId}:${nonce}:${ts}:${POW_DIFFICULTY_BITS}`)
    .digest('base64url');
  return { nonce, difficulty: POW_DIFFICULTY_BITS, ts, sig };
}

function hasLeadingZeroBits(buf: Buffer, bits: number): boolean {
  const fullBytes = Math.floor(bits / 8);
  const remBits = bits % 8;
  for (let i = 0; i < fullBytes; i++) {
    if (buf[i] !== 0) return false;
  }
  if (remBits > 0) {
    const mask = 0xff << (8 - remBits);
    if ((buf[fullBytes] & mask) !== 0) return false;
  }
  return true;
}

export function verifyPowSolution(
  linkId: string,
  challenge: { nonce?: string; ts?: number; difficulty?: number; sig?: string; solution?: string }
): boolean {
  try {
    if (
      !challenge?.nonce ||
      !challenge?.sig ||
      typeof challenge.ts !== 'number' ||
      typeof challenge.solution !== 'string'
    ) {
      return false;
    }
    const ageMs = Date.now() - challenge.ts;
    if (ageMs < -5000 || ageMs > 10 * 60 * 1000) return false;

    const { key } = getMasterKey();
    const expectedSig = crypto
      .createHmac('sha256', key)
      .update(`${linkId}:${challenge.nonce}:${challenge.ts}:${POW_DIFFICULTY_BITS}`)
      .digest('base64url');

    const a = Buffer.from(challenge.sig);
    const b = Buffer.from(expectedSig);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;

    const digest = crypto
      .createHash('sha256')
      .update(`${challenge.nonce}:${challenge.ts}:${challenge.solution}`)
      .digest();
    return hasLeadingZeroBits(digest, POW_DIFFICULTY_BITS);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Sliding-window in-memory token bucket rate limiter
// ---------------------------------------------------------------------------

interface BucketEntry {
  count: number;
  windowStart: number;
}

const rateBuckets = new Map<string, BucketEntry>();

export function checkRateLimit(bucketKey: string, maxRequests = 25, windowMs = 60_000): boolean {
  const now = Date.now();
  const hashKey = crypto.createHash('sha256').update(bucketKey).digest('hex').slice(0, 24);
  const current = rateBuckets.get(hashKey);
  if (!current || now - current.windowStart > windowMs) {
    rateBuckets.set(hashKey, { count: 1, windowStart: now });
    if (rateBuckets.size > 5000) {
      for (const [k, v] of rateBuckets.entries()) {
        if (now - v.windowStart > windowMs * 2) rateBuckets.delete(k);
      }
    }
    return true;
  }
  if (current.count >= maxRequests) return false;
  current.count += 1;
  return true;
}

// ---------------------------------------------------------------------------
// Google OAuth & Drive API helpers (Zero file bytes pass through our server)
// ---------------------------------------------------------------------------

export async function resolveOwnerAccessToken(cap: SealedCapabilityPayload): Promise<string> {
  if (cap.credType === 'access') {
    return cap.cred;
  }
  const clientId = process.env.GOOGLE_CLIENT_ID?.trim() || '';
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim() || '';
  if (!clientId || !clientSecret) {
    throw new Error('Server offline OAuth credentials are not configured');
  }
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: cap.cred,
      grant_type: 'refresh_token',
    }).toString(),
  });
  if (!res.ok) {
    let reason = '';
    try {
      const errJson = (await res.json()) as { error?: string };
      reason = errJson?.error || '';
    } catch {
      // ignore non-JSON error
    }
    throw new Error(
      reason
        ? `Owner Google authorization expired or revoked (${reason})`
        : 'Owner Google authorization has expired or been revoked'
    );
  }
  const data = (await res.json()) as { access_token?: string };
  if (!data.access_token) {
    throw new Error('Failed to refresh owner access token');
  }
  return data.access_token;
}

export async function checkLinkNotRevoked(accessToken: string, linkId: string, tokenEpoch: number): Promise<boolean> {
  try {
    const q = encodeURIComponent(`name = 'driveshield_drop_links.json' and trashed = false`);
    const findRes = await fetch(
      `https://www.googleapis.com/drive/v3/files?spaces=appDataFolder&q=${q}&fields=files(id)&pageSize=1`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    if (!findRes.ok) return true; // fail open only if transient appData read error, while auth check still guards
    const findData = (await findRes.json()) as { files?: Array<{ id: string }> };
    const fileId = findData.files?.[0]?.id;
    if (!fileId) return true;
    const contentRes = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    if (!contentRes.ok) return true;
    const reg = (await contentRes.json()) as { epochs?: Record<string, number> };
    const currentEpoch = reg?.epochs?.[linkId];
    if (typeof currentEpoch === 'number' && currentEpoch > tokenEpoch) {
      return false;
    }
    return true;
  } catch {
    return true;
  }
}

export async function ensureSenderSubfolder(
  accessToken: string,
  parentFolderId: string,
  senderPrefix: string
): Promise<{ id: string; name: string }> {
  const dateStamp = new Date().toISOString().slice(0, 10);
  const safeSender = sanitizeSenderPrefix(senderPrefix).replace(/_/g, ' ').trim();
  const folderName = (safeSender ? `${safeSender} - ${dateStamp}` : `Drop - ${dateStamp}`).slice(0, 72);
  const escaped = folderName.replace(/['\\]/g, '');

  try {
    const q = encodeURIComponent(
      `'${parentFolderId}' in parents and name = '${escaped}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`
    );
    const searchRes = await fetch(
      `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)&pageSize=1`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    if (searchRes.ok) {
      const data = (await searchRes.json()) as { files?: Array<{ id: string; name: string }> };
      if (data.files?.[0]?.id) {
        return { id: data.files[0].id, name: data.files[0].name };
      }
    }
  } catch {
    // fall through to create
  }

  const createRes = await fetch('https://www.googleapis.com/drive/v3/files?fields=id,name', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      name: folderName,
      mimeType: 'application/vnd.google-apps.folder',
      parents: [parentFolderId],
      appProperties: { ds_source: 'blind_drop_folder' },
    }),
  });
  if (!createRes.ok) {
    return { id: parentFolderId, name: '' };
  }
  const created = (await createRes.json()) as { id?: string; name?: string };
  if (!created.id) return { id: parentFolderId, name: '' };
  return { id: created.id, name: created.name || folderName };
}

export async function findBlindDuplicateByDigest(
  accessToken: string,
  folderId: string,
  fastFingerprint: string,
  linkId?: string
): Promise<{ exists: boolean; fileId?: string }> {
  if (!/^[a-f0-9]{16,128}$/i.test(fastFingerprint)) return { exists: false };
  try {
    const scopeFilter =
      linkId && isValidDriveId(linkId)
        ? `appProperties has { key='ds_link_id' and value='${linkId}' }`
        : `'${folderId}' in parents`;
    const q = encodeURIComponent(
      `${scopeFilter} and trashed = false and appProperties has { key='ds_fp' and value='${fastFingerprint.slice(0, 64)}' }`
    );
    const res = await fetch(
      `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)&pageSize=1`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    if (!res.ok) return { exists: false };
    const data = (await res.json()) as { files?: Array<{ id: string }> };
    if (data.files?.[0]?.id) {
      return { exists: true, fileId: data.files[0].id };
    }
    return { exists: false };
  } catch {
    return { exists: false };
  }
}

export async function countLinkUploads(
  accessToken: string,
  _folderId: string,
  linkId: string
): Promise<{ count: number; totalBytes: number }> {
  if (!isValidDriveId(linkId)) {
    return { count: 0, totalBytes: 0 };
  }
  try {
    let pageToken = '';
    let count = 0;
    let totalBytes = 0;
    // Query across all subfolders created by this drop link (capped to 10 pages)
    for (let page = 0; page < 10; page++) {
      const q = encodeURIComponent(
        `trashed = false and mimeType != 'application/vnd.google-apps.folder' and appProperties has { key='ds_link_id' and value='${linkId}' }`
      );
      const tokenParam = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '';
      const res = await fetch(
        `https://www.googleapis.com/drive/v3/files?q=${q}&fields=nextPageToken,files(id,size)&pageSize=100${tokenParam}`,
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );
      if (!res.ok) break;
      const data = (await res.json()) as {
        nextPageToken?: string;
        files?: Array<{ id: string; size?: string }>;
      };
      for (const f of data.files || []) {
        count += 1;
        const sz = Number(f.size || 0);
        if (Number.isFinite(sz) && sz > 0) totalBytes += sz;
      }
      if (!data.nextPageToken) break;
      pageToken = data.nextPageToken;
    }
    return { count, totalBytes };
  } catch {
    return { count: 0, totalBytes: 0 };
  }
}

export async function createDriveResumableSession(params: {
  accessToken: string;
  folderId: string;
  fileName: string;
  mimeType: string;
  fileSize: number;
  origin: string;
  linkId?: string;
  fastFingerprint?: string;
  expiresAt?: number | null;
  senderName?: string;
  senderNote?: string;
}): Promise<string> {
  const {
    accessToken,
    folderId,
    fileName,
    mimeType,
    fileSize,
    origin,
    linkId,
    fastFingerprint,
    expiresAt,
    senderName,
    senderNote,
  } = params;
  const appProperties: Record<string, string> = { ds_source: 'blind_drop' };
  if (linkId && isValidDriveId(linkId)) {
    appProperties.ds_link_id = linkId;
  }
  if (fastFingerprint && /^[a-f0-9]{16,128}$/i.test(fastFingerprint)) {
    appProperties.ds_fp = fastFingerprint.slice(0, 64);
  }
  if (typeof expiresAt === 'number' && expiresAt > 0) {
    appProperties.ds_expires_at = String(Math.floor(expiresAt));
  }
  if (senderName) {
    const cleanSender = sanitizeSenderPrefix(senderName).replace(/_/g, ' ').trim().slice(0, 40);
    if (cleanSender) appProperties.ds_sender = cleanSender;
  }
  if (senderNote) {
    const cleanNote = senderNote.replace(/[\x00-\x1f\x7f]/g, ' ').trim();
    if (cleanNote) {
      let clipped = '';
      for (const ch of cleanNote) {
        if (Buffer.byteLength(clipped + ch, 'utf8') > 100) break;
        clipped += ch;
      }
      if (clipped) appProperties.ds_note = clipped;
    }
  }

  const res = await fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,size',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': mimeType || 'application/octet-stream',
        'X-Upload-Content-Length': String(fileSize),
        Origin: origin,
      },
      body: JSON.stringify({
        name: fileName,
        parents: [folderId],
        appProperties,
      }),
    }
  );

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Drive upload init failed (${res.status}): ${errText.slice(0, 120)}`);
  }

  const location = res.headers.get('location') || res.headers.get('Location');
  if (!location) {
    throw new Error('Google Drive did not return a resumable session URI');
  }
  return location;
}

export async function uploadTextNoteToDrive(params: {
  accessToken: string;
  folderId: string;
  title: string;
  content: string;
  linkId?: string;
  expiresAt?: number | null;
  senderName?: string;
}): Promise<{ id: string; name: string }> {
  const safeName = sanitizeFilename(`${params.title || 'drop_note'}.txt`, 'drop_note.txt');
  const boundary = 'ds_note_' + crypto.randomBytes(6).toString('hex');
  const appProperties: Record<string, string> = { ds_source: 'blind_drop_note' };
  if (params.linkId && isValidDriveId(params.linkId)) {
    appProperties.ds_link_id = params.linkId;
  }
  if (typeof params.expiresAt === 'number' && params.expiresAt > 0) {
    appProperties.ds_expires_at = String(Math.floor(params.expiresAt));
  }
  if (params.senderName) {
    const cleanSender = sanitizeSenderPrefix(params.senderName).replace(/_/g, ' ').trim().slice(0, 40);
    if (cleanSender) appProperties.ds_sender = cleanSender;
  }
  const metadata = JSON.stringify({
    name: safeName,
    parents: [params.folderId],
    mimeType: 'text/plain',
    appProperties,
  });
  const body =
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n` +
    `--${boundary}\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n${params.content}\r\n` +
    `--${boundary}--`;

  const res = await fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${params.accessToken}`,
        'Content-Type': `multipart/related; boundary=${boundary}`,
      },
      body,
    }
  );

  if (!res.ok) {
    throw new Error(`Failed to save text note (${res.status})`);
  }
  return (await res.json()) as { id: string; name: string };
}
