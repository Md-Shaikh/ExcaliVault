/**
 * Triple-mode storage engine for ExcaliVault:
 * 1. `local`  — Instant Browser Storage (IndexedDB `excalivault_v2`), zero login, offline-ready.
 * 2. `gdrive` — Direct Browser -> Google Drive (`drive.file` OAuth2 via Google Identity Services),
 *               zero backend required (works directly on GitHub Pages or localhost).
 * 3. `worker` — Self-Hosted Cloudflare Worker + D1 + AES-256-GCM Google Drive backend
 *               (same-origin auto-detected or custom HTTPS Worker endpoint).
 */

import {
  connectDirectGoogleDrive,
  disconnectDirectGoogleDrive,
  gdriveArchiveBoard,
  gdriveCreateSession,
  gdriveCreateVaultFolder,
  gdriveDeleteVaultItem,
  gdriveGetSession,
  gdriveGetVaultFileBlob,
  gdriveListSessions,
  gdriveListVaultFolder,
  gdrivePutVaultFile,
  gdriveRemoveSession,
  gdriveRenameVaultItem,
  gdriveSaveSession,
  getDirectDriveStatus,
  getSavedDriveClientId,
  setSavedDriveClientId,
} from './gdriveBrowser';

export type VaultItemKind = 'folder' | 'pdf' | 'sheet' | 'image' | 'audio' | 'video' | 'excalidraw' | 'text' | 'file';
export type StorageMode = 'local' | 'gdrive' | 'worker';

export interface SessionMeta {
  id: string;
  title: string;
  version: number;
  folderId: string;
  vaultSavedAt: string | null;
  createdAt: string;
  updatedAt: string;
  mediaCount: number;
}

export interface SessionBundle {
  session: SessionMeta;
  scene: { elements: any[]; appState?: Record<string, unknown> };
  files: Record<string, any>;
}

export interface VaultItem {
  id: string;
  parentId: string;
  name: string;
  mimeType: string;
  kind: VaultItemKind;
  size: number;
  durationMs?: number;
  sessionId?: string;
  updatedAt: string;
}

export interface StorageBackendStatus {
  mode: StorageMode;
  driveConfigured: boolean;
  driveConnected: boolean;
  tokenActive: boolean;
  driveEmail: string | null;
  clientId: string;
  workerUrl: string;
  sameOriginWorker: boolean;
}

const DB_NAME = 'excalivault_v3';
const DB_VER = 1;
const PREF_MODE_KEY = 'ev.storage.mode';
const WORKER_URL_KEY = 'ev.worker.url';
const WORKER_KEY_SESSION = 'ev.worker.apiKey';

export {
  connectDirectGoogleDrive,
  disconnectDirectGoogleDrive,
  getDirectDriveStatus,
  getSavedDriveClientId,
  setSavedDriveClientId,
};

export function classifyVaultFile(name: string, mime: string): VaultItemKind {
  const m = (mime || '').toLowerCase();
  const n = (name || '').toLowerCase();
  if (m === 'inode/directory' || m === 'application/vnd.google-apps.folder') return 'folder';
  if (n.endsWith('.excalidraw')) return 'excalidraw';
  if (m === 'application/pdf' || n.endsWith('.pdf')) return 'pdf';
  if (m.includes('spreadsheetml') || m === 'text/csv' || /\.(xlsx|csv)$/.test(n)) return 'sheet';
  if (m.startsWith('image/') && !m.includes('svg')) return 'image';
  if (m.startsWith('audio/')) return 'audio';
  if (m.startsWith('video/')) return 'video';
  if (m.startsWith('text/') || m === 'application/json' || /\.(txt|md|json|js|ts|py|sql|yml|yaml|xml|svg)$/.test(n)) return 'text';
  return 'file';
}

function uid(prefix: string): string {
  return `${prefix}-${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

// ---------------- Paper & Ink Welcome Scene ----------------
export function buildWelcomeScene(): { elements: any[]; appState: Record<string, unknown> } {
  const now = Date.now();
  const base = (id: string, extra: Record<string, unknown>) => ({
    id,
    angle: 0,
    strokeColor: '#1c1b18',
    backgroundColor: 'transparent',
    fillStyle: 'solid',
    strokeWidth: 2,
    strokeStyle: 'solid',
    roughness: 1,
    opacity: 100,
    groupIds: [],
    frameId: null,
    roundness: { type: 3 },
    seed: Math.floor(Math.random() * 100000),
    version: 1,
    versionNonce: Math.floor(Math.random() * 100000),
    isDeleted: false,
    boundElements: null,
    updated: now,
    link: null,
    locked: false,
    ...extra,
  });

  return {
    appState: { viewBackgroundColor: '#ffffff', gridSize: null },
    elements: [
      base('ev-h1', {
        type: 'text',
        x: 110,
        y: 68,
        width: 760,
        height: 40,
        strokeColor: '#1c1b18',
        text: 'ExcaliVault — Visual Notebook & File Folio',
        fontSize: 28,
        fontFamily: 1,
        textAlign: 'left',
        verticalAlign: 'top',
        originalText: 'ExcaliVault — Visual Notebook & File Folio',
        lineHeight: 1.25,
      }),
      base('ev-sub', {
        type: 'text',
        x: 110,
        y: 114,
        width: 640,
        height: 24,
        strokeColor: '#5c5952',
        text: 'Sketch systems, record voice or screen notes, and archive PDFs directly to Google Drive.',
        fontSize: 16,
        fontFamily: 2,
        textAlign: 'left',
        verticalAlign: 'top',
        originalText: 'Sketch systems, record voice or screen notes, and archive PDFs directly to Google Drive.',
        lineHeight: 1.35,
      }),
      base('ev-c1', {
        type: 'rectangle',
        x: 110,
        y: 185,
        width: 225,
        height: 118,
        strokeColor: '#2454c7',
        backgroundColor: '#eef3ff',
      }),
      base('ev-t1', {
        type: 'text',
        x: 132,
        y: 215,
        width: 182,
        height: 58,
        strokeColor: '#1c1b18',
        text: 'Notebook Canvas\nMulti-page sketches',
        fontSize: 17,
        fontFamily: 1,
        textAlign: 'center',
        verticalAlign: 'middle',
        originalText: 'Notebook Canvas\nMulti-page sketches',
        lineHeight: 1.35,
      }),
      base('ev-c2', {
        type: 'rectangle',
        x: 405,
        y: 185,
        width: 225,
        height: 118,
        strokeColor: '#1f7a4c',
        backgroundColor: '#eaf6ef',
      }),
      base('ev-t2', {
        type: 'text',
        x: 424,
        y: 215,
        width: 188,
        height: 58,
        strokeColor: '#1c1b18',
        text: 'Voice & Screen\nWalkthrough clips',
        fontSize: 17,
        fontFamily: 1,
        textAlign: 'center',
        verticalAlign: 'middle',
        originalText: 'Voice & Screen\nWalkthrough clips',
        lineHeight: 1.35,
      }),
      base('ev-c3', {
        type: 'rectangle',
        x: 700,
        y: 185,
        width: 235,
        height: 118,
        strokeColor: '#7c4dff',
        backgroundColor: '#f3efff',
      }),
      base('ev-t3', {
        type: 'text',
        x: 720,
        y: 215,
        width: 196,
        height: 58,
        strokeColor: '#1c1b18',
        text: 'Google Drive Vault\nPDF, Excel & media',
        fontSize: 17,
        fontFamily: 1,
        textAlign: 'center',
        verticalAlign: 'middle',
        originalText: 'Google Drive Vault\nPDF, Excel & media',
        lineHeight: 1.35,
      }),
      base('ev-a1', {
        type: 'arrow',
        x: 342,
        y: 244,
        width: 56,
        height: 0,
        strokeColor: '#2454c7',
        points: [
          [0, 0],
          [56, 0],
        ],
        endArrowhead: 'arrow',
      }),
      base('ev-a2', {
        type: 'arrow',
        x: 637,
        y: 244,
        width: 56,
        height: 0,
        strokeColor: '#1f7a4c',
        points: [
          [0, 0],
          [56, 0],
        ],
        endArrowhead: 'arrow',
      }),
    ],
  };
}

// ---------------- IndexedDB Local Engine ----------------
interface IdbSessionRow {
  id: string;
  title: string;
  version: number;
  folderId: string;
  vaultSavedAt: string | null;
  scene: { elements: any[]; appState?: Record<string, unknown> };
  files: Record<string, any>;
  createdAt: string;
  updatedAt: string;
}

interface IdbVaultRow extends VaultItem {
  blob?: Blob;
}

function openIdb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VER);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('sessions')) {
        db.createObjectStore('sessions', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('vault')) {
        const st = db.createObjectStore('vault', { keyPath: 'id' });
        st.createIndex('by_parent', 'parentId', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB unavailable'));
  });
}

function idbTx<T>(db: IDBDatabase, store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const req = fn(tx.objectStore(store));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function ensureSeeded(db: IDBDatabase): Promise<void> {
  const existing = await idbTx<IdbSessionRow[]>(db, 'sessions', 'readonly', (s) => s.getAll());
  if (existing.length > 0) return;

  const iso = new Date().toISOString();
  const folderId = 'fld-welcome';
  const sessionId = 'ev-welcome';

  const folder: IdbVaultRow = {
    id: folderId,
    parentId: 'root',
    name: 'System Architecture & Notes',
    mimeType: 'inode/directory',
    kind: 'folder',
    size: 0,
    sessionId,
    updatedAt: iso,
  };

  const sampleCsv =
    'Layer,Storage Provider,Setup Needed,Sync Scope,Formats\n' +
    'Browser Mode,IndexedDB (Offline),None — instant,This browser,.excalidraw + PDF\n' +
    'Direct Google Drive,Google Drive REST v3,Paste OAuth Client ID,ExcaliVault Drive folder,PDF / XLSX / WebM\n' +
    'Self-Hosted Worker,Cloudflare Workers + D1,Deploy worker/,24/7 Encrypted Refresh Token,All Vault files\n';
  const csvBlob = new Blob([sampleCsv], { type: 'text/csv' });

  const sampleMd =
    '# Welcome to ExcaliVault\n\n' +
    '1. Sketch ideas on the **Canvas** view and click **Save snapshot** to store both a clean `.pdf` document and an editable `.excalidraw` file inside this notebook\'s folder.\n' +
    '2. Record **Voice notes** or **Screen clips** while walking through a diagram — clips land automatically in the active notebook folder.\n' +
    '3. Click **Cloud sync** in the bottom-left sidebar at any time to connect your own **Google Drive** directly from the browser (no server needed) or link a self-hosted Cloudflare Worker.\n';
  const mdBlob = new Blob([sampleMd], { type: 'text/markdown' });

  await idbTx(db, 'vault', 'readwrite', (s) => s.put(folder));
  await idbTx(db, 'vault', 'readwrite', (s) =>
    s.put({
      id: 'fil-sample-csv',
      parentId: folderId,
      name: 'Storage-Comparison.csv',
      mimeType: 'text/csv',
      kind: 'sheet',
      size: csvBlob.size,
      updatedAt: iso,
      blob: csvBlob,
    } satisfies IdbVaultRow)
  );
  await idbTx(db, 'vault', 'readwrite', (s) =>
    s.put({
      id: 'fil-sample-md',
      parentId: folderId,
      name: 'Field-Guide.md',
      mimeType: 'text/markdown',
      kind: 'text',
      size: mdBlob.size,
      updatedAt: iso,
      blob: mdBlob,
    } satisfies IdbVaultRow)
  );

  const welcome: IdbSessionRow = {
    id: sessionId,
    title: 'System Architecture & Notes',
    version: 1,
    folderId,
    vaultSavedAt: null,
    scene: buildWelcomeScene(),
    files: {},
    createdAt: iso,
    updatedAt: iso,
  };
  await idbTx(db, 'sessions', 'readwrite', (s) => s.put(welcome));
}

// ---------------- Worker Endpoint Configuration ----------------
export function getSavedWorkerUrl(): string {
  return (localStorage.getItem(WORKER_URL_KEY) || '').trim();
}

export function getSavedWorkerApiKey(): string {
  return (sessionStorage.getItem(WORKER_KEY_SESSION) || '').trim();
}

export function configureWorkerEndpoint(rawUrl: string, apiKey = ''): string {
  const clean = rawUrl.trim().replace(/\/+$/, '');
  if (!clean) {
    localStorage.removeItem(WORKER_URL_KEY);
    sessionStorage.removeItem(WORKER_KEY_SESSION);
    cachedStatus = null;
    return '';
  }
  let parsed: URL;
  try {
    parsed = new URL(clean);
  } catch {
    throw new Error('Enter a valid Worker URL starting with https:// (or http://localhost for local dev).');
  }
  const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  if (parsed.protocol !== 'https:' && !(isLocal && parsed.protocol === 'http:')) {
    throw new Error('Worker URL must use HTTPS.');
  }
  const originAndPath = `${parsed.origin}${parsed.pathname === '/' ? '' : parsed.pathname}`;
  localStorage.setItem(WORKER_URL_KEY, originAndPath);
  if (apiKey.trim()) sessionStorage.setItem(WORKER_KEY_SESSION, apiKey.trim());
  else sessionStorage.removeItem(WORKER_KEY_SESSION);
  cachedStatus = null;
  return originAndPath;
}

export function setPreferredStorageMode(mode: StorageMode): void {
  localStorage.setItem(PREF_MODE_KEY, mode);
  cachedStatus = null;
}

export function getPreferredStorageMode(): StorageMode | null {
  const m = localStorage.getItem(PREF_MODE_KEY);
  return m === 'local' || m === 'gdrive' || m === 'worker' ? m : null;
}

// ---------------- Backend Status Resolution ----------------
let cachedStatus: StorageBackendStatus | null = null;

async function probeWorker(baseUrl: string): Promise<{ ok: boolean; configured: boolean; connected: boolean; email: string | null }> {
  try {
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => ctrl.abort(), 1800);
    const headers: Record<string, string> = { Accept: 'application/json' };
    const key = getSavedWorkerApiKey();
    if (key) headers['Authorization'] = `Bearer ${key}`;
    const res = await fetch(`${baseUrl}/api/excalivault/status`, {
      signal: ctrl.signal,
      headers,
      credentials: baseUrl ? 'omit' : 'same-origin',
    });
    window.clearTimeout(timer);
    if (res.ok && (res.headers.get('Content-Type') || '').includes('application/json')) {
      const d = await res.json();
      if (d && (d.mode === 'worker' || d.mode === 'cloud')) {
        return {
          ok: true,
          configured: Boolean(d.drive?.configured),
          connected: Boolean(d.drive?.connected),
          email: d.drive?.email || null,
        };
      }
    }
  } catch {
    /* unreachable */
  }
  return { ok: false, configured: false, connected: false, email: null };
}

export async function getBackendStatus(force = false): Promise<StorageBackendStatus> {
  if (cachedStatus && !force) return cachedStatus;

  const pref = getPreferredStorageMode();
  const direct = getDirectDriveStatus();
  const customWorkerUrl = getSavedWorkerUrl();

  // 1. If user explicitly chose Direct Browser Google Drive and has an active token:
  if (pref === 'gdrive' && direct.clientId) {
    cachedStatus = {
      mode: direct.tokenActive ? 'gdrive' : 'local',
      driveConfigured: true,
      driveConnected: direct.tokenActive,
      tokenActive: direct.tokenActive,
      driveEmail: direct.email,
      clientId: direct.clientId,
      workerUrl: customWorkerUrl,
      sameOriginWorker: false,
    };
    return cachedStatus;
  }

  // 2. If user configured a custom Worker URL (or chose 'worker'), probe it:
  if (pref === 'worker' && customWorkerUrl) {
    const p = await probeWorker(customWorkerUrl);
    if (p.ok) {
      cachedStatus = {
        mode: 'worker',
        driveConfigured: p.configured,
        driveConnected: p.connected,
        tokenActive: p.connected,
        driveEmail: p.email,
        clientId: direct.clientId,
        workerUrl: customWorkerUrl,
        sameOriginWorker: false,
      };
      return cachedStatus;
    }
  }

  // 3. Auto-detect same-origin Cloudflare Worker unless on static *.github.io or user picked 'local':
  const isStaticGhPages = typeof window !== 'undefined' && window.location.hostname.endsWith('.github.io');
  if (pref !== 'local' && !isStaticGhPages) {
    const sameOrigin = await probeWorker('');
    if (sameOrigin.ok) {
      cachedStatus = {
        mode: 'worker',
        driveConfigured: sameOrigin.configured,
        driveConnected: sameOrigin.connected,
        tokenActive: sameOrigin.connected,
        driveEmail: sameOrigin.email,
        clientId: direct.clientId,
        workerUrl: '',
        sameOriginWorker: true,
      };
      return cachedStatus;
    }
  }

  cachedStatus = {
    mode: 'local',
    driveConfigured: Boolean(direct.clientId),
    driveConnected: false,
    tokenActive: false,
    driveEmail: direct.email,
    clientId: direct.clientId,
    workerUrl: customWorkerUrl,
    sameOriginWorker: false,
  };
  return cachedStatus;
}

export function getWorkerOAuthStartUrl(): string {
  const base = getSavedWorkerUrl();
  const returnTo = window.location.href.split('#')[0];
  return `${base}/api/excalivault/drive/auth/start?returnTo=${encodeURIComponent(returnTo)}`;
}

async function workerFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const base = getSavedWorkerUrl();
  const headers = new Headers(init.headers || {});
  const key = getSavedWorkerApiKey();
  if (key) headers.set('Authorization', `Bearer ${key}`);
  return fetch(`${base}${path}`, {
    ...init,
    headers,
    credentials: base ? 'omit' : 'same-origin',
  });
}

async function workerJson<T = any>(
  path: string,
  opts: { method?: string; body?: unknown; raw?: Blob; contentType?: string } = {}
): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  let body: BodyInit | undefined;
  if (opts.raw !== undefined) {
    body = opts.raw;
    headers['Content-Type'] = opts.contentType || opts.raw.type || 'application/octet-stream';
  } else if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    headers['Content-Type'] = 'application/json';
  }
  const res = await workerFetch(path, { method: opts.method || 'GET', headers, body });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Worker request failed (${res.status})`);
  return data as T;
}

export async function disconnectWorkerDrive(): Promise<void> {
  await workerJson('/api/excalivault/drive/disconnect', { method: 'POST' });
  cachedStatus = null;
}

// ---------------- Unified Notebook / Session Operations ----------------
export async function listSessions(): Promise<SessionMeta[]> {
  const st = await getBackendStatus();
  if (st.mode === 'gdrive') {
    return await gdriveListSessions(buildWelcomeScene);
  }
  if (st.mode === 'worker') {
    const r = await workerJson<{ sessions: SessionMeta[] }>('/api/excalivault/sessions');
    if (r.sessions.length === 0) {
      const created = await workerJson<{ session: SessionMeta }>('/api/excalivault/sessions', {
        method: 'POST',
        body: { title: 'System Architecture & Notes', scene: buildWelcomeScene() },
      });
      return [created.session];
    }
    return r.sessions;
  }
  const db = await openIdb();
  await ensureSeeded(db);
  const [rows, vaultRows] = await Promise.all([
    idbTx<IdbSessionRow[]>(db, 'sessions', 'readonly', (s) => s.getAll()),
    idbTx<IdbVaultRow[]>(db, 'vault', 'readonly', (s) => s.getAll()),
  ]);
  return rows
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .map((r) => ({
      id: r.id,
      title: r.title,
      version: r.version,
      folderId: r.folderId,
      vaultSavedAt: r.vaultSavedAt,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      mediaCount: vaultRows.filter((v) => v.parentId === r.folderId && (v.kind === 'audio' || v.kind === 'video')).length,
    }));
}

export async function getSession(id: string): Promise<SessionBundle> {
  const st = await getBackendStatus();
  if (st.mode === 'gdrive') return await gdriveGetSession(id);
  if (st.mode === 'worker') return await workerJson<SessionBundle>(`/api/excalivault/sessions/${encodeURIComponent(id)}`);

  const db = await openIdb();
  await ensureSeeded(db);
  const row = await idbTx<IdbSessionRow | undefined>(db, 'sessions', 'readonly', (s) => s.get(id));
  if (!row) throw new Error('Notebook not found.');
  const vaultRows = await idbTx<IdbVaultRow[]>(db, 'vault', 'readonly', (s) => s.getAll());
  return {
    session: {
      id: row.id,
      title: row.title,
      version: row.version,
      folderId: row.folderId,
      vaultSavedAt: row.vaultSavedAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      mediaCount: vaultRows.filter((v) => v.parentId === row.folderId && (v.kind === 'audio' || v.kind === 'video')).length,
    },
    scene: row.scene || { elements: [] },
    files: row.files || {},
  };
}

export async function createSession(title: string, bgColor = '#ffffff'): Promise<SessionMeta> {
  const st = await getBackendStatus();
  const blankScene = { elements: [], appState: { viewBackgroundColor: bgColor, gridSize: null } };
  if (st.mode === 'gdrive') return await gdriveCreateSession(title, blankScene);
  if (st.mode === 'worker') {
    const r = await workerJson<{ session: SessionMeta }>('/api/excalivault/sessions', {
      method: 'POST',
      body: { title, scene: blankScene },
    });
    return r.session;
  }
  const db = await openIdb();
  const iso = new Date().toISOString();
  const id = uid('ev');
  const folderId = uid('fld');
  const folder: IdbVaultRow = {
    id: folderId,
    parentId: 'root',
    name: title,
    mimeType: 'inode/directory',
    kind: 'folder',
    size: 0,
    sessionId: id,
    updatedAt: iso,
  };
  const row: IdbSessionRow = {
    id,
    title,
    version: 1,
    folderId,
    vaultSavedAt: null,
    scene: blankScene,
    files: {},
    createdAt: iso,
    updatedAt: iso,
  };
  await idbTx(db, 'vault', 'readwrite', (s) => s.put(folder));
  await idbTx(db, 'sessions', 'readwrite', (s) => s.put(row));
  return { id, title, version: 1, folderId, vaultSavedAt: null, createdAt: iso, updatedAt: iso, mediaCount: 0 };
}

export async function saveSession(
  id: string,
  patch: { title?: string; scene?: { elements: any[]; appState?: Record<string, unknown> }; files?: Record<string, any> }
): Promise<{ version: number; title: string }> {
  const st = await getBackendStatus();
  if (st.mode === 'gdrive') return await gdriveSaveSession(id, patch);
  if (st.mode === 'worker') {
    return await workerJson(`/api/excalivault/sessions/${encodeURIComponent(id)}`, { method: 'PUT', body: patch });
  }
  const db = await openIdb();
  const row = await idbTx<IdbSessionRow | undefined>(db, 'sessions', 'readonly', (s) => s.get(id));
  if (!row) throw new Error('Notebook not found.');
  const iso = new Date().toISOString();
  if (patch.title !== undefined && patch.title.trim()) {
    row.title = patch.title.trim();
    const fld = await idbTx<IdbVaultRow | undefined>(db, 'vault', 'readonly', (s) => s.get(row.folderId));
    if (fld) {
      fld.name = row.title;
      fld.updatedAt = iso;
      await idbTx(db, 'vault', 'readwrite', (s) => s.put(fld));
    }
  }
  if (patch.scene) row.scene = patch.scene;
  if (patch.files) row.files = { ...row.files, ...patch.files };
  row.version += 1;
  row.updatedAt = iso;
  await idbTx(db, 'sessions', 'readwrite', (s) => s.put(row));
  return { version: row.version, title: row.title };
}

export async function removeSession(id: string): Promise<void> {
  const st = await getBackendStatus();
  if (st.mode === 'gdrive') {
    await gdriveRemoveSession(id);
    return;
  }
  if (st.mode === 'worker') {
    await workerJson(`/api/excalivault/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
    return;
  }
  const db = await openIdb();
  const row = await idbTx<IdbSessionRow | undefined>(db, 'sessions', 'readonly', (s) => s.get(id));
  await idbTx(db, 'sessions', 'readwrite', (s) => s.delete(id));
  if (row?.folderId) await deleteLocalVaultTree(db, row.folderId);
}

export async function archiveBoardToVault(
  sessionId: string,
  pdfBlob: Blob,
  excalidrawJson: string
): Promise<{ folderId: string; pdfItemId: string }> {
  const st = await getBackendStatus();
  if (st.mode === 'gdrive') {
    return await gdriveArchiveBoard(sessionId, pdfBlob, excalidrawJson);
  }
  if (st.mode === 'worker') {
    const pdfRes = await workerJson<{ folderId: string; itemId: string }>(
      `/api/excalivault/sessions/${encodeURIComponent(sessionId)}/archive/pdf`,
      { method: 'PUT', raw: pdfBlob, contentType: 'application/pdf' }
    );
    await workerJson(`/api/excalivault/sessions/${encodeURIComponent(sessionId)}/archive/scene`, {
      method: 'PUT',
      raw: new Blob([excalidrawJson], { type: 'application/json' }),
      contentType: 'application/json',
    });
    return { folderId: pdfRes.folderId, pdfItemId: pdfRes.itemId };
  }

  const db = await openIdb();
  const row = await idbTx<IdbSessionRow | undefined>(db, 'sessions', 'readonly', (s) => s.get(sessionId));
  if (!row) throw new Error('Notebook not found.');
  const iso = new Date().toISOString();
  const pdfId = `pdf-${row.id}`;
  const jsonId = `scn-${row.id}`;
  const jsonBlob = new Blob([excalidrawJson], { type: 'application/json' });

  await idbTx(db, 'vault', 'readwrite', (s) =>
    s.put({
      id: pdfId,
      parentId: row.folderId,
      name: `${row.title}.pdf`,
      mimeType: 'application/pdf',
      kind: 'pdf',
      size: pdfBlob.size,
      sessionId: row.id,
      updatedAt: iso,
      blob: pdfBlob,
    } satisfies IdbVaultRow)
  );
  await idbTx(db, 'vault', 'readwrite', (s) =>
    s.put({
      id: jsonId,
      parentId: row.folderId,
      name: `${row.title}.excalidraw`,
      mimeType: 'application/json',
      kind: 'excalidraw',
      size: jsonBlob.size,
      sessionId: row.id,
      updatedAt: iso,
      blob: jsonBlob,
    } satisfies IdbVaultRow)
  );

  row.vaultSavedAt = iso;
  await idbTx(db, 'sessions', 'readwrite', (s) => s.put(row));
  return { folderId: row.folderId, pdfItemId: pdfId };
}

// ---------------- Unified Folder Vault Operations ----------------
export async function listVaultFolder(parentId = 'root'): Promise<{
  trail: { id: string; name: string }[];
  items: VaultItem[];
  totalFiles: number;
}> {
  const st = await getBackendStatus();
  if (st.mode === 'gdrive') return await gdriveListVaultFolder(parentId);
  if (st.mode === 'worker') {
    if (!st.driveConnected) {
      return { trail: [{ id: 'root', name: 'ExcaliVault' }], items: [], totalFiles: 0 };
    }
    return await workerJson(`/api/excalivault/vault?parentId=${encodeURIComponent(parentId)}`);
  }

  const db = await openIdb();
  await ensureSeeded(db);
  const all = await idbTx<IdbVaultRow[]>(db, 'vault', 'readonly', (s) => s.getAll());
  const byId = new Map(all.map((x) => [x.id, x]));

  const trail: { id: string; name: string }[] = [{ id: 'root', name: 'Vault' }];
  let effectiveParent = parentId;
  if (parentId !== 'root' && !byId.has(parentId)) {
    effectiveParent = 'root';
  }
  if (effectiveParent !== 'root') {
    const chain: { id: string; name: string }[] = [];
    let cur = byId.get(effectiveParent);
    let guard = 0;
    while (cur && guard++ < 12) {
      chain.push({ id: cur.id, name: cur.name });
      cur = cur.parentId !== 'root' ? byId.get(cur.parentId) : undefined;
    }
    chain.reverse();
    trail.push(...chain);
  }

  const items = all
    .filter((x) => x.parentId === effectiveParent)
    .sort((a, b) => {
      if ((a.kind === 'folder') !== (b.kind === 'folder')) return a.kind === 'folder' ? -1 : 1;
      return b.updatedAt.localeCompare(a.updatedAt);
    })
    .map(({ blob: _b, ...meta }) => meta);

  const totalFiles = all.filter((x) => x.kind !== 'folder').length;
  return { trail, items, totalFiles };
}

export async function createVaultFolder(parentId: string, name: string): Promise<VaultItem> {
  const st = await getBackendStatus();
  if (st.mode === 'gdrive') return await gdriveCreateVaultFolder(parentId, name);
  if (st.mode === 'worker') {
    const r = await workerJson<{ item: VaultItem }>('/api/excalivault/vault/folders', {
      method: 'POST',
      body: { parentId, name },
    });
    return r.item;
  }
  const db = await openIdb();
  const iso = new Date().toISOString();
  const row: IdbVaultRow = {
    id: uid('fld'),
    parentId,
    name: name.trim(),
    mimeType: 'inode/directory',
    kind: 'folder',
    size: 0,
    updatedAt: iso,
  };
  await idbTx(db, 'vault', 'readwrite', (s) => s.put(row));
  return row;
}

export async function putVaultFile(
  parentId: string,
  name: string,
  blob: Blob,
  extra: { durationMs?: number; sessionId?: string } = {}
): Promise<VaultItem> {
  const st = await getBackendStatus();
  const mime = blob.type || 'application/octet-stream';
  if (st.mode === 'gdrive') return await gdrivePutVaultFile(parentId, name, blob, extra);
  if (st.mode === 'worker') {
    const qs = new URLSearchParams({
      parentId,
      name,
      durationMs: String(extra.durationMs || 0),
      sessionId: extra.sessionId || '',
    });
    const r = await workerJson<{ item: VaultItem }>(`/api/excalivault/vault/upload?${qs.toString()}`, {
      method: 'PUT',
      raw: blob,
      contentType: mime,
    });
    return r.item;
  }
  const db = await openIdb();
  const iso = new Date().toISOString();
  const row: IdbVaultRow = {
    id: uid('fil'),
    parentId,
    name,
    mimeType: mime,
    kind: classifyVaultFile(name, mime),
    size: blob.size,
    durationMs: extra.durationMs,
    sessionId: extra.sessionId,
    updatedAt: iso,
    blob,
  };
  await idbTx(db, 'vault', 'readwrite', (s) => s.put(row));
  const { blob: _b, ...meta } = row;
  return meta;
}

export async function getVaultFileBlob(itemId: string): Promise<Blob> {
  const st = await getBackendStatus();
  if (st.mode === 'gdrive') return await gdriveGetVaultFileBlob(itemId);
  if (st.mode === 'worker') {
    const res = await workerFetch(`/api/excalivault/vault/files/${encodeURIComponent(itemId)}/content`);
    if (!res.ok) throw new Error(`Download failed (${res.status})`);
    return await res.blob();
  }
  const db = await openIdb();
  const row = await idbTx<IdbVaultRow | undefined>(db, 'vault', 'readonly', (s) => s.get(itemId));
  if (!row || !row.blob) throw new Error('File content not found.');
  return row.blob;
}

export async function renameVaultItem(itemId: string, name: string): Promise<void> {
  const st = await getBackendStatus();
  if (st.mode === 'gdrive') return await gdriveRenameVaultItem(itemId, name);
  if (st.mode === 'worker') {
    await workerJson(`/api/excalivault/vault/files/${encodeURIComponent(itemId)}`, {
      method: 'PATCH',
      body: { name },
    });
    return;
  }
  const db = await openIdb();
  const row = await idbTx<IdbVaultRow | undefined>(db, 'vault', 'readonly', (s) => s.get(itemId));
  if (!row) return;
  row.name = name.trim();
  row.kind = row.kind === 'folder' ? 'folder' : classifyVaultFile(row.name, row.mimeType);
  row.updatedAt = new Date().toISOString();
  await idbTx(db, 'vault', 'readwrite', (s) => s.put(row));
}

async function deleteLocalVaultTree(db: IDBDatabase, itemId: string): Promise<void> {
  const all = await idbTx<IdbVaultRow[]>(db, 'vault', 'readonly', (s) => s.getAll());
  const toDelete = new Set<string>([itemId]);
  let added = true;
  while (added) {
    added = false;
    for (const r of all) {
      if (toDelete.has(r.parentId) && !toDelete.has(r.id)) {
        toDelete.add(r.id);
        added = true;
      }
    }
  }
  for (const id of toDelete) {
    await idbTx(db, 'vault', 'readwrite', (s) => s.delete(id));
  }
}

export async function deleteVaultItem(itemId: string): Promise<void> {
  const st = await getBackendStatus();
  if (st.mode === 'gdrive') return await gdriveDeleteVaultItem(itemId);
  if (st.mode === 'worker') {
    await workerJson(`/api/excalivault/vault/files/${encodeURIComponent(itemId)}`, { method: 'DELETE' });
    return;
  }
  const db = await openIdb();
  await deleteLocalVaultTree(db, itemId);
}

export async function listSessionRecordings(folderId: string): Promise<VaultItem[]> {
  if (!folderId || folderId === 'root') return [];
  try {
    const { items } = await listVaultFolder(folderId);
    return items.filter((x) => x.kind === 'audio' || x.kind === 'video');
  } catch {
    return [];
  }
}

/**
 * Copies all local IndexedDB notebooks & their Vault files up to the currently connected Cloud backend
 * (either Direct Browser Google Drive or Self-Hosted Cloudflare Worker).
 */
export async function syncLocalNotebooksToCloud(): Promise<number> {
  const st = await getBackendStatus(true);
  if (st.mode === 'local') throw new Error('Connect Google Drive or a Cloud Worker first.');

  const db = await openIdb();
  const localSessions = await idbTx<IdbSessionRow[]>(db, 'sessions', 'readonly', (s) => s.getAll());
  const localVault = await idbTx<IdbVaultRow[]>(db, 'vault', 'readonly', (s) => s.getAll());
  let pushed = 0;

  for (const loc of localSessions) {
    const created = await createSession(loc.title);
    await saveSession(created.id, { scene: loc.scene, files: loc.files });
    if (created.folderId && created.folderId !== 'root') {
      const children = localVault.filter((v) => v.parentId === loc.folderId && v.kind !== 'folder' && v.blob);
      for (const file of children) {
        await putVaultFile(created.folderId, file.name, file.blob!, {
          durationMs: file.durationMs,
          sessionId: created.id,
        }).catch(() => {});
      }
    }
    pushed++;
  }
  return pushed;
}

export async function exportWorkspaceBackupJson(): Promise<string> {
  const db = await openIdb();
  const sessions = await idbTx<IdbSessionRow[]>(db, 'sessions', 'readonly', (s) => s.getAll());
  return JSON.stringify({ app: 'ExcaliVault', version: 2, exportedAt: new Date().toISOString(), sessions }, null, 2);
}

export async function importWorkspaceBackupJson(rawJson: string): Promise<number> {
  const parsed = JSON.parse(rawJson);
  if (!parsed || !Array.isArray(parsed.sessions)) throw new Error('Invalid ExcaliVault backup file.');
  const db = await openIdb();
  let count = 0;
  for (const s of parsed.sessions) {
    if (!s || typeof s.id !== 'string' || typeof s.title !== 'string') continue;
    await idbTx(db, 'sessions', 'readwrite', (st) => st.put(s));
    await idbTx(db, 'vault', 'readwrite', (st) =>
      st.put({
        id: s.folderId || uid('fld'),
        parentId: 'root',
        name: s.title,
        mimeType: 'inode/directory',
        kind: 'folder',
        size: 0,
        sessionId: s.id,
        updatedAt: s.updatedAt || new Date().toISOString(),
      } satisfies IdbVaultRow)
    );
    count++;
  }
  return count;
}
