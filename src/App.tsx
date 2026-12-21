import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Excalidraw, exportToBlob, serializeAsJSON } from '@excalidraw/excalidraw';
import { jpegToPdf } from './pdf';
import { colLetters, parseCsv, parseXlsx, SheetTab } from './xlsx';
import { ActiveRecording, canRecordScreen, canRecordVoice, RecKind, startRecording } from './recorder';
import {
  archiveBoardToVault,
  configureWorkerEndpoint,
  connectDirectGoogleDrive,
  createSession,
  createVaultFolder,
  deleteVaultItem,
  disconnectDirectGoogleDrive,
  disconnectWorkerDrive,
  exportWorkspaceBackupJson,
  getBackendStatus,
  getSavedDriveClientId,
  getSavedWorkerApiKey,
  getSavedWorkerUrl,
  getSession,
  getVaultFileBlob,
  getWorkerOAuthStartUrl,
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
  setPreferredStorageMode,
  StorageBackendStatus,
  syncLocalNotebooksToCloud,
  VaultItem,
  VaultItemKind,
} from './storage';

type ThemeMode = 'light' | 'dark';
type SaveState = 'idle' | 'dirty' | 'saving' | 'saved' | 'error';
type CloudTab = 'gdrive' | 'worker' | 'local';

interface PendingRec {
  kind: RecKind;
  blob: Blob;
  mime: string;
  durationMs: number;
  url: string;
}

const APPSTATE_KEYS = ['viewBackgroundColor', 'gridSize', 'gridModeEnabled', 'zenModeEnabled', 'currentItemFontFamily'];
const ACTIVE_KEY = 'ev.activeNotebook';
const THEME_KEY = 'ev.theme';

const KIND_LABELS: Record<VaultItemKind, string> = {
  folder: 'Folder',
  pdf: 'PDF',
  sheet: 'Sheet',
  excalidraw: 'Canvas',
  image: 'Image',
  audio: 'Audio',
  video: 'Video',
  text: 'Note',
  file: 'File',
};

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
  return d.toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
};

export default function App() {
  const [tab, setTab] = useState<'canvas' | 'vault'>('canvas');
  const [theme, setTheme] = useState<ThemeMode>(() => (localStorage.getItem(THEME_KEY) === 'dark' ? 'dark' : 'light'));
  const [backend, setBackend] = useState<StorageBackendStatus>({
    mode: 'local',
    driveConfigured: false,
    driveConnected: false,
    tokenActive: false,
    driveEmail: null,
    clientId: '',
    workerUrl: '',
    sameOriginWorker: false,
  });

  // Notebook & Canvas state
  const [sessions, setSessions] = useState<SessionMeta[]>([]);
  const [activeId, setActiveId] = useState<string | null>(() => localStorage.getItem(ACTIVE_KEY));
  const [loaded, setLoaded] = useState<SessionBundle | null>(null);
  const [loadingCanvas, setLoadingCanvas] = useState(false);
  const [saveState, setSaveState] = useState<SaveState>('idle');
  const [title, setTitle] = useState('');
  const [query, setQuery] = useState('');
  const [showSpine, setShowSpine] = useState(() => window.innerWidth > 900);
  const [busyMsg, setBusyMsg] = useState('');
  const [toast, setToast] = useState<{ kind: 'ok' | 'err'; text: string; folderId?: string } | null>(null);

  // Voice & Screen clips state
  const [recordings, setRecordings] = useState<VaultItem[]>([]);
  const [recUrls, setRecUrls] = useState<Record<string, string>>({});
  const [showMedia, setShowMedia] = useState(false);
  const [rec, setRec] = useState<ActiveRecording | null>(null);
  const [recTick, setRecTick] = useState(0);
  const [withMic, setWithMic] = useState(true);
  const [pending, setPending] = useState<PendingRec | null>(null);
  const [recLabel, setRecLabel] = useState('');

  // File Vault state
  const [vaultFolderId, setVaultFolderId] = useState<string>('root');
  const [vaultTrail, setVaultTrail] = useState<{ id: string; name: string }[]>([{ id: 'root', name: 'Vault' }]);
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

  // Cloud & Google Drive Setup Modal state
  const [showCloudModal, setShowCloudModal] = useState(false);
  const [cloudTab, setCloudTab] = useState<CloudTab>('gdrive');
  const [clientIdInput, setClientIdInput] = useState(() => getSavedDriveClientId());
  const [workerUrlInput, setWorkerUrlInput] = useState(() => getSavedWorkerUrl());
  const [workerKeyInput, setWorkerKeyInput] = useState(() => getSavedWorkerApiKey());
  const [cloudBusy, setCloudBusy] = useState('');

  const exApi = useRef<any>(null);
  const savedSig = useRef('');
  const saveTimer = useRef<number | undefined>(undefined);
  const activeRef = useRef<string | null>(null);
  const uploadInputRef = useRef<HTMLInputElement | null>(null);
  const importInputRef = useRef<HTMLInputElement | null>(null);
  activeRef.current = activeId;

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem(THEME_KEY, theme);
  }, [theme]);

  const refreshVault = useCallback(
    async (folderId = vaultFolderId) => {
      const res = await listVaultFolder(folderId);
      const actualId = res.trail[res.trail.length - 1]?.id || 'root';
      setVaultFolderId(actualId);
      setVaultTrail(res.trail);
      setVaultItems(res.items);
      setTotalVaultFiles(res.totalFiles);
    },
    [vaultFolderId]
  );

  const refreshSessionMedia = useCallback(async (folderId: string) => {
    const list = await listSessionRecordings(folderId);
    setRecordings(list);
  }, []);

  const openSessionById = useCallback(
    async (id: string) => {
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
        if (window.innerWidth <= 900) setShowSpine(false);
      } catch (e: any) {
        setToast({ kind: 'err', text: e?.message || 'Could not open notebook.' });
      } finally {
        setLoadingCanvas(false);
      }
    },
    [refreshSessionMedia]
  );

  const handleNewSession = useCallback(async () => {
    const now = new Date();
    const name = `Notebook — ${now.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} ${String(
      now.getHours()
    ).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    const bg = theme === 'dark' ? '#1c1f24' : '#ffffff';
    const meta = await createSession(name, bg);
    setSessions((prev) => [meta, ...prev]);
    await openSessionById(meta.id);
    await refreshVault('root');
    setTab('canvas');
  }, [openSessionById, refreshVault, theme]);

  const reloadAllFromActiveBackend = useCallback(async () => {
    const st = await getBackendStatus(true);
    setBackend(st);
    const list = await listSessions();
    setSessions(list);
    const nextId = activeRef.current && list.some((s) => s.id === activeRef.current) ? activeRef.current : list[0]?.id;
    if (nextId) await openSessionById(nextId);
    else await handleNewSession();
    setSelectedFile(null);
    await refreshVault('root');
  }, [openSessionById, handleNewSession, refreshVault]);

  useEffect(() => {
    void reloadAllFromActiveBackend();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Load media object URLs lazily when drawer opens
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
      if (!confirm(`Delete notebook "${target.title}"?`)) return;
      await removeSession(id);
      const rest = sessions.filter((s) => s.id !== id);
      setSessions(rest);
      if (id === activeId) {
        if (rest[0]) await openSessionById(rest[0].id);
        else await handleNewSession();
      }
      await refreshVault('root');
    },
    [sessions, activeId, openSessionById, handleNewSession, refreshVault]
  );

  // ---------- PDF Generation & Vault Snapshot ----------
  const renderPdfBytes = useCallback(async (): Promise<{ pdf: Blob; json: string } | null> => {
    const ex = exApi.current;
    if (!ex) return null;
    const elements = ex.getSceneElements();
    if (!elements.length) {
      setToast({ kind: 'err', text: 'The canvas is blank — draw something before exporting a PDF.' });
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
    const pdfBytes = jpegToPdf(jpeg, dims.w, dims.h, (dims.w / dims.scale) * 0.75, (dims.h / dims.scale) * 0.75);
    const json = serializeAsJSON(elements, appState, files, 'local');
    return { pdf: new Blob([pdfBytes as unknown as BlobPart], { type: 'application/pdf' }), json };
  }, [flushSave]);

  const handleArchiveToVault = useCallback(async () => {
    const sid = activeRef.current;
    if (!sid) return;
    try {
      setBusyMsg('Saving snapshot…');
      const out = await renderPdfBytes();
      if (!out) return;
      const res = await archiveBoardToVault(sid, out.pdf, out.json);
      const nowIso = new Date().toISOString();
      setSessions((list) => list.map((x) => (x.id === sid ? { ...x, vaultSavedAt: nowIso } : x)));
      await refreshVault(vaultFolderId);
      const destLabel = backend.mode === 'gdrive' || backend.mode === 'worker' ? 'Google Drive Vault' : 'Vault folder';
      setToast({
        kind: 'ok',
        text: `Saved "${title || 'Notebook'}.pdf" and editable ".excalidraw" to ${destLabel}.`,
        folderId: res.folderId,
      });
    } catch (e: any) {
      setToast({ kind: 'err', text: e?.message || 'Could not save snapshot.' });
    } finally {
      setBusyMsg('');
    }
  }, [renderPdfBytes, title, refreshVault, vaultFolderId, backend.mode]);

  const handleDirectDownloadPdf = useCallback(async () => {
    try {
      setBusyMsg('Preparing PDF…');
      const out = await renderPdfBytes();
      if (!out) return;
      const url = URL.createObjectURL(out.pdf);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${(title || 'notebook').trim()}.pdf`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
    } catch (e: any) {
      setToast({ kind: 'err', text: e?.message || 'PDF export failed.' });
    } finally {
      setBusyMsg('');
    }
  }, [renderPdfBytes, title]);

  // ---------- Voice & Screen Clips ----------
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
            setToast({ kind: 'err', text: e?.message || 'Recording stopped unexpectedly.' });
          });
      } catch (e: any) {
        setToast({
          kind: 'err',
          text: e?.name === 'NotAllowedError' ? 'Microphone or screen permission was declined.' : e?.message || 'Could not start recording.',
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
    const fname = `${pending.kind === 'voice' ? 'Voice note' : 'Screen clip'} ${stamp}${clean ? ' - ' + clean : ''}.${ext}`;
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

  // ---------- File Vault Operations ----------
  const openVaultAt = useCallback(
    async (folderId: string) => {
      setSelectedFile(null);
      await refreshVault(folderId);
      setTab('vault');
      if (window.innerWidth <= 900) setShowSpine(false);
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
        setPreviewText(`Could not preview file: ${e?.message || 'Read error.'}`);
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
      try {
        for (const f of files) {
          await putVaultFile(vaultFolderId, f.name, f);
        }
        await refreshVault(vaultFolderId);
        setToast({ kind: 'ok', text: `Added ${files.length} file${files.length > 1 ? 's' : ''} to folder.` });
      } catch (e: any) {
        setToast({ kind: 'err', text: e?.message || 'Upload failed.' });
      }
    },
    [vaultFolderId, refreshVault]
  );

  const handleLoadExcalidrawFileIntoCanvas = useCallback(
    async (item: VaultItem) => {
      const blob = await getVaultFileBlob(item.id);
      const parsed = JSON.parse(await blob.text());
      const baseName = item.name.replace(/\.excalidraw$/i, '') || 'Imported notebook';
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

  // ---------- Cloud & Google Drive Modal Handlers ----------
  const openCloudDialog = () => {
    setCloudTab(backend.mode === 'worker' ? 'worker' : 'gdrive');
    setShowCloudModal(true);
  };

  const handleConnectDirectDrive = async (forceConsent = false) => {
    setCloudBusy('Connecting to Google Drive…');
    try {
      await flushSave();
      const res = await connectDirectGoogleDrive(clientIdInput, forceConsent);
      setPreferredStorageMode('gdrive');
      await reloadAllFromActiveBackend();
      setToast({ kind: 'ok', text: `Connected to Google Drive (${res.email}). Files sync inside your "ExcaliVault" Drive folder.` });
      setShowCloudModal(false);
    } catch (e: any) {
      setToast({ kind: 'err', text: e?.message || 'Google Drive connection failed.' });
    } finally {
      setCloudBusy('');
    }
  };

  const handleDisconnectDirectDrive = async () => {
    disconnectDirectGoogleDrive();
    setPreferredStorageMode('local');
    await reloadAllFromActiveBackend();
    setToast({ kind: 'ok', text: 'Switched back to local browser storage.' });
  };

  const handleConnectWorker = async () => {
    setCloudBusy('Checking Cloudflare Worker…');
    try {
      await flushSave();
      configureWorkerEndpoint(workerUrlInput, workerKeyInput);
      setPreferredStorageMode('worker');
      const st = await getBackendStatus(true);
      if (st.mode !== 'worker') {
        setPreferredStorageMode('local');
        throw new Error('Could not reach /api/excalivault/status on that Worker URL. Check CORS ALLOWED_ORIGIN and URL.');
      }
      await reloadAllFromActiveBackend();
      setToast({
        kind: 'ok',
        text: st.driveConnected
          ? `Connected to Cloud Worker (${st.driveEmail || 'Google Drive linked'}).`
          : 'Connected to Cloud Worker. Click "Authorize Google Drive on Worker" to link your Drive folder.',
      });
    } catch (e: any) {
      setToast({ kind: 'err', text: e?.message || 'Worker connection failed.' });
    } finally {
      setCloudBusy('');
    }
  };

  const handleSyncLocalToCloud = async () => {
    setCloudBusy('Copying local notebooks to Google Drive…');
    try {
      const count = await syncLocalNotebooksToCloud();
      await reloadAllFromActiveBackend();
      setToast({ kind: 'ok', text: `Copied ${count} local notebook${count === 1 ? '' : 's'} into your connected cloud vault.` });
    } catch (e: any) {
      setToast({ kind: 'err', text: e?.message || 'Could not copy local notebooks.' });
    } finally {
      setCloudBusy('');
    }
  };

  const handleBackupExport = useCallback(async () => {
    const json = await exportWorkspaceBackupJson();
    const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `excalivault-notebooks-${new Date().toISOString().slice(0, 10)}.json`;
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
    const defaultBg = theme === 'dark' ? '#1c1f24' : '#ffffff';
    const rawBg = (loaded.scene.appState as any)?.viewBackgroundColor;
    const bg =
      !rawBg || rawBg === '#07090a' || rawBg === '#ffffff' || rawBg === '#1c1f24' ? defaultBg : rawBg;
    return {
      elements: loaded.scene.elements || [],
      appState: { ...(loaded.scene.appState || {}), viewBackgroundColor: bg, theme },
      files: loaded.files || {},
      scrollToContent: true,
    };
  }, [loaded, theme]);

  const cloudSummary = useMemo(() => {
    if (backend.mode === 'gdrive') {
      return {
        dot: 'ok',
        label: 'Google Drive',
        sub: backend.driveEmail || 'Synced to ExcaliVault folder',
      };
    }
    if (backend.mode === 'worker') {
      return {
        dot: backend.driveConnected ? 'ok' : 'warn',
        label: backend.driveConnected ? 'Cloud Worker + Drive' : 'Cloud Worker (D1)',
        sub: backend.driveConnected ? backend.driveEmail || 'Drive linked' : 'Click to link Google Drive',
      };
    }
    if (backend.driveEmail && backend.clientId) {
      return {
        dot: 'warn',
        label: 'Google Drive paused',
        sub: 'Click to reconnect session',
      };
    }
    return {
      dot: '',
      label: 'Browser storage',
      sub: 'Connect Google Drive',
    };
  }, [backend]);

  const saveLabel: Record<SaveState, string> = {
    idle: 'Ready',
    dirty: 'Unsaved changes…',
    saving: 'Saving…',
    saved: backend.mode === 'local' ? 'Saved in browser' : 'Synced to Google Drive',
    error: 'Save failed',
  };
  void recTick;

  const currentOrigin = typeof window !== 'undefined' ? window.location.origin : 'https://md-shaikh.github.io';

  return (
    <div className={`nb-app ${showSpine ? '' : 'spine-closed'}`}>
      {/* ================= LEFT NOTEBOOK BINDER SPINE ================= */}
      <aside className="nb-spine">
        <div className="nb-brand-row">
          <div className="nb-brand">
            <div className="nb-logo" aria-hidden="true">
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 19l7-7 3 3-7 7-3-3z" />
                <path d="M18 13l-1.5-7.5L2 2l3.5 14.5L13 18l5-5z" />
                <path d="M2 2l7.5 7.5" />
                <circle cx="11" cy="11" r="2" />
              </svg>
            </div>
            <div>
              <div className="nb-wordmark">ExcaliVault</div>
              <div className="nb-tagline">Visual notebook &amp; Drive folio</div>
            </div>
          </div>
          <button
            type="button"
            className="btn-ghost btn-icon"
            title={theme === 'light' ? 'Switch to dark mode' : 'Switch to daylight paper'}
            onClick={() => setTheme((t) => (t === 'light' ? 'dark' : 'light'))}
          >
            {theme === 'light' ? '☾' : '☀'}
          </button>
        </div>

        <div className="nb-seg" role="tablist" aria-label="Workspace view">
          <button
            type="button"
            className={tab === 'canvas' ? 'active' : ''}
            onClick={() => {
              setTab('canvas');
              if (window.innerWidth <= 900) setShowSpine(false);
            }}
          >
            Canvas <span className="nb-count">{sessions.length}</span>
          </button>
          <button
            type="button"
            className={tab === 'vault' ? 'active' : ''}
            onClick={() => void openVaultAt(vaultFolderId)}
          >
            Vault <span className="nb-count">{totalVaultFiles}</span>
          </button>
        </div>

        <div className="nb-section-bar">
          <span className="nb-section-title">Notebooks</span>
          <button type="button" className="btn-soft" style={{ padding: '4px 9px', fontSize: '12px' }} onClick={() => void handleNewSession()}>
            + New page
          </button>
        </div>

        <div className="nb-search-wrap">
          <input
            className="nb-input"
            placeholder="Find a notebook…"
            value={query}
            maxLength={80}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>

        <ul className="nb-pages">
          {filteredSessions.map((s) => (
            <li key={s.id} className={`nb-page-item ${s.id === activeId ? 'active' : ''}`}>
              <button
                type="button"
                className="nb-page-btn"
                onClick={() =>
                  void (async () => {
                    if (s.id !== activeId) {
                      await flushSave();
                      await openSessionById(s.id);
                    }
                    setTab('canvas');
                    if (window.innerWidth <= 900) setShowSpine(false);
                  })()
                }
              >
                <span className="nb-page-title">{s.title}</span>
                <span className="nb-page-meta">
                  <span>{fmtWhen(s.updatedAt)}</span>
                  {s.vaultSavedAt && <span className="nb-pill">PDF</span>}
                  {s.mediaCount > 0 && <span className="nb-pill">{s.mediaCount} clip{s.mediaCount > 1 ? 's' : ''}</span>}
                </span>
              </button>
              <button type="button" className="nb-page-del" title="Delete notebook" onClick={() => void handleDeleteSession(s.id)}>
                ✕
              </button>
            </li>
          ))}
          {!filteredSessions.length && <li className="nb-empty-small">No matching notebooks.</li>}
        </ul>

        <div className="nb-spine-foot">
          {loaded && loaded.session.folderId && (
            <button type="button" className="btn-ghost" style={{ width: '100%', justifyContent: 'center' }} onClick={() => void openVaultAt(loaded.session.folderId)}>
              Open this notebook’s folder
            </button>
          )}
          <button type="button" className="nb-cloud-card" onClick={openCloudDialog}>
            <div className="nb-cloud-info">
              <div className="nb-cloud-label">
                <span className={`nb-dot ${cloudSummary.dot}`} />
                <span>{cloudSummary.label}</span>
              </div>
              <div className="nb-cloud-sub">{cloudSummary.sub}</div>
            </div>
            <span style={{ fontSize: '12px', color: 'var(--accent)', fontWeight: 600 }}>Setup</span>
          </button>
        </div>
      </aside>

      {/* ================= MAIN DESK AREA ================= */}
      <div className="nb-desk">
        {toast && (
          <div className={`nb-banner ${toast.kind}`}>
            <span>{toast.text}</span>
            <div className="nb-banner-acts">
              {toast.folderId && (
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => {
                    const f = toast.folderId!;
                    setToast(null);
                    void openVaultAt(f);
                  }}
                >
                  View in Vault
                </button>
              )}
              <button type="button" className="btn-ghost" onClick={() => setToast(null)}>
                Dismiss
              </button>
            </div>
          </div>
        )}

        {/* ---------- VIEW 1: NOTEBOOK CANVAS ---------- */}
        {tab === 'canvas' && (
          <>
            <header className="nb-topbar">
              <div className="nb-top-left">
                <button type="button" className="btn-ghost btn-icon" onClick={() => setShowSpine((v) => !v)} title="Toggle notebook sidebar">
                  ☰
                </button>
                <input
                  className="nb-title-input"
                  value={title}
                  maxLength={100}
                  onChange={(e) => setTitle(e.target.value)}
                  onBlur={() => void commitTitle()}
                  onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
                  placeholder="Untitled notebook"
                />
                <span className={`nb-save-badge ${saveState}`}>{saveLabel[saveState]}</span>
              </div>

              <div className="nb-actions">
                {rec ? (
                  <button type="button" className="btn-danger" onClick={() => rec.stop()}>
                    Stop {rec.kind === 'voice' ? 'voice' : 'screen'} ({fmtDur(Date.now() - rec.startedAt)})
                  </button>
                ) : (
                  <>
                    {canRecordVoice() && (
                      <button type="button" className="btn-ghost" onClick={() => void beginRecording('voice')} title="Record a voice explanation">
                        Voice note
                      </button>
                    )}
                    {canRecordScreen() && (
                      <>
                        <button type="button" className="btn-ghost" onClick={() => void beginRecording('screen')} title="Record a screen walkthrough">
                          Screen clip
                        </button>
                        <label className="nb-mic-check" title="Include microphone narration in screen recording">
                          <input type="checkbox" checked={withMic} onChange={(e) => setWithMic(e.target.checked)} /> Mic
                        </label>
                      </>
                    )}
                  </>
                )}

                <button type="button" className={`btn-ghost ${showMedia ? 'active' : ''}`} onClick={() => setShowMedia((v) => !v)}>
                  Clips{recordings.length ? ` (${recordings.length})` : ''}
                </button>
                <button type="button" className="btn-ghost" onClick={openCloudDialog} title="Configure Google Drive sync">
                  <span className={`nb-dot ${cloudSummary.dot}`} />
                  {backend.mode === 'local' ? 'Google Drive' : 'Synced'}
                </button>
                <button type="button" className="btn-ghost" disabled={!!busyMsg} onClick={() => void handleDirectDownloadPdf()}>
                  Export PDF
                </button>
                <button type="button" className="btn-primary" disabled={!!busyMsg} onClick={() => void handleArchiveToVault()}>
                  {busyMsg || (backend.mode === 'local' ? 'Save snapshot' : 'Save to Drive')}
                </button>
              </div>
            </header>

            {pending && (
              <div className="nb-review-bar">
                <strong style={{ fontSize: '12.5px' }}>
                  {pending.kind === 'voice' ? 'Voice note' : 'Screen clip'} ({fmtDur(pending.durationMs)}, {fmtBytes(pending.blob.size)})
                </strong>
                {pending.kind === 'voice' ? <audio controls src={pending.url} /> : <video controls src={pending.url} />}
                <input
                  className="nb-input"
                  placeholder="Add an optional caption…"
                  maxLength={80}
                  value={recLabel}
                  onChange={(e) => setRecLabel(e.target.value)}
                />
                <button type="button" className="btn-primary" onClick={() => void savePendingRecording()}>
                  Save clip to folder
                </button>
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => {
                    URL.revokeObjectURL(pending.url);
                    setPending(null);
                  }}
                >
                  Discard
                </button>
              </div>
            )}

            <div className="nb-stage-wrap">
              {loadingCanvas && <div className="nb-loading">Opening notebook…</div>}
              {initialData && (
                <Excalidraw
                  key={`${loaded!.session.id}-${theme}`}
                  excalidrawAPI={(a: any) => (exApi.current = a)}
                  initialData={initialData as any}
                  theme={theme}
                  onChange={onCanvasChange}
                  UIOptions={{
                    canvasActions: { loadScene: false, saveToActiveFile: false, toggleTheme: false, export: { saveFileToDisk: true } },
                  }}
                />
              )}

              {showMedia && (
                <aside className="nb-drawer">
                  <div className="nb-drawer-head">
                    <h3>Walkthrough clips</h3>
                    <button type="button" className="btn-ghost btn-icon" onClick={() => setShowMedia(false)}>
                      ✕
                    </button>
                  </div>
                  <div className="nb-drawer-body">
                    {!recordings.length && (
                      <p style={{ color: 'var(--ink-muted)', margin: 0, fontSize: '12.5px' }}>
                        No voice notes or screen clips in this notebook yet. Use <strong>Voice note</strong> or <strong>Screen clip</strong> in the toolbar while explaining your sketch.
                      </p>
                    )}
                    {recordings.map((m) => (
                      <div className="nb-clip-card" key={m.id}>
                        <div>
                          <b>{m.name}</b>
                          <div>
                            <span>
                              {m.durationMs ? `${fmtDur(m.durationMs)} · ` : ''}
                              {fmtBytes(m.size)}
                            </span>
                          </div>
                        </div>
                        {recUrls[m.id] && (m.kind === 'audio' ? <audio controls src={recUrls[m.id]} /> : <video controls src={recUrls[m.id]} />)}
                        <div style={{ display: 'flex', gap: '6px' }}>
                          <button type="button" className="btn-ghost" onClick={() => void handleDownloadVaultItem(m)}>
                            Download
                          </button>
                          <button
                            type="button"
                            className="btn-ghost"
                            style={{ color: 'var(--crimson)' }}
                            onClick={async () => {
                              if (!confirm(`Delete "${m.name}"?`)) return;
                              await deleteVaultItem(m.id);
                              if (loaded) await refreshSessionMedia(loaded.session.folderId);
                              await refreshVault(vaultFolderId);
                            }}
                          >
                            Delete
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </aside>
              )}
            </div>
          </>
        )}

        {/* ---------- VIEW 2: FILE VAULT EXPLORER ---------- */}
        {tab === 'vault' && (
          <div
            className={`nb-vault ${dragOver ? 'drag-over' : ''}`}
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
            <header className="nb-topbar">
              <div className="nb-top-left">
                <button type="button" className="btn-ghost btn-icon" onClick={() => setShowSpine((v) => !v)} title="Toggle notebook sidebar">
                  ☰
                </button>
                <nav className="nb-crumbs" aria-label="Folder path">
                  {vaultTrail.map((c, idx) => (
                    <span key={c.id} style={{ display: 'inline-flex', alignItems: 'center' }}>
                      {idx > 0 && <span className="slash">/</span>}
                      <button
                        type="button"
                        className={`nb-crumb-btn ${idx === vaultTrail.length - 1 ? 'current' : ''}`}
                        onClick={() => void openVaultAt(c.id)}
                      >
                        {c.name}
                      </button>
                    </span>
                  ))}
                </nav>
              </div>

              <div className="nb-actions">
                <input
                  className="nb-input"
                  style={{ width: '185px' }}
                  placeholder="Filter this folder…"
                  value={vaultSearch}
                  onChange={(e) => setVaultSearch(e.target.value)}
                />
                <button type="button" className="btn-ghost" onClick={openCloudDialog}>
                  <span className={`nb-dot ${cloudSummary.dot}`} />
                  {cloudSummary.label}
                </button>
                <button type="button" className="btn-ghost" onClick={() => setPromptModal({ mode: 'mkdir', value: '' })}>
                  New folder
                </button>
                <button type="button" className="btn-primary" onClick={() => uploadInputRef.current?.click()}>
                  Upload files
                </button>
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
            </header>

            <div className={`nb-vault-split ${selectedFile ? '' : 'single'}`}>
              <div className="nb-table-pane">
                <table className="nb-table">
                  <thead>
                    <tr>
                      <th>Name</th>
                      <th>Size</th>
                      <th>Modified</th>
                      <th style={{ textAlign: 'right' }}>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredVaultItems.map((it) => (
                      <tr
                        key={it.id}
                        className={selectedFile?.id === it.id ? 'selected' : ''}
                        onClick={() => void handleSelectVaultItem(it)}
                      >
                        <td>
                          <div className="nb-file-cell">
                            <span className={`nb-kind-badge ${it.kind}`}>{KIND_LABELS[it.kind]}</span>
                            <span className="nb-file-name">{it.name}</span>
                          </div>
                        </td>
                        <td className="nb-meta-cell">{it.kind === 'folder' ? '—' : fmtBytes(it.size)}</td>
                        <td className="nb-meta-cell">{fmtWhen(it.updatedAt)}</td>
                        <td>
                          <div className="nb-row-acts" onClick={(e) => e.stopPropagation()}>
                            {it.kind !== 'folder' && (
                              <button type="button" className="btn-ghost btn-icon" onClick={() => void handleDownloadVaultItem(it)} title="Download">
                                ↓
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn-ghost btn-icon"
                              onClick={() => setPromptModal({ mode: 'rename', target: it, value: it.name })}
                              title="Rename"
                            >
                              ✎
                            </button>
                            <button
                              type="button"
                              className="btn-ghost btn-icon"
                              style={{ color: 'var(--crimson)' }}
                              onClick={async () => {
                                if (!confirm(`Move "${it.name}" to trash?`)) return;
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
                        <td colSpan={4} className="nb-empty-vault">
                          <h4>This folder is empty</h4>
                          <p>
                            Save a PDF snapshot from the Canvas, drop Excel spreadsheets (<code>.xlsx</code>, <code>.csv</code>), PDFs, or recordings here, or connect Google Drive to sync across devices.
                          </p>
                          <div style={{ display: 'inline-flex', gap: '8px' }}>
                            <button type="button" className="btn-primary" onClick={() => uploadInputRef.current?.click()}>
                              Upload files
                            </button>
                            <button type="button" className="btn-ghost" onClick={() => setTab('canvas')}>
                              Back to Canvas
                            </button>
                          </div>
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>

              {selectedFile && (
                <div className="nb-reader">
                  <div className="nb-reader-head">
                    <span className="nb-reader-title">{selectedFile.name}</span>
                    <div className="nb-row-acts">
                      {selectedFile.kind === 'excalidraw' && (
                        <button type="button" className="btn-primary" onClick={() => void handleLoadExcalidrawFileIntoCanvas(selectedFile)}>
                          Open on Canvas
                        </button>
                      )}
                      <button type="button" className="btn-ghost" onClick={() => void handleDownloadVaultItem(selectedFile)}>
                        Download
                      </button>
                      <button type="button" className="btn-ghost" onClick={() => setSelectedFile(null)}>
                        Close
                      </button>
                    </div>
                  </div>

                  <div className="nb-reader-stage">
                    {selectedFile.kind === 'pdf' && previewUrl && <iframe title={selectedFile.name} src={previewUrl} className="nb-pdf-frame" />}
                    {selectedFile.kind === 'image' && previewUrl && (
                      <div className="nb-media-stage">
                        <img src={previewUrl} alt={selectedFile.name} />
                      </div>
                    )}
                    {selectedFile.kind === 'audio' && previewUrl && (
                      <div className="nb-media-stage">
                        <audio controls autoPlay src={previewUrl} />
                      </div>
                    )}
                    {selectedFile.kind === 'video' && previewUrl && (
                      <div className="nb-media-stage">
                        <video controls autoPlay src={previewUrl} />
                      </div>
                    )}
                    {selectedFile.kind === 'sheet' && previewSheets && (
                      <div className="nb-sheet-wrap">
                        {previewSheets.length > 1 && (
                          <div className="nb-sheet-tabs">
                            {previewSheets.map((s, idx) => (
                              <button
                                key={s.name}
                                type="button"
                                className={`btn-ghost ${idx === activeSheetIdx ? 'active' : ''}`}
                                onClick={() => setActiveSheetIdx(idx)}
                              >
                                {s.name}
                              </button>
                            ))}
                          </div>
                        )}
                        <div className="nb-sheet-scroll">
                          <table className="nb-grid-table">
                            <thead>
                              <tr>
                                <th>#</th>
                                {Array.from({
                                  length: Math.max(1, ...(previewSheets[activeSheetIdx]?.rows || []).map((r) => r.length)),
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
                                    <td key={ci} title={cell}>
                                      {cell}
                                    </td>
                                  ))}
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    )}
                    {(selectedFile.kind === 'text' || selectedFile.kind === 'excalidraw') && previewText !== null && (
                      <pre className="nb-text-reader">{previewText}</pre>
                    )}
                    {selectedFile.kind === 'file' && (
                      <div className="nb-media-stage">
                        <span style={{ color: 'var(--ink-muted)' }}>
                          {selectedFile.mimeType} ({fmtBytes(selectedFile.size)})
                        </span>
                        <button type="button" className="btn-primary" onClick={() => void handleDownloadVaultItem(selectedFile)}>
                          Download file
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* ================= MODAL 1: CLOUD & GOOGLE DRIVE SETUP ================= */}
      {showCloudModal && (
        <div className="nb-backdrop" onClick={() => !cloudBusy && setShowCloudModal(false)}>
          <div className="nb-modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-labelledby="cloud-dlg-title">
            <div className="nb-modal-head">
              <div>
                <h2 id="cloud-dlg-title">Cloud &amp; Google Drive sync</h2>
                <p>Sync notebooks, PDF snapshots, spreadsheets, and clips directly with your own Google Drive.</p>
              </div>
              <button type="button" className="btn-ghost btn-icon" onClick={() => setShowCloudModal(false)}>
                ✕
              </button>
            </div>

            <div className="nb-tabs" role="tablist">
              <button type="button" className={cloudTab === 'gdrive' ? 'active' : ''} onClick={() => setCloudTab('gdrive')}>
                Google Drive (Browser)
              </button>
              <button type="button" className={cloudTab === 'worker' ? 'active' : ''} onClick={() => setCloudTab('worker')}>
                Cloudflare Worker
              </button>
              <button type="button" className={cloudTab === 'local' ? 'active' : ''} onClick={() => setCloudTab('local')}>
                Browser &amp; Backup
              </button>
            </div>

            {cloudTab === 'gdrive' && (
              <>
                <div className="nb-status-box">
                  <div>
                    <div style={{ fontWeight: 600, display: 'flex', alignItems: 'center', gap: '7px' }}>
                      <span className={`nb-dot ${backend.mode === 'gdrive' ? 'ok' : backend.driveEmail ? 'warn' : ''}`} />
                      {backend.mode === 'gdrive'
                        ? `Connected as ${backend.driveEmail}`
                        : backend.driveEmail
                          ? `Session paused for ${backend.driveEmail}`
                          : 'Not connected yet'}
                    </div>
                    <div style={{ fontSize: '11.5px', color: 'var(--ink-muted)', marginTop: '2px' }}>
                      Uses least-privilege <code>drive.file</code> scope — ExcaliVault only sees the <code>ExcaliVault</code> folder it creates in your Drive.
                    </div>
                  </div>
                  {backend.mode === 'gdrive' && (
                    <button type="button" className="btn-ghost" onClick={() => void handleDisconnectDirectDrive()}>
                      Disconnect
                    </button>
                  )}
                </div>

                <div className="nb-field">
                  <label>Authorized JavaScript origin (copy into Google Cloud)</label>
                  <div className="nb-code-row">
                    <code className="nb-code">{currentOrigin}</code>
                    <button
                      type="button"
                      className="btn-ghost"
                      onClick={() => {
                        void navigator.clipboard?.writeText(currentOrigin);
                        setToast({ kind: 'ok', text: `Copied origin ${currentOrigin} to clipboard.` });
                      }}
                    >
                      Copy
                    </button>
                  </div>
                </div>

                <div className="nb-field">
                  <label htmlFor="ev-gid">Your Google OAuth Web Client ID</label>
                  <input
                    id="ev-gid"
                    className="nb-input"
                    placeholder="1234567890-abcdefg.apps.googleusercontent.com"
                    value={clientIdInput}
                    onChange={(e) => setClientIdInput(e.target.value)}
                  />
                  <small>No client secret or backend server is needed. Your short-lived access token stays in browser memory only.</small>
                </div>

                <details className="nb-guide">
                  <summary>How to create a free Google Client ID in 60 seconds</summary>
                  <ol>
                    <li>
                      Open <strong>Google Cloud Console → APIs &amp; Services → Library</strong> and enable the <strong>Google Drive API</strong>.
                    </li>
                    <li>
                      Under <strong>OAuth consent screen</strong>, choose External, add your email as a Test User, and save.
                    </li>
                    <li>
                      Under <strong>Credentials → Create Credentials → OAuth client ID</strong>, pick <strong>Web application</strong> and paste{' '}
                      <code>{currentOrigin}</code> under <strong>Authorized JavaScript origins</strong>.
                    </li>
                    <li>Paste the generated Client ID ending in <code>.apps.googleusercontent.com</code> above and click Connect.</li>
                  </ol>
                </details>

                <div className="nb-modal-foot">
                  {backend.mode === 'gdrive' && (
                    <button type="button" className="btn-soft" disabled={!!cloudBusy} onClick={() => void handleSyncLocalToCloud()}>
                      Copy local notebooks to Drive
                    </button>
                  )}
                  {backend.driveEmail && backend.mode !== 'gdrive' && (
                    <button type="button" className="btn-soft" disabled={!!cloudBusy} onClick={() => void handleConnectDirectDrive(false)}>
                      {cloudBusy || 'Reconnect session'}
                    </button>
                  )}
                  <button type="button" className="btn-primary" disabled={!!cloudBusy} onClick={() => void handleConnectDirectDrive(true)}>
                    {cloudBusy || (backend.mode === 'gdrive' ? 'Switch Google account' : 'Connect Google Drive')}
                  </button>
                </div>
              </>
            )}

            {cloudTab === 'worker' && (
              <>
                <div className="nb-status-box">
                  <div>
                    <div style={{ fontWeight: 600, display: 'flex', alignItems: 'center', gap: '7px' }}>
                      <span className={`nb-dot ${backend.mode === 'worker' ? (backend.driveConnected ? 'ok' : 'warn') : ''}`} />
                      {backend.mode === 'worker'
                        ? backend.driveConnected
                          ? `Worker linked to ${backend.driveEmail}`
                          : 'Worker connected (Google Drive not authorized yet)'
                        : 'Self-hosted Cloudflare Worker + D1'}
                    </div>
                    <div style={{ fontSize: '11.5px', color: 'var(--ink-muted)', marginTop: '2px' }}>
                      Deploy the included <code>worker/</code> folder for 24/7 D1 database sync and AES-256-GCM encrypted Google Drive refresh tokens.
                    </div>
                  </div>
                </div>

                <div className="nb-field">
                  <label htmlFor="ev-wurl">Cloudflare Worker URL</label>
                  <input
                    id="ev-wurl"
                    className="nb-input"
                    placeholder="https://excalivault.your-subdomain.workers.dev"
                    value={workerUrlInput}
                    onChange={(e) => setWorkerUrlInput(e.target.value)}
                  />
                  <small>Leave blank if ExcaliVault is hosted directly on the same Cloudflare Worker domain.</small>
                </div>

                <div className="nb-field">
                  <label htmlFor="ev-wkey">Optional Worker Bearer API Key</label>
                  <input
                    id="ev-wkey"
                    type="password"
                    className="nb-input"
                    placeholder="Matches WORKER_API_KEY secret (held in sessionStorage only)"
                    value={workerKeyInput}
                    onChange={(e) => setWorkerKeyInput(e.target.value)}
                  />
                </div>

                <div className="nb-modal-foot">
                  {backend.mode === 'worker' && (
                    <>
                      <button
                        type="button"
                        className="btn-ghost"
                        onClick={async () => {
                          setPreferredStorageMode('local');
                          await reloadAllFromActiveBackend();
                        }}
                      >
                        Use browser storage
                      </button>
                      {backend.driveConnected ? (
                        <>
                          <button type="button" className="btn-soft" disabled={!!cloudBusy} onClick={() => void handleSyncLocalToCloud()}>
                            Copy local notebooks to Worker
                          </button>
                          <button
                            type="button"
                            className="btn-ghost"
                            onClick={async () => {
                              await disconnectWorkerDrive();
                              await reloadAllFromActiveBackend();
                            }}
                          >
                            Unlink Drive
                          </button>
                        </>
                      ) : (
                        <a className="btn-soft" href={getWorkerOAuthStartUrl()}>
                          Authorize Google Drive on Worker
                        </a>
                      )}
                    </>
                  )}
                  <button type="button" className="btn-primary" disabled={!!cloudBusy} onClick={() => void handleConnectWorker()}>
                    {cloudBusy || 'Connect Worker'}
                  </button>
                </div>
              </>
            )}

            {cloudTab === 'local' && (
              <>
                <div className="nb-status-box">
                  <div>
                    <div style={{ fontWeight: 600 }}>Offline browser storage (IndexedDB)</div>
                    <div style={{ fontSize: '11.5px', color: 'var(--ink-muted)', marginTop: '2px' }}>
                      Your notebooks and files stay private inside this browser with zero account required. Export a portable JSON backup anytime.
                    </div>
                  </div>
                  {backend.mode !== 'local' && (
                    <button
                      type="button"
                      className="btn-soft"
                      onClick={async () => {
                        setPreferredStorageMode('local');
                        await reloadAllFromActiveBackend();
                        setShowCloudModal(false);
                      }}
                    >
                      Switch to browser storage
                    </button>
                  )}
                </div>

                <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                  <button type="button" className="btn-ghost" onClick={() => void handleBackupExport()}>
                    Export notebooks (.json)
                  </button>
                  <button type="button" className="btn-ghost" onClick={() => importInputRef.current?.click()}>
                    Import backup (.json)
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
                        setPreferredStorageMode('local');
                        await reloadAllFromActiveBackend();
                        setToast({ kind: 'ok', text: `Imported ${n} notebook${n === 1 ? '' : 's'} into browser storage.` });
                        setShowCloudModal(false);
                      } catch (err: any) {
                        setToast({ kind: 'err', text: err?.message || 'Import failed.' });
                      }
                      e.target.value = '';
                    }}
                  />
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* ================= MODAL 2: NEW FOLDER / RENAME ================= */}
      {promptModal && (
        <div className="nb-backdrop" onClick={() => setPromptModal(null)}>
          <form
            className="nb-modal compact"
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
            <div className="nb-modal-head">
              <h2>{promptModal.mode === 'mkdir' ? 'New folder' : 'Rename item'}</h2>
            </div>
            <input
              className="nb-input"
              autoFocus
              required
              maxLength={100}
              value={promptModal.value}
              onChange={(e) => setPromptModal({ ...promptModal, value: e.target.value })}
              placeholder="Folder or file name…"
            />
            <div className="nb-modal-foot">
              <button type="button" className="btn-ghost" onClick={() => setPromptModal(null)}>
                Cancel
              </button>
              <button type="submit" className="btn-primary">
                Save
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
