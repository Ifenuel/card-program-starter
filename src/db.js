import { DatabaseSync } from 'node:sqlite';

/**
 * `amount` keeps the numeric value that the API returns in `amount.value`.
 * The schema says that is an integer in minor units: 1099 is $10.99 for USD.
 * The ISO currency code is stored next to it.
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
  last_error      TEXT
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

export function openDb(path = ':memory:') {
  const db = new DatabaseSync(path);
  db.exec(SCHEMA);
  return db;
}
