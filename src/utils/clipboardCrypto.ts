// Client-side optional AES-256-GCM encryption for Live Clipboard text.
// Passphrase and derived key stay strictly in memory — never sent to server or Drive.

const ENC_PREFIX = 'dse1:';
const PBKDF2_ITERATIONS = 150_000;

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function isEncryptedPayload(value: string | undefined | null): boolean {
  return typeof value === 'string' && value.startsWith(ENC_PREFIX);
}

async function deriveAesKey(passphrase: string, salt: Uint8Array): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: salt as unknown as BufferSource,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function encryptClipboardText(plaintext: string, passphrase: string): Promise<string> {
  if (!plaintext) return '';
  if (!passphrase) return plaintext;
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveAesKey(passphrase, salt);
  const encoded = new TextEncoder().encode(plaintext);
  const cipherBuf = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv as unknown as BufferSource },
    key,
    encoded
  );
  return `${ENC_PREFIX}${bytesToBase64(salt)}:${bytesToBase64(iv)}:${bytesToBase64(new Uint8Array(cipherBuf))}`;
}

export async function decryptClipboardText(envelope: string, passphrase: string): Promise<string> {
  if (!isEncryptedPayload(envelope)) return envelope;
  if (!passphrase) {
    throw new Error('Passphrase required');
  }
  const body = envelope.slice(ENC_PREFIX.length);
  const parts = body.split(':');
  if (parts.length !== 3) {
    throw new Error('Invalid encrypted format');
  }
  const salt = base64ToBytes(parts[0]);
  const iv = base64ToBytes(parts[1]);
  const cipherBytes = base64ToBytes(parts[2]);
  if (salt.length !== 16 || iv.length !== 12 || cipherBytes.length === 0) {
    throw new Error('Corrupted encrypted payload');
  }
  const key = await deriveAesKey(passphrase, salt);
  const plainBuf = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: iv as unknown as BufferSource },
    key,
    cipherBytes as unknown as BufferSource
  );
  return new TextDecoder().decode(plainBuf);
}

export async function verifyPassphraseAgainstSamples(
  samples: string[],
  passphrase: string
): Promise<boolean> {
  const encryptedSamples = samples.filter(isEncryptedPayload);
  if (encryptedSamples.length === 0) return passphrase.trim().length >= 4;
  try {
    await decryptClipboardText(encryptedSamples[0], passphrase);
    return true;
  } catch {
    return false;
  }
}
