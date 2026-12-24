import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import path from 'node:path'

export function openDatabase(config) {
  fs.mkdirSync(config.dataDir, { recursive: true })
  const db = new DatabaseSync(path.join(config.dataDir, 'cloud.sqlite'))
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS snapshots (
      device_id TEXT PRIMARY KEY,
      name TEXT NOT NULL DEFAULT '',
      snapshot_json TEXT NOT NULL,
      digest TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS images (
      hash TEXT PRIMARY KEY,
      ext TEXT NOT NULL,
      mime TEXT NOT NULL,
      size INTEGER NOT NULL,
      uploaded_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS recognitions (
      device_id TEXT NOT NULL,
      sample_id TEXT NOT NULL,
      recognition_json TEXT,
      code TEXT,
      source TEXT,
      reviewed_at TEXT,
      updated_at TEXT NOT NULL,
      updated_by TEXT,
      PRIMARY KEY (device_id, sample_id)
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      reviewer TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS invites (
      code TEXT PRIMARY KEY,
      created_at TEXT NOT NULL,
      note TEXT
    );
  `)
  return db
}

export function rowToSnapshot(row) {
  if (!row) return null
  return {
    id: row.device_id,
    name: row.name,
    snapshot: JSON.parse(row.snapshot_json),
    digest: row.digest,
    updatedAt: row.updated_at,
  }
}
