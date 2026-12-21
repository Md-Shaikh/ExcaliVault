/**
 * ExcaliVault — Optional Self-Hosted Cloudflare Worker + D1 + Google Drive (`drive.file`) Backend.
 *
 * Security model:
 * - Least-privilege `https://www.googleapis.com/auth/drive.file` scope (only accesses folders/files ExcaliVault creates).
 * - Strict folder-jail check (`assertInsideVault`) prevents IDOR / parent traversal outside the `ExcaliVault` Drive folder.
 * - OAuth 2.0 Authorization Code + PKCE (S256) + AES-256-GCM encrypted HttpOnly state cookie.
 * - Refresh token encrypted at rest in Cloudflare D1 via Web Crypto AES-256-GCM (`TOKEN_ENC_KEY` secret).
 * - Optional `WORKER_API_KEY` Bearer token & explicit `ALLOWED_ORIGIN` CORS allowlist when frontend is hosted separately.
 */

const GOOGLE_AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN = 'https://oauth2.googleapis.com/token';
const GOOGLE_USERINFO = 'https://openidconnect.googleapis.com/v1/userinfo';
const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const STATE_COOKIE = 'ev_oauth_state';
const ID_RE = /^[a-zA-Z0-9_-]{3,200}$/;

let memAccess = { token: '', exp: 0 };

function b64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}
function unb64(str) {
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function b64url(bytes) {
  return b64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function aesKey(keyB64) {
  const raw = unb64(String(keyB64 || '').trim());
  if (raw.byteLength !== 32) throw new Error('TOKEN_ENC_KEY must be 32-byte base64');
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}
async function seal(plain, keyB64) {
  const key = await aesKey(keyB64);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const buf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plain));
  return { cipher: b64(new Uint8Array(buf)), iv: b64(iv) };
}
async function unseal(cipher, iv, keyB64) {
  const key = await aesKey(keyB64);
  const buf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv) }, key, unb64(cipher));
  return new TextDecoder().decode(buf);
}

function cleanName(s, fallback = 'Untitled') {
  return String(s || '').replace(/[\u0000-\u001F\u007F/\\]/g, ' ').trim().slice(0, 100) || fallback;
}

function classifyKind(name, mime) {
  const m = String(mime || '').toLowerCase();
  const n = String(name || '').toLowerCase();
  if (m === FOLDER_MIME || m === 'inode/directory') return 'folder';
  if (n.endsWith('.excalidraw')) return 'excalidraw';
  if (m === 'application/pdf' || n.endsWith('.pdf')) return 'pdf';
  if (m.includes('spreadsheetml') || m === 'text/csv' || /\.(xlsx|csv)$/.test(n)) return 'sheet';
  if (m.startsWith('image/') && !m.includes('svg')) return 'image';
  if (m.startsWith('audio/')) return 'audio';
  if (m.startsWith('video/')) return 'video';
  if (m.startsWith('text/') || m === 'application/json' || /\.(txt|md|json|js|ts|py|sql|yml|yaml|xml|svg)$/.test(n)) return 'text';
  return 'file';
}

function corsHeaders(request, env) {
  const origin = request.headers.get('Origin') || '';
  const allowed = String(env.ALLOWED_ORIGIN || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!origin || !allowed.includes(origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    Vary: 'Origin',
  };
}

function jsonRes(request, env, data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...corsHeaders(request, env),
    },
  });
}

function checkApiKey(request, env) {
  const expected = String(env.WORKER_API_KEY || '').trim();
  if (!expected) return true;
  const auth = request.headers.get('Authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (token.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= token.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

function isConfigured(env) {
  return Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.TOKEN_ENC_KEY);
}

async function getAccessToken(env) {
  if (!isConfigured(env)) throw new Error('Google Drive OAuth secrets are not configured on this Worker.');
  if (memAccess.token && memAccess.exp > Date.now() + 30000) return memAccess.token;
  const row = await env.DB.prepare('SELECT enc_refresh_token, iv FROM ev_drive_auth WHERE id = ?').bind('primary').first();
  if (!row) throw new Error('Google Drive is not connected on this Worker yet.');
  const refresh = await unseal(row.enc_refresh_token, row.iv, env.TOKEN_ENC_KEY);
  const res = await fetch(GOOGLE_TOKEN, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      refresh_token: refresh,
      grant_type: 'refresh_token',
    }),
  });
  const d = await res.json().catch(() => ({}));
  if (!res.ok || !d.access_token) throw new Error('Failed to refresh Google Drive token.');
  memAccess = { token: d.access_token, exp: Date.now() + Math.max(60, Number(d.expires_in || 3500) - 60) * 1000 };
  return memAccess.token;
}

async function driveReq(token, url, method = 'GET', body = undefined) {
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
  const init = { method, headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const r = await fetch(url, init);
  if (r.status === 204) return null;
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d?.error?.message || `Drive API error (${r.status})`);
  return d;
}

async function ensureRootFolder(env, token) {
  const row = await env.DB.prepare('SELECT root_folder_id FROM ev_drive_auth WHERE id = ?').bind('primary').first();
  if (row?.root_folder_id) {
    try {
      const check = await driveReq(token, `${DRIVE_API}/files/${encodeURIComponent(row.root_folder_id)}?fields=id,trashed`);
      if (check && !check.trashed) return row.root_folder_id;
    } catch {
      /* recreate */
    }
  }
  const created = await driveReq(token, `${DRIVE_API}/files?fields=id`, 'POST', {
    name: 'ExcaliVault',
    mimeType: FOLDER_MIME,
  });
  await env.DB.prepare(`UPDATE ev_drive_auth SET root_folder_id = ? WHERE id = 'primary'`).bind(created.id).run();
  return created.id;
}

/**
 * Folder-jail guard: walks parents up to 12 hops to confirm `fileId` lives inside `rootId`.
 */
async function assertInsideVault(token, rootId, fileId) {
  if (fileId === rootId) return [{ id: 'root', name: 'ExcaliVault' }];
  if (!ID_RE.test(fileId)) throw new Error('Invalid folder or file identifier.');
  const chain = [];
  let cur = fileId;
  for (let i = 0; i < 12; i++) {
    const meta = await driveReq(token, `${DRIVE_API}/files/${encodeURIComponent(cur)}?fields=id,name,parents,trashed`);
    if (!meta || meta.trashed) throw new Error('Item not found.');
    if (meta.id === rootId) {
      chain.reverse();
      return [{ id: 'root', name: 'ExcaliVault' }, ...chain];
    }
    chain.push({ id: meta.id, name: meta.name });
    cur = meta.parents?.[0];
    if (!cur) break;
  }
  throw new Error('Access denied: item is outside the ExcaliVault root folder.');
}

async function upsertDriveBinary(token, { existingId, parentId, name, mime, bytes }) {
  if (existingId && ID_RE.test(existingId)) {
    const check = await fetch(`${DRIVE_API}/files/${encodeURIComponent(existingId)}?fields=id,trashed`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (check.ok) {
      const meta = await check.json();
      if (!meta.trashed) {
        const up = await fetch(`${DRIVE_UPLOAD}/files/${encodeURIComponent(existingId)}?uploadType=media&fields=id,size,modifiedTime`, {
          method: 'PATCH',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': mime },
          body: bytes,
        });
        if (up.ok) return await up.json();
      }
    }
  }
  const boundary = 'ev' + crypto.randomUUID().replace(/-/g, '');
  const enc = new TextEncoder();
  const head = enc.encode(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({
      name: cleanName(name),
      mimeType: mime,
      parents: [parentId],
    })}\r\n--${boundary}\r\nContent-Type: ${mime}\r\n\r\n`
  );
  const tail = enc.encode(`\r\n--${boundary}--`);
  const body = new Uint8Array(head.length + bytes.byteLength + tail.length);
  body.set(head, 0);
  body.set(new Uint8Array(bytes), head.length);
  body.set(tail, head.length + bytes.byteLength);
  const res = await fetch(`${DRIVE_UPLOAD}/files?uploadType=multipart&fields=id,size,modifiedTime`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': `multipart/related; boundary=${boundary}` },
    body,
  });
  if (!res.ok) throw new Error(`Drive upload failed (${res.status})`);
  return await res.json();
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method.toUpperCase();

    if (!path.startsWith('/api/excalivault')) {
      return env.ASSETS ? env.ASSETS.fetch(request) : new Response('ExcaliVault Worker API', { status: 200 });
    }

    if (method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    }

    const isOAuthBrowserNav = path.startsWith('/api/excalivault/drive/auth/');
    if (!isOAuthBrowserNav && !checkApiKey(request, env)) {
      return jsonRes(request, env, { error: 'Unauthorized Worker API key.' }, 401);
    }

    try {
      if (method === 'GET' && path === '/api/excalivault/status') {
        const configured = isConfigured(env);
        const row = await env.DB.prepare('SELECT email FROM ev_drive_auth WHERE id = ?').bind('primary').first().catch(() => null);
        return jsonRes(request, env, {
          mode: 'worker',
          drive: { configured, connected: Boolean(configured && row), email: row?.email || null },
        });
      }

      if (method === 'POST' && path === '/api/excalivault/drive/disconnect') {
        memAccess = { token: '', exp: 0 };
        await env.DB.prepare(`DELETE FROM ev_drive_auth WHERE id = 'primary'`).run();
        return jsonRes(request, env, { disconnected: true });
      }

      // Google Drive OAuth PKCE Start
      if (method === 'GET' && path === '/api/excalivault/drive/auth/start') {
        if (!isConfigured(env)) return jsonRes(request, env, { error: 'OAuth secrets missing on Worker' }, 400);
        const returnTo = url.searchParams.get('returnTo') || '/';
        const state = b64url(crypto.getRandomValues(new Uint8Array(24)));
        const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
        const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
        const enc = await seal(JSON.stringify({ state, verifier, returnTo, exp: Date.now() + 600000 }), env.TOKEN_ENC_KEY);
        const isHttps = url.protocol === 'https:';
        const cookie = `${STATE_COOKIE}=${encodeURIComponent(`${enc.cipher}.${enc.iv}`)}; HttpOnly; SameSite=Lax; Path=/api/excalivault/drive/auth; Max-Age=600${isHttps ? '; Secure' : ''}`;
        const qs = new URLSearchParams({
          client_id: env.GOOGLE_CLIENT_ID,
          redirect_uri: `${url.origin}/api/excalivault/drive/auth/callback`,
          response_type: 'code',
          scope: 'https://www.googleapis.com/auth/drive.file openid email',
          access_type: 'offline',
          prompt: 'consent select_account',
          state,
          code_challenge: challenge,
          code_challenge_method: 'S256',
        });
        return new Response(null, { status: 302, headers: { Location: `${GOOGLE_AUTH}?${qs}`, 'Set-Cookie': cookie } });
      }

      // Google Drive OAuth Callback
      if (method === 'GET' && path === '/api/excalivault/drive/auth/callback') {
        const rawCookie = (request.headers.get('Cookie') || '')
          .split(';')
          .map((c) => c.trim())
          .find((c) => c.startsWith(`${STATE_COOKIE}=`));
        const val = rawCookie ? decodeURIComponent(rawCookie.slice(STATE_COOKIE.length + 1)) : '';
        const [cipher, iv] = val.split('.');
        const saved = JSON.parse(await unseal(cipher, iv, env.TOKEN_ENC_KEY));
        if (!saved || saved.state !== url.searchParams.get('state') || saved.exp < Date.now()) {
          return jsonRes(request, env, { error: 'Invalid or expired OAuth state' }, 400);
        }
        const tokRes = await fetch(GOOGLE_TOKEN, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            code: url.searchParams.get('code') || '',
            client_id: env.GOOGLE_CLIENT_ID,
            client_secret: env.GOOGLE_CLIENT_SECRET,
            redirect_uri: `${url.origin}/api/excalivault/drive/auth/callback`,
            grant_type: 'authorization_code',
            code_verifier: saved.verifier,
          }),
        });
        const tok = await tokRes.json();
        if (!tokRes.ok || !tok.refresh_token) return jsonRes(request, env, { error: 'OAuth token exchange failed' }, 400);
        const uRes = await fetch(GOOGLE_USERINFO, { headers: { Authorization: `Bearer ${tok.access_token}` } });
        const uData = await uRes.json().catch(() => ({}));
        const encRt = await seal(tok.refresh_token, env.TOKEN_ENC_KEY);
        await env.DB.prepare(
          `INSERT INTO ev_drive_auth (id, email, enc_refresh_token, iv, scope, root_folder_id)
           VALUES ('primary', ?, ?, ?, ?, '')
           ON CONFLICT(id) DO UPDATE SET email = excluded.email, enc_refresh_token = excluded.enc_refresh_token, iv = excluded.iv, scope = excluded.scope`
        )
          .bind(String(uData.email || 'linked'), encRt.cipher, encRt.iv, String(tok.scope || ''))
          .run();
        memAccess = { token: tok.access_token, exp: Date.now() + 3000000 };
        await ensureRootFolder(env, tok.access_token).catch(() => {});

        const allowed = String(env.ALLOWED_ORIGIN || '').split(',').map((s) => s.trim()).filter(Boolean);
        let dest = '/';
        if (saved.returnTo && typeof saved.returnTo === 'string') {
          try {
            const rt = new URL(saved.returnTo, url.origin);
            if (rt.origin === url.origin || allowed.includes(rt.origin)) dest = rt.href;
          } catch {
            /* default '/' */
          }
        }
        return new Response(null, { status: 302, headers: { Location: dest } });
      }

      // Sessions CRUD (D1)
      if (path === '/api/excalivault/sessions') {
        if (method === 'GET') {
          const r = await env.DB.prepare('SELECT * FROM ev_sessions ORDER BY updated_at DESC').all();
          return jsonRes(request, env, {
            sessions: (r.results || []).map((s) => ({
              id: s.id,
              title: s.title,
              version: s.version,
              folderId: s.folder_id || 'root',
              vaultSavedAt: s.vault_saved_at,
              createdAt: s.created_at,
              updatedAt: s.updated_at,
              mediaCount: 0,
            })),
          });
        }
        if (method === 'POST') {
          const b = await request.json();
          const title = cleanName(b.title, 'Untitled notebook');
          const scene = b.scene ? JSON.stringify(b.scene) : '{"elements":[]}';
          const id = 'ev-' + crypto.randomUUID().replace(/-/g, '').slice(0, 12);
          let folderId = '';
          try {
            const token = await getAccessToken(env);
            const rootId = await ensureRootFolder(env, token);
            const fld = await driveReq(token, `${DRIVE_API}/files?fields=id`, 'POST', {
              name: title,
              mimeType: FOLDER_MIME,
              parents: [rootId],
            });
            folderId = fld.id;
          } catch {
            /* Drive optional until linked */
          }
          await env.DB.prepare('INSERT INTO ev_sessions (id, title, scene, folder_id) VALUES (?, ?, ?, ?)').bind(id, title, scene, folderId).run();
          const s = await env.DB.prepare('SELECT * FROM ev_sessions WHERE id = ?').bind(id).first();
          return jsonRes(
            request,
            env,
            {
              session: {
                id: s.id,
                title: s.title,
                version: s.version,
                folderId: s.folder_id || 'root',
                vaultSavedAt: null,
                createdAt: s.created_at,
                updatedAt: s.updated_at,
                mediaCount: 0,
              },
            },
            201
          );
        }
      }

      const sm = path.match(/^\/api\/excalivault\/sessions\/([a-zA-Z0-9_-]{3,64})(?:\/archive\/(pdf|scene))?$/);
      if (sm) {
        const [, sid, archKind] = sm;
        const row = await env.DB.prepare('SELECT * FROM ev_sessions WHERE id = ?').bind(sid).first();
        if (!row) return jsonRes(request, env, { error: 'Not found' }, 404);

        if (!archKind && method === 'GET') {
          return jsonRes(request, env, {
            session: {
              id: row.id,
              title: row.title,
              version: row.version,
              folderId: row.folder_id || 'root',
              vaultSavedAt: row.vault_saved_at,
              createdAt: row.created_at,
              updatedAt: row.updated_at,
              mediaCount: 0,
            },
            scene: JSON.parse(row.scene || '{"elements":[]}'),
            files: JSON.parse(row.files || '{}'),
          });
        }
        if (!archKind && method === 'PUT') {
          const b = await request.json();
          const title = b.title ? cleanName(b.title, row.title) : row.title;
          const scene = b.scene ? JSON.stringify(b.scene) : row.scene;
          const files = b.files ? JSON.stringify({ ...JSON.parse(row.files || '{}'), ...b.files }) : row.files;
          const nextV = Number(row.version) + 1;
          await env.DB.prepare(
            `UPDATE ev_sessions SET title = ?, scene = ?, files = ?, version = ?, updated_at = datetime('now') WHERE id = ?`
          )
            .bind(title, scene, files, nextV, sid)
            .run();
          return jsonRes(request, env, { version: nextV, title });
        }
        if (!archKind && method === 'DELETE') {
          await env.DB.prepare('DELETE FROM ev_sessions WHERE id = ?').bind(sid).run();
          return jsonRes(request, env, { deleted: sid });
        }
        if (archKind && method === 'PUT') {
          const token = await getAccessToken(env);
          let folderId = row.folder_id;
          if (!folderId) {
            const rootId = await ensureRootFolder(env, token);
            const fld = await driveReq(token, `${DRIVE_API}/files?fields=id`, 'POST', {
              name: row.title,
              mimeType: FOLDER_MIME,
              parents: [rootId],
            });
            folderId = fld.id;
            await env.DB.prepare('UPDATE ev_sessions SET folder_id = ? WHERE id = ?').bind(folderId, sid).run();
          }
          const isPdf = archKind === 'pdf';
          const bytes = await request.arrayBuffer();
          const saved = await upsertDriveBinary(token, {
            existingId: isPdf ? row.pdf_file_id : row.json_file_id,
            parentId: folderId,
            name: `${row.title}.${isPdf ? 'pdf' : 'excalidraw'}`,
            mime: isPdf ? 'application/pdf' : 'application/json',
            bytes,
          });
          await env.DB.prepare(
            `UPDATE ev_sessions SET ${isPdf ? 'pdf_file_id' : 'json_file_id'} = ?, vault_saved_at = datetime('now') WHERE id = ?`
          )
            .bind(saved.id, sid)
            .run();
          return jsonRes(request, env, { folderId, itemId: saved.id });
        }
      }

      // Folder-Jailed Google Drive Vault CRUD
      if (method === 'GET' && path === '/api/excalivault/vault') {
        const token = await getAccessToken(env);
        const rootId = await ensureRootFolder(env, token);
        const reqParent = url.searchParams.get('parentId') || 'root';
        const actualParent = reqParent === 'root' ? rootId : reqParent;
        const trail = await assertInsideVault(token, rootId, actualParent);
        const q = encodeURIComponent(`'${actualParent}' in parents and trashed = false`);
        const list = await driveReq(
          token,
          `${DRIVE_API}/files?q=${q}&fields=files(id,name,mimeType,size,modifiedTime)&orderBy=folder,modifiedTime desc&pageSize=200`
        );
        const items = (list.files || []).map((f) => ({
          id: f.id,
          parentId: reqParent === 'root' ? 'root' : actualParent,
          name: f.name,
          mimeType: f.mimeType,
          kind: classifyKind(f.name, f.mimeType),
          size: Number(f.size || 0),
          updatedAt: f.modifiedTime || new Date().toISOString(),
        }));
        return jsonRes(request, env, {
          trail,
          items,
          totalFiles: items.filter((i) => i.kind !== 'folder').length,
        });
      }

      if (method === 'POST' && path === '/api/excalivault/vault/folders') {
        const token = await getAccessToken(env);
        const rootId = await ensureRootFolder(env, token);
        const b = await request.json();
        const reqParent = b.parentId || 'root';
        const actualParent = reqParent === 'root' ? rootId : reqParent;
        await assertInsideVault(token, rootId, actualParent);
        const name = cleanName(b.name, 'New folder');
        const created = await driveReq(token, `${DRIVE_API}/files?fields=id,modifiedTime`, 'POST', {
          name,
          mimeType: FOLDER_MIME,
          parents: [actualParent],
        });
        return jsonRes(request, env, {
          item: {
            id: created.id,
            parentId: reqParent,
            name,
            mimeType: FOLDER_MIME,
            kind: 'folder',
            size: 0,
            updatedAt: created.modifiedTime || new Date().toISOString(),
          },
        });
      }

      if (method === 'PUT' && path === '/api/excalivault/vault/upload') {
        const token = await getAccessToken(env);
        const rootId = await ensureRootFolder(env, token);
        const reqParent = url.searchParams.get('parentId') || 'root';
        const actualParent = reqParent === 'root' ? rootId : reqParent;
        await assertInsideVault(token, rootId, actualParent);
        const name = cleanName(url.searchParams.get('name'), 'file');
        const mime = request.headers.get('Content-Type') || 'application/octet-stream';
        const bytes = await request.arrayBuffer();
        const saved = await upsertDriveBinary(token, { parentId: actualParent, name, mime, bytes });
        return jsonRes(request, env, {
          item: {
            id: saved.id,
            parentId: reqParent,
            name,
            mimeType: mime,
            kind: classifyKind(name, mime),
            size: Number(saved.size || bytes.byteLength),
            durationMs: Number(url.searchParams.get('durationMs') || 0) || undefined,
            sessionId: url.searchParams.get('sessionId') || undefined,
            updatedAt: saved.modifiedTime || new Date().toISOString(),
          },
        });
      }

      const vm = path.match(/^\/api\/excalivault\/vault\/files\/([a-zA-Z0-9_-]{3,200})(?:\/(content))?$/);
      if (vm) {
        const [, fid, sub] = vm;
        const token = await getAccessToken(env);
        const rootId = await ensureRootFolder(env, token);
        if (fid === rootId) return jsonRes(request, env, { error: 'Cannot modify Vault root.' }, 400);
        await assertInsideVault(token, rootId, fid);

        if (sub === 'content' && method === 'GET') {
          const upstream = await fetch(`${DRIVE_API}/files/${encodeURIComponent(fid)}?alt=media`, {
            headers: { Authorization: `Bearer ${token}` },
          });
          if (!upstream.ok) return jsonRes(request, env, { error: 'Download failed' }, upstream.status);
          const ct = upstream.headers.get('Content-Type') || 'application/octet-stream';
          const isPdf = ct.toLowerCase().includes('application/pdf');
          return new Response(upstream.body, {
            status: 200,
            headers: {
              'Content-Type': ct,
              'Cache-Control': 'private, no-store',
              'X-Content-Type-Options': 'nosniff',
              'Content-Security-Policy': isPdf
                ? "default-src 'self' blob: data:; object-src 'self' blob:; script-src 'none'; frame-ancestors 'self'"
                : "sandbox; default-src 'none'",
              ...corsHeaders(request, env),
            },
          });
        }
        if (!sub && method === 'PATCH') {
          const b = await request.json();
          await driveReq(token, `${DRIVE_API}/files/${encodeURIComponent(fid)}`, 'PATCH', {
            name: cleanName(b.name),
          });
          return jsonRes(request, env, { updated: fid });
        }
        if (!sub && method === 'DELETE') {
          await driveReq(token, `${DRIVE_API}/files/${encodeURIComponent(fid)}`, 'PATCH', {
            trashed: true,
          });
          return jsonRes(request, env, { deleted: fid });
        }
      }

      return jsonRes(request, env, { error: 'Not found' }, 404);
    } catch (e) {
      return jsonRes(request, env, { error: e.message || 'Server error' }, 500);
    }
  },
};
