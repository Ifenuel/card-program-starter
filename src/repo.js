/**
 * All SQL lives here. Nothing else in the app writes a query.
 * That is on purpose: one file to review, one file to replace if you
 * move from SQLite to Postgres.
 */
export class Repo {
  constructor(db) {
    this.db = db;
    this.q = {
      insertEvent: db.prepare(
        `INSERT INTO webhook_events (id, type, payload, status, received_at)
         VALUES (?, ?, ?, 'received', ?)
         ON CONFLICT (id) DO NOTHING`
      ),
      getEvent: db.prepare(`SELECT * FROM webhook_events WHERE id = ?`),
      processed: db.prepare(
        `UPDATE webhook_events
            SET status = 'processed', last_error = NULL, next_attempt_at = NULL,
                claimed_at = NULL, claimed_by = NULL
          WHERE id = ?`
      ),
      failed: db.prepare(
        `UPDATE webhook_events
            SET status = 'failed', attempts = ?, last_error = ?, next_attempt_at = ?,
                claimed_at = NULL, claimed_by = NULL
          WHERE id = ?`
      ),
      dead: db.prepare(
        `UPDATE webhook_events
            SET status = 'dead', attempts = ?, last_error = ?, next_attempt_at = NULL,
                claimed_at = NULL, claimed_by = NULL
          WHERE id = ?`
      ),
      /**
       * One statement does all of it: choose a row that is due, or a row whose
       * claim has gone stale, mark it as ours, and return it. SQLite makes the
       * statement atomic, so two workers calling this at the same moment cannot
       * both get the same row.
       */
      claim: db.prepare(
        `UPDATE webhook_events
            SET status = 'processing', claimed_at = ?, claimed_by = ?
          WHERE id = (
            SELECT id FROM webhook_events
             WHERE (status IN ('received', 'failed')
                    AND (next_attempt_at IS NULL OR next_attempt_at <= ?))
                OR (status = 'processing' AND claimed_at <= ?)
             ORDER BY received_at, id
             LIMIT 1
          )
          RETURNING *`
      ),
      reset: db.prepare(
        `UPDATE webhook_events
            SET status = 'received', attempts = 0, last_error = NULL, next_attempt_at = NULL,
                claimed_at = NULL, claimed_by = NULL
          WHERE id = ?`
      ),
      insertEntry: db.prepare(
        `INSERT INTO ledger_entries (event_id, kind, card_id, amount, currency, occurred_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (event_id, kind) DO NOTHING`
      ),
      entries: db.prepare(`SELECT * FROM ledger_entries ORDER BY occurred_at, event_id`),
      entriesByCard: db.prepare(`SELECT * FROM ledger_entries WHERE card_id = ?`),
      insertDead: db.prepare(
        `INSERT INTO dead_letters (event_id, reason, payload, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (event_id) DO NOTHING`
      ),
      recent: db.prepare(
        `SELECT * FROM webhook_events ORDER BY received_at DESC, id DESC LIMIT ?`
      ),
      deadLetters: db.prepare(`SELECT * FROM dead_letters ORDER BY created_at DESC`),
      counts: db.prepare(
        `SELECT status, COUNT(*) AS n FROM webhook_events GROUP BY status`
      ),
      oldestWaiting: db.prepare(
        `SELECT MIN(received_at) AS oldest FROM webhook_events
          WHERE status IN ('received', 'failed', 'processing')`
      ),
      ledgerSum: db.prepare(
        `SELECT kind, COUNT(*) AS n, COALESCE(SUM(amount), 0) AS total
           FROM ledger_entries GROUP BY kind`
      )
    };
  }

  insertEvent({ id, type, payload }) {
    const res = this.q.insertEvent.run(id, type, payload, new Date().toISOString());
    return { inserted: res.changes === 1 };
  }

  getEvent(id) {
    return this.q.getEvent.get(id) ?? null;
  }

  markProcessed(id) {
    this.q.processed.run(id);
  }

  markFailed(id, attempts, error, nextAttemptAt) {
    this.q.failed.run(attempts, String(error), nextAttemptAt, id);
  }

  markDead(id, attempts, error) {
    this.q.dead.run(attempts, String(error), id);
  }

  /**
   * Take one event, or return null when there is nothing to do.
   * @param {object} input
   * @param {string} input.owner      who is claiming it, for the log
   * @param {string} input.nowIso     current time
   * @param {number} [input.staleMs]  a claim older than this is taken again
   */
  claimNext({ owner, nowIso, staleMs = 30_000 }) {
    const staleBefore = new Date(new Date(nowIso).getTime() - staleMs).toISOString();
    const row = this.q.claim.get(nowIso, owner, nowIso, staleBefore);
    return row ?? null;
  }

  resetEvent(id) {
    return this.q.reset.run(id).changes === 1;
  }

  /** Returns { inserted }. A second write for the same event+kind is ignored. */
  addLedgerEntry({ eventId, kind, cardId, amount, currency, occurredAt }) {
    const res = this.q.insertEntry.run(eventId, kind, cardId, amount, currency, occurredAt);
    return { inserted: res.changes === 1 };
  }

  listLedger() {
    return this.q.entries.all();
  }

  listRecent(limit = 50) {
    return this.q.recent.all(limit);
  }

  totalsForCard(cardId) {
    const rows = this.q.entriesByCard.all(cardId);
    const totals = { authorized: 0, captured: 0, refunded: 0, reversed: 0 };
    for (const r of rows) {
      if (r.kind === 'authorization') totals.authorized += r.amount;
      if (r.kind === 'capture') totals.captured += r.amount;
      if (r.kind === 'refund') totals.refunded += r.amount;
      if (r.kind === 'reversal') totals.reversed += r.amount;
    }
    return totals;
  }

  addDeadLetter({ eventId, reason, payload }) {
    this.q.insertDead.run(eventId, String(reason), payload, new Date().toISOString());
  }

  listDeadLetters() {
    return this.q.deadLetters.all();
  }

  statusCounts() {
    const out = { received: 0, processing: 0, processed: 0, failed: 0, dead: 0 };
    for (const row of this.q.counts.all()) out[row.status] = row.n;
    return out;
  }

  oldestWaiting() {
    return this.q.oldestWaiting.get()?.oldest ?? null;
  }

  ledgerTotals() {
    const out = {};
    for (const row of this.q.ledgerSum.all()) out[row.kind] = { count: row.n, amount: row.total };
    return out;
  }
}
