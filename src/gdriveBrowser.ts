/**
 * Direct Browser -> Google Drive (`drive.file`) Provider.
 *
 * Security properties:
 * - Zero backend required: runs 100% client-side on static hosts (GitHub Pages, localhost, Vercel).
 * - Least-privilege `https://www.googleapis.com/auth/drive.file` scope: ExcaliVault can ONLY access
 *   folders and files that it creates itself — never the user's private Google Drive documents.
 * - OAuth Web Client ID is validated strictly before loading Google Identity Services (`gsi/client`).
 * - `gsi/client` is loaded lazily on demand so default local-only users make zero Google requests.
 * - Short-lived OAuth2 `access_token` is held strictly in JS module memory (never persisted in
 *   `localStorage`, cookies, or URL hashes).
 */

import type { SessionBundle, SessionMeta, VaultItem } from './storage';
import { classifyVaultFile } from './storage';

const GIS_SRC = 'https://accounts.google.com/gsi/client';
const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const INDEX_FILENAME = '_excalivault_index.json';
const SCENE_FILENAME = '_notebook_scene.json';

const CLIENT_ID_KEY = 'ev.gdrive.clientId';
const EMAIL_KEY = 'ev.gdrive.email';
const ROOT_ID_KEY = 'ev.gdrive.rootFolderId';

export const CLIENT_ID_RE = /^[0-9]{6,}-[a-z0-9_-]{8,}\.apps\.googleusercontent\.com$/i;
const DRIVE_ID_RE = /^[a-zA-Z0-9_-]{3,200}$/;

interface DriveIndexEntry {
  id: string;
  title: string;
  version: number;
  folderId: string;
  sceneFileId?: string;
  pdfFileId?: string;
  excalidrawFileId?: string;
  vaultSavedAt: string | null;
  createdAt: string;
  updatedAt: string;
  mediaCount: number;
}

interface DriveIndexDoc {
  app: 'ExcaliVault';
  version: 1;
  sessions: DriveIndexEntry[];
}

let gisPromise: Promise<void> | null = null;
let memToken = '';
let memTokenExp = 0;
let cachedIndexFileId = '';

declare global {
  interface Window {
    google?: {
      accounts?: {
        oauth2?: {
          initTokenClient: (cfg: {
            client_id: string;
            scope: string;
            callback: (resp: { access_token?: string; expires_in?: number; error?: string; error_description?: string }) => void;
            error_callback?: (err: { type?: string; message?: string }) => void;
          }) => { requestAccessToken: (opts?: { prompt?: string; hint?: string }) => void };
          revoke: (token: string, done?: () => void) => void;
        };
      };
    };
  }
}

export function getSavedDriveClientId(): string {
  return (localStorage.getItem(CLIENT_ID_KEY) || '').trim();
}

export function setSavedDriveClientId(clientId: string): void {
  const clean = clientId.trim();
  if (!clean) {
    localStorage.removeItem(CLIENT_ID_KEY);
    return;
  }
  if (!CLIENT_ID_RE.test(clean)) {
    throw new Error('Enter a valid Google OAuth Web Client ID ending in .apps.googleusercontent.com');
  }
  localStorage.setItem(CLIENT_ID_KEY, clean);
}

export function getDirectDriveStatus(): {
  clientId: string;
  connected: boolean;
  tokenActive: boolean;
  email: string | null;
  rootFolderId: string | null;
} {
  const clientId = getSavedDriveClientId();
  const email = localStorage.getItem(EMAIL_KEY);
  const rootFolderId = localStorage.getItem(ROOT_ID_KEY);
  const tokenActive = Boolean(memToken && memTokenExp > Date.now() + 20_000);
  return {
    clientId,
    connected: Boolean(clientId && (tokenActive || email)),
    tokenActive,
    email,
    rootFolderId,
  };
}

function loadGisScript(): Promise<void> {
  if (window.google?.accounts?.oauth2) return Promise.resolve();
  if (gisPromise) return gisPromise;
  gisPromise = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = GIS_SRC;
    s.async = true;
    s.defer = true;
    s.onload = () => resolve();
    s.onerror = () => {
      gisPromise = null;
      reject(new Error('Could not load Google Identity Services. Check your connection or content blocker.'));
    };
    document.head.appendChild(s);
  });
  return gisPromise;
}

export async function connectDirectGoogleDrive(clientIdInput?: string, forceConsent = false): Promise<{ email: string; rootFolderId: string }> {
  const clientId = (clientIdInput ?? getSavedDriveClientId()).trim();
  if (!CLIENT_ID_RE.test(clientId)) {
    throw new Error('Enter a valid Google OAuth Web Client ID ending in .apps.googleusercontent.com');
  }
  setSavedDriveClientId(clientId);
  await loadGisScript();

  const oauth2 = window.google?.accounts?.oauth2;
  if (!oauth2) throw new Error('Google OAuth client did not initialize.');

  const hint = localStorage.getItem(EMAIL_KEY) || undefined;

  const tokenResp = await new Promise<{ access_token: string; expires_in: number }>((resolve, reject) => {
    const client = oauth2.initTokenClient({
      client_id: clientId,
      scope: 'https://www.googleapis.com/auth/drive.file openid email',
      callback: (resp) => {
        if (resp.error || !resp.access_token) {
          reject(new Error(resp.error_description || resp.error || 'Google Drive sign-in was cancelled.'));
          return;
        }
        resolve({ access_token: resp.access_token, expires_in: Number(resp.expires_in || 3500) });
      },
      error_callback: (err) => {
        reject(new Error(err?.message || 'Google sign-in popup was closed or blocked by the browser.'));
      },
    });
    client.requestAccessToken({
      prompt: forceConsent || !hint ? 'consent select_account' : '',
      ...(hint ? { hint } : {}),
    });
  });

  memToken = tokenResp.access_token;
  memTokenExp = Date.now() + Math.max(60, tokenResp.expires_in - 45) * 1000;

  let email = hint || 'Connected Google Account';
  try {
    const uRes = await fetch(USERINFO_URL, { headers: { Authorization: `Bearer ${memToken}` } });
    if (uRes.ok) {
      const u = await uRes.json();
      if (u?.email) email = String(u.email);
    }
  } catch {
    /* keep fallback */
  }
  localStorage.setItem(EMAIL_KEY, email);

  const rootFolderId = await ensureDriveRootFolder();
  return { email, rootFolderId };
}

export function disconnectDirectGoogleDrive(): void {
  const tok = memToken;
  memToken = '';
  memTokenExp = 0;
  cachedIndexFileId = '';
  localStorage.removeItem(EMAIL_KEY);
  localStorage.removeItem(ROOT_ID_KEY);
  if (tok && window.google?.accounts?.oauth2?.revoke) {
    try {
      window.google.accounts.oauth2.revoke(tok);
    } catch {
      /* ignore */
    }
  }
}

async function requireToken(): Promise<string> {
  if (memToken && memTokenExp > Date.now() + 20_000) return memToken;
  throw new Error('Google Drive session expired. Click "Reconnect Google Drive" in Cloud sync.');
}

function cleanName(s: string, fallback = 'Untitled'): string {
  return String(s || '').replace(/[\u0000-\u001F\u007F/\\]/g, ' ').trim().slice(0, 100) || fallback;
}

async function driveJson<T = any>(path: string, init: RequestInit = {}): Promise<T> {
  const token = await requireToken();
  const headers = new Headers(init.headers || {});
  headers.set('Authorization', `Bearer ${token}`);
  if (init.body && typeof init.body === 'string' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const res = await fetch(`${DRIVE_API}${path}`, { ...init, headers });
  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401) {
      memToken = '';
      memTokenExp = 0;
      throw new Error('Google Drive session expired. Click "Reconnect Google Drive".');
    }
    throw new Error(data?.error?.message || `Google Drive error (${res.status})`);
  }
  return data as T;
}

async function upsertMultipart(opts: {
  existingId?: string;
  parentId: string;
  name: string;
  mimeType: string;
  blob: Blob;
}): Promise<{ id: string; size?: string; modifiedTime?: string }> {
  const token = await requireToken();
  if (opts.existingId && DRIVE_ID_RE.test(opts.existingId)) {
    const check = await fetch(`${DRIVE_API}/files/${encodeURIComponent(opts.existingId)}?fields=id,trashed`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (check.ok) {
      const m = await check.json();
      if (!m.trashed) {
        const up = await fetch(
          `${DRIVE_UPLOAD}/files/${encodeURIComponent(opts.existingId)}?uploadType=media&fields=id,size,modifiedTime`,
          {
            method: 'PATCH',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': opts.mimeType },
            body: opts.blob,
          }
        );
        if (up.ok) return await up.json();
      }
    }
  }

  const boundary = 'ev_' + crypto.randomUUID().replace(/-/g, '');
  const metaPart = JSON.stringify({
    name: cleanName(opts.name),
    mimeType: opts.mimeType,
    parents: [opts.parentId],
  });
  const body = new Blob(
    [
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metaPart}\r\n`,
      `--${boundary}\r\nContent-Type: ${opts.mimeType}\r\n\r\n`,
      opts.blob,
      `\r\n--${boundary}--`,
    ],
    { type: `multipart/related; boundary=${boundary}` }
  );

  const res = await fetch(`${DRIVE_UPLOAD}/files?uploadType=multipart&fields=id,size,modifiedTime`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': `multipart/related; boundary=${boundary}` },
    body,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || `Google Drive upload failed (${res.status})`);
  return data;
}

export async function ensureDriveRootFolder(): Promise<string> {
  const saved = localStorage.getItem(ROOT_ID_KEY);
  if (saved && DRIVE_ID_RE.test(saved)) {
    try {
      const meta = await driveJson<{ id: string; trashed?: boolean }>(`/files/${encodeURIComponent(saved)}?fields=id,trashed`);
      if (meta?.id && !meta.trashed) return meta.id;
    } catch {
      /* search or recreate */
    }
  }

  const q = encodeURIComponent(`name = 'ExcaliVault' and mimeType = '${FOLDER_MIME}' and trashed = false`);
  const found = await driveJson<{ files?: { id: string }[] }>(`/files?q=${q}&fields=files(id)&pageSize=5`);
  if (found.files?.[0]?.id) {
    localStorage.setItem(ROOT_ID_KEY, found.files[0].id);
    return found.files[0].id;
  }

  const created = await driveJson<{ id: string }>('/files?fields=id', {
    method: 'POST',
    body: JSON.stringify({ name: 'ExcaliVault', mimeType: FOLDER_MIME }),
  });
  localStorage.setItem(ROOT_ID_KEY, created.id);
  return created.id;
}

async function readIndex(): Promise<DriveIndexDoc> {
  const rootId = await ensureDriveRootFolder();
  if (!cachedIndexFileId) {
    const q = encodeURIComponent(`'${rootId}' in parents and name = '${INDEX_FILENAME}' and trashed = false`);
    const found = await driveJson<{ files?: { id: string }[] }>(`/files?q=${q}&fields=files(id)&pageSize=2`);
    if (found.files?.[0]?.id) cachedIndexFileId = found.files[0].id;
  }
  if (!cachedIndexFileId) {
    return { app: 'ExcaliVault', version: 1, sessions: [] };
  }
  const token = await requireToken();
  const res = await fetch(`${DRIVE_API}/files/${encodeURIComponent(cachedIndexFileId)}?alt=media`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    cachedIndexFileId = '';
    return { app: 'ExcaliVault', version: 1, sessions: [] };
  }
  const parsed = await res.json().catch(() => null);
  if (!parsed || !Array.isArray(parsed.sessions)) {
    return { app: 'ExcaliVault', version: 1, sessions: [] };
  }
  return parsed as DriveIndexDoc;
}

async function writeIndex(doc: DriveIndexDoc): Promise<void> {
  const rootId = await ensureDriveRootFolder();
  const blob = new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' });
  const saved = await upsertMultipart({
    existingId: cachedIndexFileId || undefined,
    parentId: rootId,
    name: INDEX_FILENAME,
    mimeType: 'application/json',
    blob,
  });
  cachedIndexFileId = saved.id;
}

// ---------------- Public Session API for Direct Google Drive ----------------
export async function gdriveListSessions(seedFactory: () => { elements: any[]; appState: Record<string, unknown> }): Promise<SessionMeta[]> {
  const idx = await readIndex();
  if (idx.sessions.length === 0) {
    const created = await gdriveCreateSession('System Architecture & Notes', seedFactory());
    return [created];
  }
  return [...idx.sessions]
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .map(({ sceneFileId: _s, pdfFileId: _p, excalidrawFileId: _e, ...meta }) => meta);
}

export async function gdriveCreateSession(
  title: string,
  initialScene: { elements: any[]; appState?: Record<string, unknown> } = { elements: [] }
): Promise<SessionMeta> {
  const rootId = await ensureDriveRootFolder();
  const clean = cleanName(title, 'Untitled notebook');
  const folder = await driveJson<{ id: string }>('/files?fields=id', {
    method: 'POST',
    body: JSON.stringify({ name: clean, mimeType: FOLDER_MIME, parents: [rootId] }),
  });

  const payload = JSON.stringify({ scene: initialScene, files: {} });
  const sceneFile = await upsertMultipart({
    parentId: folder.id,
    name: SCENE_FILENAME,
    mimeType: 'application/json',
    blob: new Blob([payload], { type: 'application/json' }),
  });

  const now = new Date().toISOString();
  const entry: DriveIndexEntry = {
    id: `ev-${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
    title: clean,
    version: 1,
    folderId: folder.id,
    sceneFileId: sceneFile.id,
    vaultSavedAt: null,
    createdAt: now,
    updatedAt: now,
    mediaCount: 0,
  };

  const idx = await readIndex();
  idx.sessions.unshift(entry);
  await writeIndex(idx);

  const { sceneFileId: _s, pdfFileId: _p, excalidrawFileId: _e, ...meta } = entry;
  return meta;
}

export async function gdriveGetSession(id: string): Promise<SessionBundle> {
  const idx = await readIndex();
  const entry = idx.sessions.find((s) => s.id === id);
  if (!entry) throw new Error('Notebook not found in Google Drive.');

  let scene: { elements: any[]; appState?: Record<string, unknown> } = { elements: [] };
  let files: Record<string, any> = {};

  if (entry.sceneFileId) {
    const token = await requireToken();
    const res = await fetch(`${DRIVE_API}/files/${encodeURIComponent(entry.sceneFileId)}?alt=media`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.ok) {
      const parsed = await res.json().catch(() => null);
      if (parsed?.scene) scene = parsed.scene;
      if (parsed?.files) files = parsed.files;
    }
  }

  const { sceneFileId: _s, pdfFileId: _p, excalidrawFileId: _e, ...meta } = entry;
  return { session: meta, scene, files };
}

export async function gdriveSaveSession(
  id: string,
  patch: { title?: string; scene?: { elements: any[]; appState?: Record<string, unknown> }; files?: Record<string, any> }
): Promise<{ version: number; title: string }> {
  const idx = await readIndex();
  const entry = idx.sessions.find((s) => s.id === id);
  if (!entry) throw new Error('Notebook not found in Google Drive.');

  if (typeof patch.title === 'string' && patch.title.trim() && patch.title.trim() !== entry.title) {
    entry.title = cleanName(patch.title, entry.title);
    await driveJson(`/files/${encodeURIComponent(entry.folderId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ name: entry.title }),
    }).catch(() => {});
  }

  if (patch.scene || patch.files) {
    const current = await gdriveGetSession(id).catch(() => ({ scene: { elements: [] }, files: {} }));
    const nextScene = patch.scene || current.scene;
    const nextFiles = patch.files ? { ...current.files, ...patch.files } : current.files;
    const saved = await upsertMultipart({
      existingId: entry.sceneFileId,
      parentId: entry.folderId,
      name: SCENE_FILENAME,
      mimeType: 'application/json',
      blob: new Blob([JSON.stringify({ scene: nextScene, files: nextFiles })], { type: 'application/json' }),
    });
    entry.sceneFileId = saved.id;
  }

  entry.version += 1;
  entry.updatedAt = new Date().toISOString();
  await writeIndex(idx);
  return { version: entry.version, title: entry.title };
}

export async function gdriveRemoveSession(id: string): Promise<void> {
  const idx = await readIndex();
  const target = idx.sessions.find((s) => s.id === id);
  idx.sessions = idx.sessions.filter((s) => s.id !== id);
  await writeIndex(idx);
  if (target?.folderId && DRIVE_ID_RE.test(target.folderId)) {
    await driveJson(`/files/${encodeURIComponent(target.folderId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ trashed: true }),
    }).catch(() => {});
  }
}

export async function gdriveArchiveBoard(
  sessionId: string,
  pdfBlob: Blob,
  excalidrawJson: string
): Promise<{ folderId: string; pdfItemId: string }> {
  const idx = await readIndex();
  const entry = idx.sessions.find((s) => s.id === sessionId);
  if (!entry) throw new Error('Notebook not found in Google Drive.');

  const pdfSaved = await upsertMultipart({
    existingId: entry.pdfFileId,
    parentId: entry.folderId,
    name: `${entry.title}.pdf`,
    mimeType: 'application/pdf',
    blob: pdfBlob,
  });
  const jsonSaved = await upsertMultipart({
    existingId: entry.excalidrawFileId,
    parentId: entry.folderId,
    name: `${entry.title}.excalidraw`,
    mimeType: 'application/json',
    blob: new Blob([excalidrawJson], { type: 'application/json' }),
  });

  entry.pdfFileId = pdfSaved.id;
  entry.excalidrawFileId = jsonSaved.id;
  entry.vaultSavedAt = new Date().toISOString();
  entry.updatedAt = entry.vaultSavedAt;
  await writeIndex(idx);
  return { folderId: entry.folderId, pdfItemId: pdfSaved.id };
}

// ---------------- Public Folder Vault API for Direct Google Drive ----------------
export async function gdriveListVaultFolder(parentId = 'root'): Promise<{
  trail: { id: string; name: string }[];
  items: VaultItem[];
  totalFiles: number;
}> {
  const rootId = await ensureDriveRootFolder();
  const actualParent = parentId === 'root' ? rootId : parentId;
  if (!DRIVE_ID_RE.test(actualParent)) throw new Error('Invalid Google Drive folder ID.');

  const trail: { id: string; name: string }[] = [{ id: 'root', name: 'ExcaliVault' }];
  if (actualParent !== rootId) {
    const chain: { id: string; name: string }[] = [];
    let curId: string | undefined = actualParent;
    let guard = 0;
    while (curId && curId !== rootId && guard++ < 10) {
      const meta: { id: string; name: string; parents?: string[] } = await driveJson(
        `/files/${encodeURIComponent(curId)}?fields=id,name,parents`
      );
      chain.push({ id: meta.id, name: meta.name });
      curId = meta.parents?.[0];
    }
    chain.reverse();
    trail.push(...chain);
  }

  const q = encodeURIComponent(
    `'${actualParent}' in parents and trashed = false and name != '${INDEX_FILENAME}' and name != '${SCENE_FILENAME}'`
  );
  const res = await driveJson<{
    files?: { id: string; name: string; mimeType: string; size?: string; modifiedTime?: string }[];
  }>(`/files?q=${q}&fields=files(id,name,mimeType,size,modifiedTime)&orderBy=folder,modifiedTime desc&pageSize=200`);

  const items: VaultItem[] = (res.files || []).map((f) => ({
    id: f.id,
    parentId: parentId === 'root' ? 'root' : actualParent,
    name: f.name,
    mimeType: f.mimeType,
    kind: classifyVaultFile(f.name, f.mimeType),
    size: Number(f.size || 0),
    updatedAt: f.modifiedTime || new Date().toISOString(),
  }));

  return { trail, items, totalFiles: items.filter((i) => i.kind !== 'folder').length };
}

export async function gdriveCreateVaultFolder(parentId: string, name: string): Promise<VaultItem> {
  const rootId = await ensureDriveRootFolder();
  const actualParent = parentId === 'root' ? rootId : parentId;
  const clean = cleanName(name, 'New folder');
  const created = await driveJson<{ id: string; modifiedTime?: string }>('/files?fields=id,modifiedTime', {
    method: 'POST',
    body: JSON.stringify({ name: clean, mimeType: FOLDER_MIME, parents: [actualParent] }),
  });
  return {
    id: created.id,
    parentId,
    name: clean,
    mimeType: FOLDER_MIME,
    kind: 'folder',
    size: 0,
    updatedAt: created.modifiedTime || new Date().toISOString(),
  };
}

export async function gdrivePutVaultFile(
  parentId: string,
  name: string,
  blob: Blob,
  extra: { durationMs?: number; sessionId?: string } = {}
): Promise<VaultItem> {
  const rootId = await ensureDriveRootFolder();
  const actualParent = parentId === 'root' ? rootId : parentId;
  const mimeType = blob.type || 'application/octet-stream';
  const saved = await upsertMultipart({
    parentId: actualParent,
    name,
    mimeType,
    blob,
  });

  if (extra.sessionId) {
    const idx = await readIndex().catch(() => null);
    const entry = idx?.sessions.find((s) => s.id === extra.sessionId);
    if (idx && entry && (mimeType.startsWith('audio/') || mimeType.startsWith('video/'))) {
      entry.mediaCount = (entry.mediaCount || 0) + 1;
      await writeIndex(idx).catch(() => {});
    }
  }

  return {
    id: saved.id,
    parentId,
    name: cleanName(name),
    mimeType,
    kind: classifyVaultFile(name, mimeType),
    size: Number(saved.size || blob.size),
    durationMs: extra.durationMs,
    sessionId: extra.sessionId,
    updatedAt: saved.modifiedTime || new Date().toISOString(),
  };
}

export async function gdriveGetVaultFileBlob(itemId: string): Promise<Blob> {
  if (!DRIVE_ID_RE.test(itemId)) throw new Error('Invalid file ID.');
  const token = await requireToken();
  const res = await fetch(`${DRIVE_API}/files/${encodeURIComponent(itemId)}?alt=media`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`Google Drive download failed (${res.status})`);
  return await res.blob();
}

export async function gdriveRenameVaultItem(itemId: string, name: string): Promise<void> {
  if (!DRIVE_ID_RE.test(itemId)) throw new Error('Invalid item ID.');
  await driveJson(`/files/${encodeURIComponent(itemId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ name: cleanName(name) }),
  });
}

export async function gdriveDeleteVaultItem(itemId: string): Promise<void> {
  if (!DRIVE_ID_RE.test(itemId)) throw new Error('Invalid item ID.');
  await driveJson(`/files/${encodeURIComponent(itemId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ trashed: true }),
  });
}
