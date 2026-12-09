import { DatabaseSync } from 'node:sqlite';

/**
 * `amount` keeps the numeric value that the API returns in `amount.value`.
 * The schema says that is an integer in minor units: 1099 is $10.99 for USD.
 * The ISO currency code is stored next to it.
 *
 * `processing` is a claim. A worker sets it with a single atomic statement, so
 * two workers cannot take the same row. If a worker dies while holding a claim,
 * the claim ages out and another worker picks the row up again.
 */
const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS webhook_events (
  id              TEXT PRIMARY KEY,
  type            TEXT NOT NULL,
  payload         TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'received',
  attempts        INTEGER NOT NULL DEFAULT 0,
  received_at     TEXT NOT NULL,
  next_attempt_at TEXT,
  last_error      TEXT,
  claimed_at      TEXT,
  claimed_by      TEXT
);

CREATE INDEX IF NOT EXISTS idx_events_due
  ON webhook_events (status, next_attempt_at);

CREATE TABLE IF NOT EXISTS ledger_entries (
  event_id    TEXT NOT NULL,
  kind        TEXT NOT NULL,
  card_id     TEXT NOT NULL,
  amount      INTEGER NOT NULL,
  currency    TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  PRIMARY KEY (event_id, kind)
);

CREATE INDEX IF NOT EXISTS idx_ledger_card ON ledger_entries (card_id);

CREATE TABLE IF NOT EXISTS dead_letters (
  event_id   TEXT PRIMARY KEY,
  reason     TEXT NOT NULL,
  payload    TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`;

/** Add columns that an older database file may not have. */
function migrate(db) {
  const columns = db.prepare(`PRAGMA table_info(webhook_events)`).all().map((c) => c.name);
  if (!columns.includes('claimed_at')) db.exec(`ALTER TABLE webhook_events ADD COLUMN claimed_at TEXT`);
  if (!columns.includes('claimed_by')) db.exec(`ALTER TABLE webhook_events ADD COLUMN claimed_by TEXT`);
}

export function openDb(path = ':memory:') {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec(SCHEMA);
  migrate(db);
  return db;
}
