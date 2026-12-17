import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import Database from "better-sqlite3";

export function createDatabase(filename = process.env.DATABASE_PATH || "./data/kudos.sqlite") {
  if (filename !== ":memory:") {
    const absolutePath = resolve(filename);
    mkdirSync(dirname(absolutePath), { recursive: true });
    filename = absolutePath;
  }

  const db = new Database(filename);
  db.pragma("foreign_keys = ON");
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      oidc_sub TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      email TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS kudos (
      id TEXT PRIMARY KEY,
      giver_user_id TEXT NOT NULL REFERENCES users(id),
      recipient_user_id TEXT NOT NULL REFERENCES users(id),
      message TEXT NOT NULL CHECK (length(trim(message)) BETWEEN 1 AND 240),
      is_visible BOOLEAN NOT NULL DEFAULT TRUE CHECK (is_visible IN (0, 1)),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS kudos_public_feed_order
      ON kudos (is_visible, created_at DESC);

    CREATE TABLE IF NOT EXISTS web_sessions (
      sid TEXT PRIMARY KEY,
      sess TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS web_sessions_expiry
      ON web_sessions (expires_at);
  `);

  return db;
}
