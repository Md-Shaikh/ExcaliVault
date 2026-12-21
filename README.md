# ExcaliVault

> **Multi-Session Excalidraw War-Room with Voice & Screen Narration, Instant PDF Export, and an Integrated Folder & Spreadsheet Vault.**

- **Live Zero-Login Web Demo:** [https://md-shaikh.github.io/ExcaliVault/](https://md-shaikh.github.io/ExcaliVault/)
- **Case Study:** [https://www.mdshaikh.online/projects/excalivault.html](https://www.mdshaikh.online/projects/excalivault.html)
- **License:** MIT

---

## Why ExcaliVault?

Free `excalidraw.com` is brilliant for a quick sketch, but only keeps **one active canvas** in browser storage at a time — with no multi-board project sidebar, no way to attach voice or screen-walkthrough recordings to a diagram, and no structured folder vault for exported PDFs and reference spreadsheets.

**ExcaliVault** wraps `@excalidraw/excalidraw` into a tactical, zero-distraction war-room with two interchangeable storage engines:

1. **Instant Browser Edition (Zero Login / Offline-First):** Runs 100% client-side via **IndexedDB** (`excalivault_v1`). Create unlimited boards, record voice/screen walkthroughs, archive crisp PDFs + editable `.excalidraw` files into per-session folders, and preview PDFs, `.xlsx` Excel workbooks, `.csv` tables, images, and recordings inline.
2. **Self-Hosted Cloud Edition (`$0/month` Cloudflare Workers + D1 + Google Drive):** Deploy the included `worker/` backend to keep editable canvases synced across devices in Cloudflare D1 while pushing PDFs, `.excalidraw` snapshots, and recordings directly into an `ExcaliVault` folder in your own Google Drive.

---

## Features

- **Multi-Board Excalidraw Sidebar:** Instant board creation, live search, inline renaming, and 1.1s debounced auto-save.
- **In-Place PDF + `.excalidraw` Archiving:** Click **`SAVE PDF TO VAULT ▸`** to render a crisp, high-DPI PDF alongside the raw editable `.excalidraw` JSON inside the board's dedicated Vault folder. Re-saving overwrites in place (no `idea (1).pdf`, `idea (2).pdf` clutter).
- **Voice Notes (`🎙 VOICE`) & Screen Walkthroughs (`🖥 SCREEN` + `MIC`):** Record audio explanations or full desktop/tab walkthroughs with mixed microphone voiceover directly into the board's folder.
- **Built-In Folder & Spreadsheet Vault (`▣ FOLDER VAULT`):**
  - Drag-and-drop file uploads, subfolder creation, breadcrumb navigation, rename, download, and delete.
  - **Zero-dependency `.xlsx` & `.csv` Table Previewer:** Uses the browser's native `DecompressionStream('deflate-raw')` + `DOMParser` to preview multi-sheet Excel workbooks inline without `eval` or external CDNs.
  - **Inline PDF, Audio, Video, Image & Markdown Previews** + 1-click **`OPEN IN CANVAS ▸`** on `.excalidraw` files.
- **4 Phosphor Accent Channels:** Switch live between `Amber`, `Phosphor`, `Ice`, and `Crimson`, plus 1-click JSON workspace backup & restore.
- **Strict Security Architecture:**
  - 100% self-hosted Excalidraw fonts (zero runtime CDN requests to `esm.sh` or `unpkg`).
  - Cloud mode uses OAuth 2.0 **Authorization Code + PKCE (`S256`)**, Web Crypto **AES-256-GCM** encrypted refresh tokens at rest in D1, and Google's least-privilege **`drive.file`** scope (cannot read or modify pre-existing personal Drive files).

---

## Quick Start (Local Browser Mode)

```bash
git clone https://github.com/Md-Shaikh/ExcaliVault.git
cd ExcaliVault
npm install
npm run dev
```

Build static production files (`dist/`):

```bash
npm run build
```

---

## Optional: Self-Host on Cloudflare Workers + D1 + Google Drive (`$0/month`)

1. Create a D1 database and copy `worker/wrangler.example.jsonc` to `worker/wrangler.jsonc`:
   ```bash
   npx wrangler d1 create excalivault-db
   npx wrangler d1 execute excalivault-db --remote --file=./worker/migrations/0001_init.sql --config ./worker/wrangler.jsonc
   ```
2. In [Google Cloud Console](https://console.cloud.google.com/), enable **Google Drive API** and create a **Web application** OAuth client with Authorized Redirect URI:
   `https://<your-domain>/api/excalivault/drive/auth/callback`
3. Upload your secrets (never commit secrets to Git):
   ```bash
   node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64'))" | npx wrangler secret put TOKEN_ENC_KEY --config ./worker/wrangler.jsonc
   npx wrangler secret put GOOGLE_CLIENT_ID --config ./worker/wrangler.jsonc
   npx wrangler secret put GOOGLE_CLIENT_SECRET --config ./worker/wrangler.jsonc
   ```
4. Build and deploy:
   ```bash
   npm run build
   npx wrangler deploy --config ./worker/wrangler.jsonc
   ```

---

## Author

Built by **MD Shaikh (Muhammad Shaikh)** — [mdshaikh.online](https://www.mdshaikh.online/) · [@Md-Shaikh](https://github.com/Md-Shaikh)
