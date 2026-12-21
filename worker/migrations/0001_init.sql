-- ExcaliVault Self-Hosted Cloud Schema (Cloudflare D1)

CREATE TABLE IF NOT EXISTS ev_drive_auth (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL DEFAULT '',
  enc_refresh_token TEXT NOT NULL,
  iv TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT '',
  root_folder_id TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS ev_sessions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  scene TEXT NOT NULL DEFAULT '{"elements":[]}',
  files TEXT NOT NULL DEFAULT '{}',
  version INTEGER NOT NULL DEFAULT 1,
  folder_id TEXT NOT NULL DEFAULT '',
  pdf_file_id TEXT NOT NULL DEFAULT '',
  json_file_id TEXT NOT NULL DEFAULT '',
  vault_saved_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
