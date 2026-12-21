/**
 * Dual-mode storage engine for ExcaliVault:
 * 1. Instant Browser Vault (IndexedDB `excalivault_v1`) — zero login, works offline & on GitHub Pages.
 * 2. Self-Hosted Cloud Mode (Cloudflare Workers + D1 + Google Drive `drive.file` API) — auto-detected
 *    when `/api/excalivault/status` responds on the same origin.
 */

export type VaultItemKind = 'folder' | 'pdf' | 'sheet' | 'image' | 'audio' | 'video' | 'excalidraw' | 'text' | 'file';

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
  parentId: string; // 'root' for top-level folders inside the Vault
  name: string;
  mimeType: string;
  kind: VaultItemKind;
  size: number;
  durationMs?: number;
  sessionId?: string;
  updatedAt: string;
}

export interface StorageBackendStatus {
  mode: 'local' | 'cloud';
  driveConfigured: boolean;
  driveConnected: boolean;
  driveEmail: string | null;
}

const DB_NAME = 'excalivault_v1';
const DB_VER = 1;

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

// ---------------- Welcome Seed Scene (Pre-populated on first run) ----------------
function buildWelcomeScene(): { elements: any[]; appState: Record<string, unknown> } {
  const now = Date.now();
  const base = (id: string, extra: Record<string, unknown>) => ({
    id,
    angle: 0,
    strokeColor: '#e8a33a',
    backgroundColor: 'rgba(232,163,58,0.10)',
    fillStyle: 'solid',
    strokeWidth: 2,
    strokeStyle: 'solid',
    roughness: 0,
    opacity: 100,
    groupIds: [],
    frameId: null,
    roundness: null,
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
    appState: { viewBackgroundColor: '#07090a', gridSize: 20 },
    elements: [
      base('ev-title', {
        type: 'text', x: 120, y: 70, width: 560, height: 35,
        strokeColor: '#d8d4c4', backgroundColor: 'transparent',
        text: 'EXCALIVAULT // ARCHITECTURE WAR-ROOM',
        fontSize: 26, fontFamily: 3, textAlign: 'left', verticalAlign: 'top',
        originalText: 'EXCALIVAULT // ARCHITECTURE WAR-ROOM', lineHeight: 1.25,
      }),
      base('ev-sub', {
        type: 'text', x: 120, y: 112, width: 620, height: 22,
        strokeColor: '#7d8378', backgroundColor: 'transparent',
        text: 'Draw multi-board diagrams · Record Voice/Screen notes · Export PDFs to Folder Vault',
        fontSize: 15, fontFamily: 3, textAlign: 'left', verticalAlign: 'top',
        originalText: 'Draw multi-board diagrams · Record Voice/Screen notes · Export PDFs to Folder Vault', lineHeight: 1.25,
      }),
      base('ev-b1', { type: 'rectangle', x: 120, y: 185, width: 220, height: 110 }),
      base('ev-t1', {
        type: 'text', x: 142, y: 215, width: 176, height: 50,
        strokeColor: '#d8d4c4', backgroundColor: 'transparent',
        text: '01 · ACTIVE CANVAS\nMulti-session boards',
        fontSize: 16, fontFamily: 3, textAlign: 'center', verticalAlign: 'middle',
        originalText: '01 · ACTIVE CANVAS\nMulti-session boards', lineHeight: 1.35,
      }),
      base('ev-b2', {
        type: 'rectangle', x: 410, y: 185, width: 220, height: 110,
        strokeColor: '#63e27a', backgroundColor: 'rgba(99,226,122,0.10)',
      }),
      base('ev-t2', {
        type: 'text', x: 426, y: 215, width: 188, height: 50,
        strokeColor: '#d8d4c4', backgroundColor: 'transparent',
        text: '02 · NARRATION\nVoice & Screen Capture',
        fontSize: 16, fontFamily: 3, textAlign: 'center', verticalAlign: 'middle',
        originalText: '02 · NARRATION\nVoice & Screen Capture', lineHeight: 1.35,
      }),
      base('ev-b3', {
        type: 'rectangle', x: 700, y: 185, width: 230, height: 110,
        strokeColor: '#7cc7e8', backgroundColor: 'rgba(124,199,232,0.10)',
      }),
      base('ev-t3', {
        type: 'text', x: 716, y: 215, width: 198, height: 50,
        strokeColor: '#d8d4c4', backgroundColor: 'transparent',
        text: '03 · FOLDER VAULT\nPDF · Excel · Media',
        fontSize: 16, fontFamily: 3, textAlign: 'center', verticalAlign: 'middle',
        originalText: '03 · FOLDER VAULT\nPDF · Excel · Media', lineHeight: 1.35,
      }),
      base('ev-a1', {
        type: 'arrow', x: 345, y: 240, width: 60, height: 0,
        points: [[0, 0], [60, 0]], endArrowhead: 'arrow',
      }),
      base('ev-a2', {
        type: 'arrow', x: 635, y: 240, width: 60, height: 0,
        strokeColor: '#63e27a', points: [[0, 0], [60, 0]], endArrowhead: 'arrow',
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
    name: '01 · System Architecture',
    mimeType: 'inode/directory',
    kind: 'folder',
    size: 0,
    sessionId,
    updatedAt: iso,
  };

  const sampleCsv =
    'Module,Storage Engine,Offline Ready,Export Format,Security\n' +
    'Active Canvas,IndexedDB / Cloudflare D1,Yes,.excalidraw + .pdf,Strict CSP\n' +
    'Voice & Screen Notes,MediaRecorder Chunks,Yes,.webm / .mp4,Zero Token Exposure\n' +
    'Folder Vault,Local Blob / Google Drive,Yes,PDF / XLSX / CSV,AES-256-GCM Vault\n';
  const csvBlob = new Blob([sampleCsv], { type: 'text/csv' });

  const sampleMd =
    '# ExcaliVault Architecture Notes\n\n' +
    '- Draw diagrams on the **Canvas** tab and click **SAVE PDF TO VAULT** to archive crisp PDFs + editable `.excalidraw` snapshots here.\n' +
    '- Drop any `.xlsx`, `.csv`, `.pdf`, image, or audio/video clip onto this folder to preview it inline.\n' +
    '- Self-host the `worker/` directory on Cloudflare Workers + D1 to sync folders two-way with Google Drive.\n';
  const mdBlob = new Blob([sampleMd], { type: 'text/markdown' });

  await idbTx(db, 'vault', 'readwrite', (s) => s.put(folder));
  await idbTx(db, 'vault', 'readwrite', (s) =>
    s.put({
      id: 'fil-sample-csv',
      parentId: folderId,
      name: 'Feature-Matrix.csv',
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
      name: 'Architecture-Notes.md',
      mimeType: 'text/markdown',
      kind: 'text',
      size: mdBlob.size,
      updatedAt: iso,
      blob: mdBlob,
    } satisfies IdbVaultRow)
  );

  const welcome: IdbSessionRow = {
    id: sessionId,
    title: '01 · System Architecture',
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

// ---------------- Unified Storage Client ----------------
let cachedMode: StorageBackendStatus | null = null;

export async function getBackendStatus(force = false): Promise<StorageBackendStatus> {
  if (cachedMode && !force) return cachedMode;
  try {
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => ctrl.abort(), 1400);
    const res = await fetch('/api/excalivault/status', { signal: ctrl.signal, headers: { Accept: 'application/json' } });
    window.clearTimeout(timer);
    if (res.ok && (res.headers.get('Content-Type') || '').includes('application/json')) {
      const d = await res.json();
      if (d && d.mode === 'cloud') {
        cachedMode = {
          mode: 'cloud',
          driveConfigured: Boolean(d.drive?.configured),
          driveConnected: Boolean(d.drive?.connected),
          driveEmail: d.drive?.email || null,
        };
        return cachedMode;
      }
    }
  } catch {
    /* static hosting (GitHub Pages / local Vite) -> Instant Browser Vault */
  }
  cachedMode = { mode: 'local', driveConfigured: false, driveConnected: false, driveEmail: null };
  return cachedMode;
}

async function cloudJson<T = any>(path: string, opts: { method?: string; body?: unknown; raw?: Blob; contentType?: string } = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  let body: BodyInit | undefined;
  if (opts.raw !== undefined) {
    body = opts.raw;
    headers['Content-Type'] = opts.contentType || opts.raw.type || 'application/octet-stream';
  } else if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(path, { method: opts.method || 'GET', credentials: 'same-origin', headers, body });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Cloud request failed (${res.status})`);
  return data as T;
}

export async function listSessions(): Promise<SessionMeta[]> {
  const st = await getBackendStatus();
  if (st.mode === 'cloud') {
    const r = await cloudJson<{ sessions: SessionMeta[] }>('/api/excalivault/sessions');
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
  if (st.mode === 'cloud') {
    return await cloudJson<SessionBundle>(`/api/excalivault/sessions/${encodeURIComponent(id)}`);
  }
  const db = await openIdb();
  await ensureSeeded(db);
  const row = await idbTx<IdbSessionRow | undefined>(db, 'sessions', 'readonly', (s) => s.get(id));
  if (!row) throw new Error('Session not found.');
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

export async function createSession(title: string): Promise<SessionMeta> {
  const st = await getBackendStatus();
  if (st.mode === 'cloud') {
    const r = await cloudJson<{ session: SessionMeta }>('/api/excalivault/sessions', { method: 'POST', body: { title } });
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
    scene: { elements: [], appState: { viewBackgroundColor: '#07090a', gridSize: 20 } },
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
  if (st.mode === 'cloud') {
    return await cloudJson(`/api/excalivault/sessions/${encodeURIComponent(id)}`, { method: 'PUT', body: patch });
  }
  const db = await openIdb();
  const row = await idbTx<IdbSessionRow | undefined>(db, 'sessions', 'readonly', (s) => s.get(id));
  if (!row) throw new Error('Session not found.');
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
  if (patch.scene !== undefined) row.scene = patch.scene;
  if (patch.files !== undefined) row.files = { ...row.files, ...patch.files };
  row.version += 1;
  row.updatedAt = iso;
  await idbTx(db, 'sessions', 'readwrite', (s) => s.put(row));
  return { version: row.version, title: row.title };
}

export async function removeSession(id: string): Promise<void> {
  const st = await getBackendStatus();
  if (st.mode === 'cloud') {
    await cloudJson(`/api/excalivault/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
    return;
  }
  const db = await openIdb();
  await idbTx(db, 'sessions', 'readwrite', (s) => s.delete(id));
}

/** Saves (or overwrites in-place) the session's PDF + .excalidraw snapshot inside its Vault folder. */
export async function archiveBoardToVault(
  sessionId: string,
  pdfBytes: Uint8Array,
  excalidrawJson: string
): Promise<{ folderId: string; pdfItemId: string }> {
  const st = await getBackendStatus();
  if (st.mode === 'cloud') {
    const r1 = await cloudJson<{ folderId: string; itemId: string }>(
      `/api/excalivault/sessions/${encodeURIComponent(sessionId)}/archive/pdf`,
      { method: 'PUT', raw: new Blob([pdfBytes], { type: 'application/pdf' }), contentType: 'application/pdf' }
    );
    await cloudJson(`/api/excalivault/sessions/${encodeURIComponent(sessionId)}/archive/scene`, {
      method: 'PUT',
      raw: new Blob([excalidrawJson], { type: 'application/json' }),
      contentType: 'application/json',
    });
    return { folderId: r1.folderId, pdfItemId: r1.itemId };
  }

  const db = await openIdb();
  const row = await idbTx<IdbSessionRow | undefined>(db, 'sessions', 'readonly', (s) => s.get(sessionId));
  if (!row) throw new Error('Session not found.');
  const iso = new Date().toISOString();

  // Ensure session folder exists
  const existingFld = await idbTx<IdbVaultRow | undefined>(db, 'vault', 'readonly', (s) => s.get(row.folderId));
  if (!existingFld) {
    await idbTx(db, 'vault', 'readwrite', (s) =>
      s.put({
        id: row.folderId,
        parentId: 'root',
        name: row.title,
        mimeType: 'inode/directory',
        kind: 'folder',
        size: 0,
        sessionId: row.id,
        updatedAt: iso,
      } satisfies IdbVaultRow)
    );
  }

  const pdfId = `pdf-${row.id}`;
  const jsonId = `drw-${row.id}`;
  const pdfBlob = new Blob([pdfBytes], { type: 'application/pdf' });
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

// ---------------- Folder Vault Operations ----------------
export async function listVaultFolder(parentId = 'root'): Promise<{
  trail: { id: string; name: string }[];
  items: VaultItem[];
  totalFiles: number;
}> {
  const st = await getBackendStatus();
  if (st.mode === 'cloud') {
    return await cloudJson(`/api/excalivault/vault?parentId=${encodeURIComponent(parentId)}`);
  }
  const db = await openIdb();
  await ensureSeeded(db);
  const all = await idbTx<IdbVaultRow[]>(db, 'vault', 'readonly', (s) => s.getAll());
  const byId = new Map(all.map((x) => [x.id, x]));

  const trail: { id: string; name: string }[] = [{ id: 'root', name: 'EXCALIVAULT' }];
  if (parentId !== 'root') {
    const chain: { id: string; name: string }[] = [];
    let cur = byId.get(parentId);
    let guard = 0;
    while (cur && guard++ < 12) {
      chain.push({ id: cur.id, name: cur.name });
      cur = cur.parentId !== 'root' ? byId.get(cur.parentId) : undefined;
    }
    chain.reverse();
    trail.push(...chain);
  }

  const items = all
    .filter((x) => x.parentId === parentId)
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
  if (st.mode === 'cloud') {
    const r = await cloudJson<{ item: VaultItem }>('/api/excalivault/vault/folders', {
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
  if (st.mode === 'cloud') {
    const qs = new URLSearchParams({
      parentId,
      name,
      durationMs: String(extra.durationMs || 0),
      sessionId: extra.sessionId || '',
    });
    const r = await cloudJson<{ item: VaultItem }>(`/api/excalivault/vault/upload?${qs.toString()}`, {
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
  if (st.mode === 'cloud') {
    const res = await fetch(`/api/excalivault/vault/files/${encodeURIComponent(itemId)}/content`, {
      credentials: 'same-origin',
    });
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
  if (st.mode === 'cloud') {
    await cloudJson(`/api/excalivault/vault/files/${encodeURIComponent(itemId)}`, {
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

export async function deleteVaultItem(itemId: string): Promise<void> {
  const st = await getBackendStatus();
  if (st.mode === 'cloud') {
    await cloudJson(`/api/excalivault/vault/files/${encodeURIComponent(itemId)}`, { method: 'DELETE' });
    return;
  }
  const db = await openIdb();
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

export async function listSessionRecordings(folderId: string): Promise<VaultItem[]> {
  const { items } = await listVaultFolder(folderId);
  return items.filter((x) => x.kind === 'audio' || x.kind === 'video');
}

export async function exportWorkspaceBackupJson(): Promise<string> {
  const db = await openIdb();
  const sessions = await idbTx<IdbSessionRow[]>(db, 'sessions', 'readonly', (s) => s.getAll());
  return JSON.stringify({ app: 'ExcaliVault', version: 1, exportedAt: new Date().toISOString(), sessions }, null, 2);
}

export async function importWorkspaceBackupJson(rawJson: string): Promise<number> {
  const parsed = JSON.parse(rawJson);
  if (!parsed || !Array.isArray(parsed.sessions)) throw new Error('Invalid ExcaliVault backup JSON.');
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
