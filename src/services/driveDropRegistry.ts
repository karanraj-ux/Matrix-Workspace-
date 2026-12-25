import type { DriveFolderOption, DropLinkRecord, DropLinkRegistry } from '../types/app';

const REGISTRY_FILE_NAME = 'driveshield_drop_links.json';

function emptyRegistry(): DropLinkRegistry {
  return {
    schemaVersion: 1,
    links: [],
    epochs: {},
    updatedAt: Date.now(),
  };
}

async function authFetch(accessToken: string, url: string, init: RequestInit = {}): Promise<Response> {
  return fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(init.headers || {}),
    },
  });
}

async function findRegistryFileId(accessToken: string): Promise<string | null> {
  const q = encodeURIComponent(`name = '${REGISTRY_FILE_NAME}' and trashed = false`);
  const res = await authFetch(
    accessToken,
    `https://www.googleapis.com/drive/v3/files?spaces=appDataFolder&q=${q}&fields=files(id,name)&pageSize=1`
  );
  if (!res.ok) throw new Error(`Failed to query link registry (${res.status})`);
  const data = await res.json();
  return data.files?.[0]?.id || null;
}

export async function loadDropLinkRegistry(accessToken: string): Promise<{ fileId: string | null; registry: DropLinkRegistry }> {
  const fileId = await findRegistryFileId(accessToken);
  if (!fileId) return { fileId: null, registry: emptyRegistry() };
  const res = await authFetch(
    accessToken,
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`
  );
  if (!res.ok) return { fileId, registry: emptyRegistry() };
  try {
    const parsed = (await res.json()) as DropLinkRegistry;
    if (parsed?.schemaVersion === 1 && Array.isArray(parsed.links)) {
      return { fileId, registry: parsed };
    }
  } catch {
    // fallback to empty registry
  }
  return { fileId, registry: emptyRegistry() };
}

export async function saveDropLinkRegistry(
  accessToken: string,
  registry: DropLinkRegistry,
  existingFileId?: string | null
): Promise<string> {
  const payload = JSON.stringify({ ...registry, updatedAt: Date.now() });
  const fileId = existingFileId ?? (await findRegistryFileId(accessToken));

  if (!fileId) {
    const boundary = 'ds_reg_' + Math.random().toString(36).slice(2);
    const metadata = JSON.stringify({
      name: REGISTRY_FILE_NAME,
      parents: ['appDataFolder'],
      mimeType: 'application/json',
    });
    const body =
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n` +
      `--${boundary}\r\nContent-Type: application/json\r\n\r\n${payload}\r\n` +
      `--${boundary}--`;
    const res = await authFetch(
      accessToken,
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id',
      {
        method: 'POST',
        headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
        body,
      }
    );
    if (!res.ok) throw new Error(`Failed to create link registry (${res.status})`);
    const data = await res.json();
    return data.id;
  }

  const res = await authFetch(
    accessToken,
    `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(fileId)}?uploadType=media`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
    }
  );
  if (!res.ok) throw new Error(`Failed to save link registry (${res.status})`);
  return fileId;
}

export async function listDriveFolders(accessToken: string): Promise<DriveFolderOption[]> {
  const q = encodeURIComponent(`mimeType = 'application/vnd.google-apps.folder' and trashed = false`);
  const res = await authFetch(
    accessToken,
    `https://www.googleapis.com/drive/v3/files?q=${q}&pageSize=50&orderBy=modifiedTime%20desc&fields=files(id,name)`
  );
  if (!res.ok) throw new Error(`Failed to list folders (${res.status})`);
  const data = await res.json();
  return (data.files || []) as DriveFolderOption[];
}

export async function ensureDropFolder(accessToken: string, folderName: string): Promise<DriveFolderOption> {
  const cleanName = folderName.trim().replace(/[<>:"/\\|?*\x00-\x1f]/g, '').slice(0, 80) || 'DriveShield Drop Box';
  const escaped = cleanName.replace(/'/g, "\\'");
  const q = encodeURIComponent(
    `name = '${escaped}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`
  );
  const searchRes = await authFetch(
    accessToken,
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)&pageSize=1`
  );
  if (searchRes.ok) {
    const data = await searchRes.json();
    if (data.files?.[0]?.id) {
      return { id: data.files[0].id, name: data.files[0].name };
    }
  }

  const createRes = await authFetch(accessToken, 'https://www.googleapis.com/drive/v3/files?fields=id,name', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: cleanName,
      mimeType: 'application/vnd.google-apps.folder',
    }),
  });
  if (!createRes.ok) throw new Error(`Failed to create folder (${createRes.status})`);
  const created = await createRes.json();
  return { id: created.id, name: created.name };
}

export async function listFolderContentsCount(accessToken: string, folderId: string): Promise<number> {
  if (!/^[a-zA-Z0-9_-]{6,200}$/.test(folderId)) return 0;
  const q = encodeURIComponent(`'${folderId}' in parents and trashed = false`);
  const res = await authFetch(
    accessToken,
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)&pageSize=100`
  );
  if (!res.ok) return 0;
  const data = await res.json();
  return (data.files || []).length;
}

export async function addLinkToRegistry(
  accessToken: string,
  record: DropLinkRecord
): Promise<DropLinkRegistry> {
  const { fileId, registry } = await loadDropLinkRegistry(accessToken);
  const next: DropLinkRegistry = {
    ...registry,
    links: [record, ...registry.links.filter(l => l.id !== record.id)],
    epochs: { ...registry.epochs, [record.id]: record.revocationEpoch },
    updatedAt: Date.now(),
  };
  await saveDropLinkRegistry(accessToken, next, fileId);
  return next;
}

export async function revokeLinkInRegistry(
  accessToken: string,
  linkId: string
): Promise<DropLinkRegistry> {
  const { fileId, registry } = await loadDropLinkRegistry(accessToken);
  const nextEpoch = (registry.epochs[linkId] || 1) + 1;
  const next: DropLinkRegistry = {
    ...registry,
    links: registry.links.map(l => (l.id === linkId ? { ...l, revoked: true, revocationEpoch: nextEpoch } : l)),
    epochs: { ...registry.epochs, [linkId]: nextEpoch },
    updatedAt: Date.now(),
  };
  await saveDropLinkRegistry(accessToken, next, fileId);
  return next;
}

export async function deleteLinkFromRegistry(
  accessToken: string,
  linkId: string
): Promise<DropLinkRegistry> {
  const { fileId, registry } = await loadDropLinkRegistry(accessToken);
  const nextEpoch = (registry.epochs[linkId] || 1) + 1;
  const next: DropLinkRegistry = {
    ...registry,
    links: registry.links.filter(l => l.id !== linkId),
    epochs: { ...registry.epochs, [linkId]: nextEpoch },
    updatedAt: Date.now(),
  };
  await saveDropLinkRegistry(accessToken, next, fileId);
  return next;
}
