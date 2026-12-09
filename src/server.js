import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { openDb } from './db.js';
import { Repo } from './repo.js';
import { verifySignature, checkTimestamp } from './signature.js';
import { processEvent } from './processor.js';
import { RetryWorker } from './worker.js';
import { page } from './ops.js';

function readReport(reportPath) {
  if (!reportPath) return null;
  try {
    return JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  } catch {
    return null;
  }
}

function listFrom(value) {
  return (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function createApp({ repo, secrets, previousSecrets = [], allowCaptureWithoutAuth = false }) {
  const app = express();
  app.disable('x-powered-by');

  app.get('/health', (_req, res) => res.json({ ok: true }));

  // Plain text, in the shape a scraper expects. No dependency needed.
  app.get('/metrics', (_req, res) => {
    const counts = repo.statusCounts();
    const lines = [];
    for (const [status, n] of Object.entries(counts)) {
      lines.push(`card_events{status="${status}"} ${n}`);
    }
    lines.push(`card_dead_letters ${counts.dead}`);
    for (const [kind, v] of Object.entries(repo.ledgerTotals())) {
      lines.push(`card_ledger_rows{kind="${kind}"} ${v.count}`);
      lines.push(`card_ledger_amount{kind="${kind}"} ${v.amount}`);
    }
    const oldest = repo.oldestWaiting();
    const ageSeconds = oldest ? Math.max(0, Math.round((Date.now() - Date.parse(oldest)) / 1000)) : 0;
    lines.push(`card_oldest_waiting_seconds ${ageSeconds}`);
    res.type('text/plain; version=0.0.4').send(`${lines.join('\n')}\n`);
  });

  // Raw body only. The signature covers the exact bytes received.
  app.post(
    '/webhooks/highnote',
    express.raw({ type: () => true, limit: '1mb' }),
    (req, res) => {
      const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';

      const signature = verifySignature({
        header: req.get('highnote-signature'),
        body: raw,
        secrets,
        previousSecrets
      });
      if (!signature.ok) return res.status(401).json({ error: signature.reason });

      let payload;
      try {
        payload = JSON.parse(raw);
      } catch {
        return res.status(400).json({ error: 'invalid_json' });
      }

      // The timestamp lives inside the payload, not in the header.
      const time = checkTimestamp(payload);
      if (!time.ok) return res.status(401).json({ error: time.reason });

      if (!payload?.id || !payload?.name) {
        return res.status(400).json({ error: 'missing_event_id_or_name' });
      }

      const { inserted } = repo.insertEvent({
        id: String(payload.id),
        type: String(payload.name),
        payload: raw
      });

      // Duplicate delivery: acknowledge, change nothing.
      if (!inserted) return res.status(200).json({ ok: true, duplicate: true });

      // Store first, process now, and let the worker own any failure.
      try {
        processEvent({ repo, event: repo.getEvent(String(payload.id)), allowCaptureWithoutAuth });
        repo.markProcessed(String(payload.id));
        return res.status(200).json({ ok: true, processed: true });
      } catch (error) {
        repo.markFailed(String(payload.id), 0, error.message, new Date().toISOString());
        return res.status(200).json({ ok: true, queued_for_retry: true });
      }
    }
  );

  app.get('/ops', (_req, res) => {
    res.type('html').send(
      page({
        counts: repo.statusCounts(),
        events: repo.listRecent(50),
        deadLetters: repo.listDeadLetters(),
        lastReconcile: readReport(app.locals.reportPath)
      })
    );
  });

  app.use(express.urlencoded({ extended: false }));

  app.post('/ops/replay', (req, res) => {
    const id = String(req.body?.id ?? '');
    if (id) repo.resetEvent(id);
    res.redirect('/ops');
  });

  return app;
}

export function start() {
  const port = Number(process.env.PORT ?? 3000);
  const secrets = listFrom(process.env.HIGHNOTE_SIGNING_KEYS ?? 'test_signing_key_change_me');
  const previousSecrets = listFrom(process.env.HIGHNOTE_PREVIOUS_SIGNING_KEYS);
  const dbPath = process.env.DB_PATH ?? './data/app.db';

  fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  const repo = new Repo(openDb(dbPath));
  const app = createApp({ repo, secrets, previousSecrets });
  app.locals.reportPath = process.env.REPORT_PATH ?? './data/reconciliation-report.json';

  const worker = new RetryWorker({
    repo,
    processEvent,
    staleMs: Number(process.env.CLAIM_STALE_MS ?? 30_000),
    allowCaptureWithoutAuth: process.env.ALLOW_CAPTURE_WITHOUT_AUTH === 'true',
    crashAfterLedger: process.env.CRASH_AFTER_LEDGER === '1'
  }).start(500);

  const server = app.listen(port, '0.0.0.0', () => {
    console.log(`ops dashboard: http://localhost:${port}/ops`);
    console.log(`webhook:       POST http://localhost:${port}/webhooks/highnote`);
  });

  const shutdown = () => {
    worker.stop();
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  return { app, server, repo, worker };
}

if (import.meta.url === `file://${process.argv[1]}`) start();
