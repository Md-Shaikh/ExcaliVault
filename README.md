# ExcaliVault

**ExcaliVault** is an open-source **Paper & Ink visual notebook and Google Drive file folio** built around [Excalidraw](https://github.com/excalidraw/excalidraw). Sketch multi-page architecture notebooks, record **voice notes** and **screen walkthrough clips** while explaining a diagram, archive one-click **PDF + editable `.excalidraw` snapshots**, and browse PDFs, Excel spreadsheets (`.xlsx` / `.csv`), and media inside a unified **File Vault**.

- **Live Zero-Login App:** https://md-shaikh.github.io/ExcaliVault/
- **License:** MIT (100% standalone, zero telemetry, self-hosted fonts & strict CSP)

---

## Highlights

- **Paper & Ink Notebook UI (Daylight + Dark Mode)** — Designed around editorial typography (`Newsreader` + `Plus Jakarta Sans`), warm archival paper surfaces, and an uncluttered left binder spine.
- **Three Storage & Cloud Modes Built Into the UI (`Cloud & Google Drive sync` dialog)**:
  1. **Direct Google Drive (Browser — Zero Server Required):** Paste your own Google Cloud OAuth Web Client ID right in the browser (works directly on GitHub Pages or `localhost`). Uses least-privilege `drive.file` scope so ExcaliVault only accesses the `ExcaliVault` folder it creates in your Drive, keeping tokens strictly in browser memory.
  2. **Self-Hosted Cloudflare Worker + D1 + Google Drive:** Deploy the included `worker/` backend for 24/7 D1 database sync and AES-256-GCM encrypted Google Drive refresh tokens (`PKCE S256` + folder-jailed Drive REST v3 proxy).
  3. **Offline Browser Storage (`IndexedDB`):** Instant zero-login workspace out of the box with portable `.json` backup/restore and one-click **"Copy local notebooks to Google Drive"**.
- **Pure-JS PDF Snapshot Engine (`src/pdf.ts`)** — Renders crisp white-paper PDFs alongside editable `.excalidraw` source files with zero duplicate clutter.
- **Voice & Screen Walkthrough Clips (`src/recorder.ts`)** — Capture microphone explanations or full screen + voiceover clips directly into the active notebook's folder.
- **Zero-Dependency Spreadsheet & PDF Reader (`src/xlsx.ts`)** — Preview `.pdf`, multi-sheet `.xlsx` (via browser `DecompressionStream('deflate-raw')`), `.csv`, audio/video, images, and Markdown/JSON inline without external viewers.

---

## Quick Start (Local Development)

```bash
git clone https://github.com/Md-Shaikh/ExcaliVault.git
cd ExcaliVault
npm install
npm run dev
```

Build the static bundle:

```bash
npm run build
```

---

## Connecting Google Drive

### Option A — Direct Browser Google Drive (No Server Needed)
1. Open the app (live on GitHub Pages or `http://localhost:5173`) and click **Google Drive / Setup** in the bottom-left binder spine.
2. In [Google Cloud Console](https://console.cloud.google.com/), enable the **Google Drive API** and create an **OAuth 2.0 Web Application Client ID** with your origin (e.g. `https://md-shaikh.github.io` or `http://localhost:5173`) under **Authorized JavaScript origins**.
3. Paste your Client ID (`*.apps.googleusercontent.com`) into the modal and click **Connect Google Drive**.

### Option B — Self-Hosted Cloudflare Worker + D1 (24/7 Background Sync)
1. Copy `worker/wrangler.example.jsonc` to `worker/wrangler.jsonc` and fill in your Cloudflare D1 `database_id`.
2. Apply the schema:
   ```bash
   npx wrangler d1 migrations apply excalivault-db --remote
   ```
3. Upload your secrets:
   ```bash
   npx wrangler secret put GOOGLE_CLIENT_ID
   npx wrangler secret put GOOGLE_CLIENT_SECRET
   npx wrangler secret put TOKEN_ENC_KEY
   ```
   *(Optional: set `ALLOWED_ORIGIN` in `wrangler.jsonc` and `WORKER_API_KEY` secret if connecting from an external static frontend.)*
4. Build and deploy:
   ```bash
   npm run build
   cd worker && npx wrangler deploy
   ```

---

## License

Released under the [MIT License](./LICENSE).
