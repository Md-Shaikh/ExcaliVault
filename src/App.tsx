import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Excalidraw, exportToBlob, serializeAsJSON } from '@excalidraw/excalidraw';
import { jpegToPdf } from './pdf';
import { colLetters, parseCsv, parseXlsx, SheetTab } from './xlsx';
import { ActiveRecording, canRecordScreen, canRecordVoice, RecKind, startRecording } from './recorder';
import {
  archiveBoardToVault,
  createSession,
  createVaultFolder,
  deleteVaultItem,
  exportWorkspaceBackupJson,
  getBackendStatus,
  getSession,
  getVaultFileBlob,
  importWorkspaceBackupJson,
  listSessionRecordings,
  listSessions,
  listVaultFolder,
  putVaultFile,
  removeSession,
  renameVaultItem,
  saveSession,
  SessionBundle,
  SessionMeta,
  StorageBackendStatus,
  VaultItem,
} from './storage';

type Channel = 'amber' | 'phosphor' | 'ice' | 'blood';
type SaveState = 'idle' | 'dirty' | 'saving' | 'saved' | 'error';

interface PendingRec {
  kind: RecKind;
  blob: Blob;
  mime: string;
  durationMs: number;
  url: string;
}

const CHANNELS: { id: Channel; hex: string; label: string }[] = [
  { id: 'amber', hex: '#e8a33a', label: 'Amber' },
  { id: 'phosphor', hex: '#63e27a', label: 'Phosphor' },
  { id: 'ice', hex: '#7cc7e8', label: 'Ice' },
  { id: 'blood', hex: '#e8574a', label: 'Crimson' },
];

const APPSTATE_KEYS = ['viewBackgroundColor', 'gridSize', 'gridModeEnabled', 'zenModeEnabled', 'currentItemFontFamily'];
const ACTIVE_KEY = 'ev.activeSession';

const sig = (els: readonly any[]) => {
  let v = 0;
  for (const e of els) v += e.version || 0;
  return `${els.length}:${v}`;
};
const fmtDur = (ms = 0) => {
  const s = Math.round(ms / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};
const fmtBytes = (b = 0) => {
  if (b >= 1073741824) return `${(b / 1073741824).toFixed(2)} GB`;
  if (b >= 1048576) return `${(b / 1048576).toFixed(1)} MB`;
  if (b >= 1024) return `${Math.max(1, Math.round(b / 1024))} KB`;
  return `${b} B`;
};
const fmtWhen = (iso: string | null) => {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }).toUpperCase();
};

export default function App() {
  const [tab, setTab] = useState<'canvas' | 'vault'>('canvas');
  const [channel, setChannel] = useState<Channel>(() => (localStorage.getItem('ev.channel') as Channel) || 'amber');
  const [backend, setBackend] = useState<StorageBackendStatus>({ mode: 'local', driveConfigured: false, driveConnected: false, driveEmail: null });

  // Canvas state
  const [sessions, setSessions] = useState<SessionMeta[]>([]);
  const [activeId, setActiveId] = useState<string | null>(() => localStorage.getItem(ACTIVE_KEY));
  const [loaded, setLoaded] = useState<SessionBundle | null>(null);
  const [loadingCanvas, setLoadingCanvas] = useState(false);
  const [saveState, setSaveState] = useState<SaveState>('idle');
  const [title, setTitle] = useState('');
  const [query, setQuery] = useState('');
  const [showSide, setShowSide] = useState(() => window.innerWidth > 900);
  const [busyMsg, setBusyMsg] = useState('');
  const [toast, setToast] = useState<{ kind: 'ok' | 'err'; text: string; folderId?: string } | null>(null);

  // Media recording state
  const [recordings, setRecordings] = useState<VaultItem[]>([]);
  const [recUrls, setRecUrls] = useState<Record<string, string>>({});
  const [showMedia, setShowMedia] = useState(false);
  const [rec, setRec] = useState<ActiveRecording | null>(null);
  const [recTick, setRecTick] = useState(0);
  const [withMic, setWithMic] = useState(true);
  const [pending, setPending] = useState<PendingRec | null>(null);
  const [recLabel, setRecLabel] = useState('');

  // Folder Vault state
  const [vaultFolderId, setVaultFolderId] = useState<string>('root');
  const [vaultTrail, setVaultTrail] = useState<{ id: string; name: string }[]>([{ id: 'root', name: 'EXCALIVAULT' }]);
  const [vaultItems, setVaultItems] = useState<VaultItem[]>([]);
  const [totalVaultFiles, setTotalVaultFiles] = useState(0);
  const [vaultSearch, setVaultSearch] = useState('');
  const [selectedFile, setSelectedFile] = useState<VaultItem | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewText, setPreviewText] = useState<string | null>(null);
  const [previewSheets, setPreviewSheets] = useState<SheetTab[] | null>(null);
  const [activeSheetIdx, setActiveSheetIdx] = useState(0);
  const [dragOver, setDragOver] = useState(false);
  const [promptModal, setPromptModal] = useState<{ mode: 'mkdir' | 'rename'; target?: VaultItem; value: string } | null>(null);

  const exApi = useRef<any>(null);
  const savedSig = useRef('');
  const saveTimer = useRef<number | undefined>(undefined);
  const activeRef = useRef<string | null>(null);
  const uploadInputRef = useRef<HTMLInputElement | null>(null);
  const importInputRef = useRef<HTMLInputElement | null>(null);
  activeRef.current = activeId;

  useEffect(() => {
    document.documentElement.dataset.ch = channel;
    localStorage.setItem('ev.channel', channel);
  }, [channel]);

  const refreshVault = useCallback(async (folderId = vaultFolderId) => {
    const res = await listVaultFolder(folderId);
    setVaultFolderId(folderId);
    setVaultTrail(res.trail);
    setVaultItems(res.items);
    setTotalVaultFiles(res.totalFiles);
  }, [vaultFolderId]);

  const refreshSessionMedia = useCallback(async (folderId: string) => {
    const list = await listSessionRecordings(folderId);
    setRecordings(list);
  }, []);

  const openSessionById = useCallback(async (id: string) => {
    setLoadingCanvas(true);
    try {
      const b = await getSession(id);
      savedSig.current = sig(b.scene.elements || []);
      setLoaded(b);
      setTitle(b.session.title);
      setActiveId(id);
      setSaveState('saved');
      localStorage.setItem(ACTIVE_KEY, id);
      await refreshSessionMedia(b.session.folderId);
      if (window.innerWidth <= 900) setShowSide(false);
    } catch (e: any) {
      setToast({ kind: 'err', text: e?.message || 'Failed to open session.' });
    } finally {
      setLoadingCanvas(false);
    }
  }, [refreshSessionMedia]);

  const handleNewSession = useCallback(async () => {
    const now = new Date();
    const name = `Board ${now.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' })} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    const meta = await createSession(name);
    setSessions((prev) => [meta, ...prev]);
    await openSessionById(meta.id);
    await refreshVault('root');
  }, [openSessionById, refreshVault]);

  useEffect(() => {
    (async () => {
      const st = await getBackendStatus();
      setBackend(st);
      const list = await listSessions();
      setSessions(list);
      const initial = activeId && list.some((s) => s.id === activeId) ? activeId : list[0]?.id;
      if (initial) await openSessionById(initial);
      else await handleNewSession();
      await refreshVault('root');
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Load object URLs lazily when media drawer opens
  useEffect(() => {
    if (!showMedia) return;
    let cancelled = false;
    (async () => {
      for (const item of recordings) {
        if (recUrls[item.id]) continue;
        try {
          const blob = await getVaultFileBlob(item.id);
          if (cancelled) return;
          const url = URL.createObjectURL(blob);
          setRecUrls((prev) => ({ ...prev, [item.id]: url }));
        } catch {
          /* ignore */
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [showMedia, recordings, recUrls]);

  // ---------- Auto-Save Canvas ----------
  const flushSave = useCallback(async () => {
    window.clearTimeout(saveTimer.current);
    const sid = activeRef.current;
    const ex = exApi.current;
    if (!sid || !ex) return;
    const elements = ex.getSceneElements();
    const s = sig(elements);
    const files = ex.getFiles() || {};
    if (s === savedSig.current && Object.keys(files).length === Object.keys(loaded?.files || {}).length) return;
    setSaveState('saving');
    try {
      const st = ex.getAppState();
      const appState: Record<string, unknown> = {};
      for (const k of APPSTATE_KEYS) appState[k] = st[k];
      const res = await saveSession(sid, { scene: { elements, appState }, files });
      savedSig.current = s;
      setSaveState('saved');
      setSessions((list) =>
        list.map((x) => (x.id === sid ? { ...x, version: res.version, updatedAt: new Date().toISOString() } : x))
      );
    } catch (e: any) {
      setSaveState('error');
      setToast({ kind: 'err', text: e?.message || 'Save failed.' });
    }
  }, [loaded]);

  const onCanvasChange = useCallback(
    (elements: readonly any[]) => {
      const s = sig(elements);
      if (s === savedSig.current) return;
      setSaveState('dirty');
      window.clearTimeout(saveTimer.current);
      saveTimer.current = window.setTimeout(() => void flushSave(), 1100);
    },
    [flushSave]
  );

  const commitTitle = useCallback(async () => {
    const sid = activeRef.current;
    const clean = title.trim();
    if (!sid || !clean || clean === loaded?.session.title) return;
    const res = await saveSession(sid, { title: clean });
    setLoaded((l) => (l ? { ...l, session: { ...l.session, title: res.title } } : l));
    setSessions((list) => list.map((x) => (x.id === sid ? { ...x, title: res.title } : x)));
    await refreshVault(vaultFolderId);
  }, [title, loaded, refreshVault, vaultFolderId]);

  const handleDeleteSession = useCallback(
    async (id: string) => {
      const target = sessions.find((s) => s.id === id);
      if (!target) return;
      if (!confirm(`Delete board "${target.title}"? (Archived PDFs & recordings in the Folder Vault remain intact.)`)) return;
      await removeSession(id);
      const rest = sessions.filter((s) => s.id !== id);
      setSessions(rest);
      if (id === activeId) {
        if (rest[0]) await openSessionById(rest[0].id);
        else await handleNewSession();
      }
    },
    [sessions, activeId, openSessionById, handleNewSession]
  );

  // ---------- PDF Generation & Vault Archive ----------
  const renderPdfBytes = useCallback(async (): Promise<{ pdf: Uint8Array; json: string } | null> => {
    const ex = exApi.current;
    if (!ex) return null;
    const elements = ex.getSceneElements();
    if (!elements.length) {
      setToast({ kind: 'err', text: 'Canvas is empty — sketch something first.' });
      return null;
    }
    await flushSave();
    const appState = ex.getAppState();
    const files = ex.getFiles();
    let dims = { w: 0, h: 0, scale: 1 };
    const blob: Blob = await exportToBlob({
      elements,
      files,
      mimeType: 'image/jpeg',
      quality: 0.92,
      appState: { ...appState, exportBackground: true, exportWithDarkMode: false, viewBackgroundColor: '#ffffff' },
      exportPadding: 32,
      getDimensions: (width: number, height: number) => {
        const scale = Math.max(1, Math.min(3, 6500 / Math.max(width, height)));
        dims = { w: Math.round(width * scale), h: Math.round(height * scale), scale };
        return { width: dims.w, height: dims.h, scale };
      },
    } as any);
    const jpeg = new Uint8Array(await blob.arrayBuffer());
    if (!dims.w) {
      const bmp = await createImageBitmap(blob);
      dims = { w: bmp.width, h: bmp.height, scale: 1 };
    }
    const pdf = jpegToPdf(jpeg, dims.w, dims.h, (dims.w / dims.scale) * 0.75, (dims.h / dims.scale) * 0.75);
    const json = serializeAsJSON(elements, appState, files, 'local');
    return { pdf, json };
  }, [flushSave]);

  const handleArchiveToVault = useCallback(async () => {
    const sid = activeRef.current;
    if (!sid) return;
    try {
      setBusyMsg('ARCHIVING PDF…');
      const out = await renderPdfBytes();
      if (!out) return;
      const res = await archiveBoardToVault(sid, out.pdf, out.json);
      const nowIso = new Date().toISOString();
      setSessions((list) => list.map((x) => (x.id === sid ? { ...x, vaultSavedAt: nowIso } : x)));
      await refreshVault(vaultFolderId);
      setToast({
        kind: 'ok',
        text: `Archived ${title || 'Board'}.pdf + editable .excalidraw to Folder Vault (overwrites cleanly, zero duplicates).`,
        folderId: res.folderId,
      });
    } catch (e: any) {
      setToast({ kind: 'err', text: e?.message || 'PDF archive failed.' });
    } finally {
      setBusyMsg('');
    }
  }, [renderPdfBytes, title, refreshVault, vaultFolderId]);

  const handleDirectDownloadPdf = useCallback(async () => {
    try {
      setBusyMsg('EXPORTING PDF…');
      const out = await renderPdfBytes();
      if (!out) return;
      const url = URL.createObjectURL(new Blob([out.pdf], { type: 'application/pdf' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `${(title || 'board').trim()}.pdf`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
    } catch (e: any) {
      setToast({ kind: 'err', text: e?.message || 'PDF export failed.' });
    } finally {
      setBusyMsg('');
    }
  }, [renderPdfBytes, title]);

  // ---------- Voice & Screen Narration ----------
  useEffect(() => {
    if (!rec) return;
    const t = window.setInterval(() => setRecTick((x) => x + 1), 500);
    return () => window.clearInterval(t);
  }, [rec]);

  const beginRecording = useCallback(
    async (kind: RecKind) => {
      if (rec || pending) return;
      try {
        const r = await startRecording(kind, withMic);
        setRec(r);
        r.done
          .then((res) => {
            setRec(null);
            if (!res.blob.size) return;
            setRecLabel('');
            setPending({ kind, blob: res.blob, mime: res.mime, durationMs: res.durationMs, url: URL.createObjectURL(res.blob) });
          })
          .catch((e) => {
            setRec(null);
            setToast({ kind: 'err', text: e?.message || 'Recording failed.' });
          });
      } catch (e: any) {
        setToast({
          kind: 'err',
          text: e?.name === 'NotAllowedError' ? 'Microphone or screen permission was declined.' : e?.message || 'Could not start capture.',
        });
      }
    },
    [rec, pending, withMic]
  );

  const savePendingRecording = useCallback(async () => {
    if (!pending || !loaded) return;
    const ext = pending.mime.includes('mp4') ? (pending.kind === 'voice' ? 'm4a' : 'mp4') : 'webm';
    const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ').replace(':', '-');
    const clean = recLabel.trim();
    const fname = `${pending.kind === 'voice' ? 'Voice' : 'Screen'} ${stamp}${clean ? ' - ' + clean : ''}.${ext}`;
    await putVaultFile(loaded.session.folderId, fname, pending.blob, {
      durationMs: pending.durationMs,
      sessionId: loaded.session.id,
    });
    URL.revokeObjectURL(pending.url);
    setPending(null);
    await refreshSessionMedia(loaded.session.folderId);
    await refreshVault(vaultFolderId);
    setSessions((list) =>
      list.map((s) => (s.id === loaded.session.id ? { ...s, mediaCount: (s.mediaCount || 0) + 1 } : s))
    );
    setShowMedia(true);
  }, [pending, loaded, recLabel, refreshSessionMedia, refreshVault, vaultFolderId]);

  // ---------- Folder Vault Preview & Upload ----------
  const openVaultAt = useCallback(
    async (folderId: string) => {
      setSelectedFile(null);
      await refreshVault(folderId);
      setTab('vault');
    },
    [refreshVault]
  );

  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  const handleSelectVaultItem = useCallback(
    async (item: VaultItem) => {
      if (item.kind === 'folder') {
        setSelectedFile(null);
        setVaultSearch('');
        await refreshVault(item.id);
        return;
      }
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      setPreviewUrl(null);
      setPreviewText(null);
      setPreviewSheets(null);
      setActiveSheetIdx(0);
      setSelectedFile(item);

      try {
        const blob = await getVaultFileBlob(item.id);
        if (item.kind === 'pdf' || item.kind === 'image' || item.kind === 'audio' || item.kind === 'video') {
          setPreviewUrl(URL.createObjectURL(blob));
        } else if (item.kind === 'sheet') {
          if (item.name.toLowerCase().endsWith('.xlsx')) {
            setPreviewSheets(await parseXlsx(await blob.arrayBuffer()));
          } else {
            setPreviewSheets(parseCsv(await blob.text()));
          }
        } else if (item.kind === 'text' || item.kind === 'excalidraw') {
          setPreviewText((await blob.text()).slice(0, 120000));
        }
      } catch (e: any) {
        setPreviewText(`Preview error: ${e?.message || 'Unable to read file.'}`);
      }
    },
    [previewUrl, refreshVault]
  );

  const handleDownloadVaultItem = useCallback(async (item: VaultItem) => {
    const blob = await getVaultFileBlob(item.id);
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = item.name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }, []);

  const handleUploadVaultFiles = useCallback(
    async (files: File[]) => {
      for (const f of files) {
        await putVaultFile(vaultFolderId, f.name, f);
      }
      await refreshVault(vaultFolderId);
      setToast({ kind: 'ok', text: `Uploaded ${files.length} file${files.length > 1 ? 's' : ''} into Folder Vault.` });
    },
    [vaultFolderId, refreshVault]
  );

  const handleLoadExcalidrawFileIntoCanvas = useCallback(
    async (item: VaultItem) => {
      const blob = await getVaultFileBlob(item.id);
      const parsed = JSON.parse(await blob.text());
      const baseName = item.name.replace(/\.excalidraw$/i, '') || 'Imported Board';
      const existing = item.sessionId ? sessions.find((s) => s.id === item.sessionId) : undefined;
      if (existing) {
        await openSessionById(existing.id);
        setTab('canvas');
        return;
      }
      const created = await createSession(baseName);
      await saveSession(created.id, {
        scene: { elements: Array.isArray(parsed.elements) ? parsed.elements : [], appState: parsed.appState || {} },
        files: parsed.files || {},
      });
      const list = await listSessions();
      setSessions(list);
      await openSessionById(created.id);
      setTab('canvas');
    },
    [sessions, openSessionById]
  );

  const handleBackupExport = useCallback(async () => {
    const json = await exportWorkspaceBackupJson();
    const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `excalivault-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }, []);

  const filteredSessions = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? sessions.filter((s) => s.title.toLowerCase().includes(q)) : sessions;
  }, [sessions, query]);

  const filteredVaultItems = useMemo(() => {
    const q = vaultSearch.trim().toLowerCase();
    return q ? vaultItems.filter((i) => i.name.toLowerCase().includes(q)) : vaultItems;
  }, [vaultItems, vaultSearch]);

  const initialData = useMemo(() => {
    if (!loaded) return null;
    return {
      elements: loaded.scene.elements || [],
      appState: { ...(loaded.scene.appState || {}), theme: 'dark' as const },
      files: loaded.files || {},
      scrollToContent: true,
    };
  }, [loaded]);

  const saveLabel: Record<SaveState, string> = {
    idle: 'READY',
    dirty: 'UNSAVED…',
    saving: 'SAVING…',
    saved: backend.mode === 'cloud' ? 'SYNCED · CLOUD' : 'SAVED · LOCAL VAULT',
    error: 'SAVE ERROR',
  };
  void recTick;

  return (
    <div className="ev-root">
      {/* Top Global Navigation Bar */}
      <header className="ev-top">
        <div className="ev-brand">
          <div className="mark">EV</div>
          <div>
            <div className="nm">EXCALIVAULT</div>
            <div className="sub">
              {backend.mode === 'cloud' ? 'CLOUD D1 + GOOGLE DRIVE' : 'LOCAL INDEXEDDB WAR-ROOM'}
            </div>
          </div>
        </div>

        <nav className="ev-nav">
          <button type="button" className={tab === 'canvas' ? 'on' : ''} onClick={() => setTab('canvas')}>
            ✎ CANVAS ({sessions.length})
          </button>
          <button type="button" className={tab === 'vault' ? 'on' : ''} onClick={() => void openVaultAt(vaultFolderId)}>
            ▣ FOLDER VAULT ({totalVaultFiles})
          </button>
        </nav>

        <div className="ev-top-right">
          <div className="ev-swatches" title="Switch accent channel">
            {CHANNELS.map((c) => (
              <button
                key={c.id}
                type="button"
                className={channel === c.id ? 'on' : ''}
                style={{ background: c.hex }}
                title={c.label}
                onClick={() => setChannel(c.id)}
              />
            ))}
          </div>
          {backend.mode === 'local' && (
            <>
              <button type="button" className="mini" onClick={() => void handleBackupExport()} title="Export all boards as JSON">
                ⬇ BACKUP
              </button>
              <button type="button" className="mini" onClick={() => importInputRef.current?.click()} title="Import backup JSON">
                ⬆ IMPORT
              </button>
              <input
                ref={importInputRef}
                type="file"
                accept=".json,application/json"
                style={{ display: 'none' }}
                onChange={async (e) => {
                  const f = e.target.files?.[0];
                  if (!f) return;
                  try {
                    const n = await importWorkspaceBackupJson(await f.text());
                    const list = await listSessions();
                    setSessions(list);
                    if (list[0]) await openSessionById(list[0].id);
                    await refreshVault('root');
                    setToast({ kind: 'ok', text: `Imported ${n} board(s) into ExcaliVault.` });
                  } catch (err: any) {
                    setToast({ kind: 'err', text: err?.message || 'Import failed.' });
                  }
                  e.target.value = '';
                }}
              />
            </>
          )}
          {backend.mode === 'cloud' && !backend.driveConnected && backend.driveConfigured && (
            <a className="btn" href="/api/excalivault/drive/auth/start">CONNECT DRIVE ▸</a>
          )}
        </div>
      </header>

      {toast && (
        <div className={`ev-toast ${toast.kind}`}>
          <span>{toast.kind === 'err' ? '▲ ' : '◆ '}{toast.text}</span>
          <div className="acts">
            {toast.folderId && (
              <button type="button" className="mini" onClick={() => { const f = toast.folderId!; setToast(null); void openVaultAt(f); }}>
                ▣ OPEN IN VAULT ▸
              </button>
            )}
            <button type="button" className="mini" onClick={() => setToast(null)}>DISMISS</button>
          </div>
        </div>
      )}

      {/* ================= VIEW 1: EXCALIDRAW CANVAS WAR-ROOM ================= */}
      {tab === 'canvas' && (
        <div className={`ev-shell ${showSide ? 'side-open' : ''}`}>
          <aside className="ev-side">
            <div className="ev-side-head">
              <span className="lbl">// BOARDS</span>
              <button className="mini" type="button" onClick={() => void handleNewSession()}>+ NEW</button>
            </div>
            <input
              className="ev-search"
              placeholder="Search boards…"
              value={query}
              maxLength={80}
              onChange={(e) => setQuery(e.target.value)}
            />
            <ul className="ev-list">
              {filteredSessions.map((s) => (
                <li key={s.id} className={s.id === activeId ? 'on' : ''}>
                  <button
                    type="button"
                    className="pick"
                    onClick={() => s.id !== activeId && void (async () => { await flushSave(); await openSessionById(s.id); })()}
                  >
                    <span className="t">{s.title}</span>
                    <span className="m">
                      {fmtWhen(s.updatedAt)}
                      {s.vaultSavedAt ? ' · ◆ PDF' : ''}
                      {s.mediaCount ? ` · ${s.mediaCount} REC` : ''}
                    </span>
                  </button>
                  <button type="button" className="x" title="Delete board" onClick={() => void handleDeleteSession(s.id)}>✕</button>
                </li>
              ))}
              {!filteredSessions.length && <li className="empty">NO BOARDS FOUND</li>}
            </ul>
            <div className="ev-side-foot">
              {loaded && (
                <button type="button" className="vault-jump" onClick={() => void openVaultAt(loaded.session.folderId)}>
                  ▣ OPEN SESSION FOLDER ▸
                </button>
              )}
            </div>
          </aside>

          <main className="ev-main">
            <div className="ev-bar">
              <button className="mini" type="button" onClick={() => setShowSide((v) => !v)} title="Toggle boards sidebar">☰</button>
              <input
                className="ev-title"
                value={title}
                maxLength={100}
                onChange={(e) => setTitle(e.target.value)}
                onBlur={() => void commitTitle()}
                onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
                placeholder="Board title…"
              />
              <span className={`ev-state s-${saveState}`}>{saveLabel[saveState]}</span>
              <div className="ev-acts">
                {rec ? (
                  <button type="button" className="btn rec" onClick={() => rec.stop()}>
                    ■ STOP {rec.kind === 'voice' ? 'VOICE' : 'SCREEN'} · {fmtDur(Date.now() - rec.startedAt)}
                  </button>
                ) : (
                  <>
                    {canRecordVoice() && (
                      <button type="button" className="mini" onClick={() => void beginRecording('voice')} title="Record voice note into session folder">
                        🎙 VOICE
                      </button>
                    )}
                    {canRecordScreen() && (
                      <>
                        <button type="button" className="mini" onClick={() => void beginRecording('screen')} title="Record screen walkthrough">
                          🖥 SCREEN
                        </button>
                        <label className="mic-tog" title="Mix microphone voiceover into screen capture">
                          <input type="checkbox" checked={withMic} onChange={(e) => setWithMic(e.target.checked)} /> MIC
                        </label>
                      </>
                    )}
                  </>
                )}
                <button type="button" className={`mini ${showMedia ? 'on' : ''}`} onClick={() => setShowMedia((v) => !v)}>
                  ▤ NOTES{recordings.length ? ` (${recordings.length})` : ''}
                </button>
                <button type="button" className="mini" disabled={!!busyMsg} onClick={() => void handleDirectDownloadPdf()} title="Download PDF directly">
                  ⬇ PDF
                </button>
                <button type="button" className="btn" disabled={!!busyMsg} onClick={() => void handleArchiveToVault()}>
                  {busyMsg || 'SAVE PDF TO VAULT ▸'}
                </button>
              </div>
            </div>

            {pending && (
              <div className="ev-review">
                <span className="lbl">
                  {pending.kind === 'voice' ? '🎙 VOICE NOTE' : '🖥 SCREEN CAPTURE'} · {fmtDur(pending.durationMs)} · {fmtBytes(pending.blob.size)}
                </span>
                {pending.kind === 'voice' ? <audio controls src={pending.url} /> : <video controls src={pending.url} />}
                <input
                  placeholder="Optional note title…"
                  maxLength={80}
                  value={recLabel}
                  onChange={(e) => setRecLabel(e.target.value)}
                />
                <button type="button" className="btn" onClick={() => void savePendingRecording()}>SAVE TO VAULT ▸</button>
                <button
                  type="button"
                  className="mini"
                  onClick={() => {
                    URL.revokeObjectURL(pending.url);
                    setPending(null);
                  }}
                >
                  DISCARD
                </button>
              </div>
            )}

            <div className="ev-canvas">
              {loadingCanvas && <div className="ev-veil">LOADING BOARD…</div>}
              {initialData && (
                <Excalidraw
                  key={loaded!.session.id}
                  excalidrawAPI={(a: any) => (exApi.current = a)}
                  initialData={initialData as any}
                  theme="dark"
                  onChange={onCanvasChange}
                  UIOptions={{
                    canvasActions: { loadScene: false, saveToActiveFile: false, toggleTheme: false, export: { saveFileToDisk: true } },
                  }}
                />
              )}
            </div>

            {showMedia && (
              <aside className="ev-media">
                <div className="ev-side-head">
                  <span className="lbl">// BOARD RECORDINGS</span>
                  <button className="mini" type="button" onClick={() => setShowMedia(false)}>✕</button>
                </div>
                <div className="ev-media-list">
                  {!recordings.length && (
                    <div className="empty">No voice or screen notes yet. Click 🎙 VOICE or 🖥 SCREEN while explaining your diagram.</div>
                  )}
                  {recordings.map((m) => (
                    <div className="ev-media-item" key={m.id}>
                      <div className="h">
                        <b>{m.kind === 'audio' ? '🎙' : '🖥'} {m.name}</b>
                        <span>{m.durationMs ? `${fmtDur(m.durationMs)} · ` : ''}{fmtBytes(m.size)}</span>
                      </div>
                      {recUrls[m.id] && (m.kind === 'audio' ? <audio controls src={recUrls[m.id]} /> : <video controls src={recUrls[m.id]} />)}
                      <div className="a">
                        <button type="button" className="mini" onClick={() => void handleDownloadVaultItem(m)}>⬇ DOWNLOAD</button>
                        <button
                          type="button"
                          className="mini del"
                          onClick={async () => {
                            if (!confirm(`Delete "${m.name}"?`)) return;
                            await deleteVaultItem(m.id);
                            if (loaded) await refreshSessionMedia(loaded.session.folderId);
                            await refreshVault(vaultFolderId);
                          }}
                        >
                          DELETE
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </aside>
            )}
          </main>
        </div>
      )}

      {/* ================= VIEW 2: INTEGRATED FOLDER VAULT ================= */}
      {tab === 'vault' && (
        <div
          className={`ev-vault ${dragOver ? 'drag' : ''}`}
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            if (e.dataTransfer.files?.length) void handleUploadVaultFiles(Array.from(e.dataTransfer.files));
          }}
        >
          <div className="ev-vbar">
            <div className="ev-crumbs">
              {vaultTrail.map((c, idx) => (
                <span key={c.id}>
                  {idx > 0 && <i className="sep">▸</i>}
                  <button
                    type="button"
                    className={idx === vaultTrail.length - 1 ? 'cur' : ''}
                    onClick={() => void openVaultAt(c.id)}
                  >
                    {c.name}
                  </button>
                </span>
              ))}
            </div>
            <div className="ev-vtools">
              <input
                className="ev-search inline"
                placeholder="Filter folder…"
                value={vaultSearch}
                onChange={(e) => setVaultSearch(e.target.value)}
              />
              <button type="button" className="mini" onClick={() => uploadInputRef.current?.click()}>+ UPLOAD FILES</button>
              <button type="button" className="mini" onClick={() => setPromptModal({ mode: 'mkdir', value: '' })}>+ NEW FOLDER</button>
              <input
                ref={uploadInputRef}
                type="file"
                multiple
                style={{ display: 'none' }}
                onChange={(e) => {
                  if (e.target.files?.length) void handleUploadVaultFiles(Array.from(e.target.files));
                  e.target.value = '';
                }}
              />
            </div>
          </div>

          <div className={`ev-vbody ${selectedFile ? '' : 'no-prev'}`}>
            <div className="ev-vlist">
              <table>
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Size</th>
                    <th>Updated</th>
                    <th style={{ textAlign: 'right' }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredVaultItems.map((it) => (
                    <tr
                      key={it.id}
                      className={selectedFile?.id === it.id ? 'on' : ''}
                      onClick={() => void handleSelectVaultItem(it)}
                    >
                      <td>
                        <div className="vname">
                          <span className={`vtag ${it.kind}`}>{it.kind === 'folder' ? 'DIR' : it.kind === 'excalidraw' ? 'DRW' : it.kind.toUpperCase()}</span>
                          <span className="fn">{it.name}</span>
                        </div>
                      </td>
                      <td className="vmeta">{it.kind === 'folder' ? '—' : fmtBytes(it.size)}</td>
                      <td className="vmeta">{fmtWhen(it.updatedAt)}</td>
                      <td>
                        <div className="vacts" onClick={(e) => e.stopPropagation()}>
                          {it.kind !== 'folder' && (
                            <button type="button" className="mini" onClick={() => void handleDownloadVaultItem(it)} title="Download">⬇</button>
                          )}
                          <button type="button" className="mini" onClick={() => setPromptModal({ mode: 'rename', target: it, value: it.name })} title="Rename">✎</button>
                          <button
                            type="button"
                            className="mini del"
                            onClick={async () => {
                              if (!confirm(`Delete "${it.name}" from Vault?`)) return;
                              await deleteVaultItem(it.id);
                              if (selectedFile?.id === it.id) setSelectedFile(null);
                              await refreshVault(vaultFolderId);
                            }}
                            title="Delete"
                          >
                            ✕
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                  {!filteredVaultItems.length && (
                    <tr>
                      <td colSpan={4} className="empty-row">
                        FOLDER EMPTY — DROP PDF, EXCEL (.XLSX / .CSV), MEDIA OR FILES HERE, OR SAVE A BOARD FROM CANVAS.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>

            {selectedFile && (
              <div className="ev-vprev">
                <div className="ev-vprev-head">
                  <b>{selectedFile.name}</b>
                  <div className="vacts">
                    {selectedFile.kind === 'excalidraw' && (
                      <button type="button" className="btn" onClick={() => void handleLoadExcalidrawFileIntoCanvas(selectedFile)}>
                        OPEN IN CANVAS ▸
                      </button>
                    )}
                    <button type="button" className="mini" onClick={() => void handleDownloadVaultItem(selectedFile)}>⬇ DOWNLOAD</button>
                    <button type="button" className="mini" onClick={() => setSelectedFile(null)}>✕ CLOSE</button>
                  </div>
                </div>

                <div className="ev-vprev-stage">
                  {selectedFile.kind === 'pdf' && previewUrl && <iframe title={selectedFile.name} src={previewUrl} className="pdf-frame" />}
                  {selectedFile.kind === 'image' && previewUrl && (
                    <div className="center-stage"><img src={previewUrl} alt={selectedFile.name} /></div>
                  )}
                  {selectedFile.kind === 'audio' && previewUrl && (
                    <div className="center-stage"><audio controls autoPlay src={previewUrl} /></div>
                  )}
                  {selectedFile.kind === 'video' && previewUrl && (
                    <div className="center-stage"><video controls autoPlay src={previewUrl} /></div>
                  )}
                  {selectedFile.kind === 'sheet' && previewSheets && (
                    <div className="sheet-stage">
                      {previewSheets.length > 1 && (
                        <div className="sheet-tabs">
                          {previewSheets.map((s, idx) => (
                            <button
                              key={s.name}
                              type="button"
                              className={`mini ${idx === activeSheetIdx ? 'on' : ''}`}
                              onClick={() => setActiveSheetIdx(idx)}
                            >
                              {s.name}
                            </button>
                          ))}
                        </div>
                      )}
                      <div className="sheet-scroll">
                        <table className="sheet-tbl">
                          <thead>
                            <tr>
                              <th>#</th>
                              {Array.from({
                                length: Math.max(1, ...((previewSheets[activeSheetIdx]?.rows || []).map((r) => r.length))),
                              }).map((_, ci) => (
                                <th key={ci}>{colLetters(ci)}</th>
                              ))}
                            </tr>
                          </thead>
                          <tbody>
                            {(previewSheets[activeSheetIdx]?.rows || []).map((r, ri) => (
                              <tr key={ri}>
                                <td className="rn">{ri + 1}</td>
                                {r.map((cell, ci) => (
                                  <td key={ci} title={cell}>{cell}</td>
                                ))}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}
                  {(selectedFile.kind === 'text' || selectedFile.kind === 'excalidraw') && previewText !== null && (
                    <pre className="text-pre">{previewText}</pre>
                  )}
                  {selectedFile.kind === 'file' && (
                    <div className="center-stage">
                      <span className="lbl">{selectedFile.mimeType} · {fmtBytes(selectedFile.size)}</span>
                      <button type="button" className="btn" onClick={() => void handleDownloadVaultItem(selectedFile)}>
                        ⬇ DOWNLOAD FILE
                      </button>
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Modal for New Folder / Rename */}
      {promptModal && (
        <div className="ev-modal" onClick={() => setPromptModal(null)}>
          <form
            className="ev-modal-box"
            onClick={(e) => e.stopPropagation()}
            onSubmit={async (e) => {
              e.preventDefault();
              const v = promptModal.value.trim();
              if (!v) return;
              if (promptModal.mode === 'mkdir') {
                await createVaultFolder(vaultFolderId, v);
              } else if (promptModal.target) {
                await renameVaultItem(promptModal.target.id, v);
              }
              setPromptModal(null);
              await refreshVault(vaultFolderId);
            }}
          >
            <h3>{promptModal.mode === 'mkdir' ? 'NEW VAULT FOLDER' : 'RENAME ITEM'}</h3>
            <input
              autoFocus
              required
              maxLength={100}
              value={promptModal.value}
              onChange={(e) => setPromptModal({ ...promptModal, value: e.target.value })}
              placeholder="Enter name…"
            />
            <div className="row">
              <button type="button" className="mini" onClick={() => setPromptModal(null)}>CANCEL</button>
              <button type="submit" className="btn">CONFIRM ▸</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
