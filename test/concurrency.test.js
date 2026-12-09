import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { openDb } from '../src/db.js';
import { Repo } from '../src/repo.js';

const WORKER = 'scripts/fixtures/claim-worker.js';

function tempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-claim-'));
  return path.join(dir, 'app.db');
}

function payload(id, value = 100) {
  return JSON.stringify({
    id,
    createdAt: '2026-12-01T10:00:00.000Z',
    name: 'PAYMENT_CARD_AUTHORIZATION_APPROVED',
    node: {
      __typename: 'PaymentCardAuthorizationApprovedEvent',
      id: `auth_${id}`,
      cardId: 'card_1',
      approvedAmount: { value, currency: 'USD' }
    },
    extensions: { requestId: 'req_1', signatureTimestamp: Date.now() }
  });
}

function seed(repo, n) {
  for (let i = 0; i < n; i += 1) {
    const id = `evt_${String(i).padStart(4, '0')}`;
    repo.insertEvent({ id, type: 'PAYMENT_CARD_AUTHORIZATION_APPROVED', payload: payload(id) });
  }
}

function runWorker(dbPath, owner, mode = 'ok', staleMs = 5000) {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [WORKER, dbPath, owner, mode, String(staleMs)],
      { cwd: process.cwd() },
      (error, stdout) => {
        const code = error ? error.code : 0;
        if (error && code !== 99) return reject(error);
        resolve({ code, handled: Number(stdout.trim() || 0) });
      }
    );
  });
}

test('two connections never claim the same event', () => {
  const dbPath = tempDb();
  const a = new Repo(openDb(dbPath));
  const b = new Repo(openDb(dbPath));
  seed(a, 3);

  const nowIso = new Date().toISOString();
  const first = a.claimNext({ owner: 'a', nowIso, staleMs: 5000 });
  const second = b.claimNext({ owner: 'b', nowIso, staleMs: 5000 });
  const third = a.claimNext({ owner: 'a', nowIso, staleMs: 5000 });

  assert.ok(first && second && third);
  const ids = [first.id, second.id, third.id];
  assert.equal(new Set(ids).size, 3, `claimed twice: ${ids.join(',')}`);
  assert.equal(a.claimNext({ owner: 'a', nowIso, staleMs: 5000 }), null);
});

test('four processes split the work and post each event once', async () => {
  const dbPath = tempDb();
  const setup = new Repo(openDb(dbPath));
  const total = 120;
  seed(setup, total);

  const results = await Promise.all(
    ['w1', 'w2', 'w3', 'w4'].map((owner) => runWorker(dbPath, owner))
  );

  const handled = results.reduce((sum, r) => sum + r.handled, 0);
  const check = new Repo(openDb(dbPath));
  const counts = check.statusCounts();
  const ledger = check.listLedger();

  assert.equal(handled, total, 'every event was handled exactly once');
  assert.equal(counts.processed, total);
  assert.equal(counts.processing, 0);
  assert.equal(ledger.length, total);
  assert.equal(ledger.reduce((s, r) => s + r.amount, 0), total * 100);
});

test('a claim left by a dead worker is taken again after the stale window', () => {
  const dbPath = tempDb();
  const repo = new Repo(openDb(dbPath));
  seed(repo, 1);

  const claimed = repo.claimNext({ owner: 'dead', nowIso: new Date().toISOString(), staleMs: 60_000 });
  assert.ok(claimed);

  // Nobody else may take it while the claim is fresh.
  const tooSoon = repo.claimNext({
    owner: 'alive',
    nowIso: new Date(Date.now() + 1000).toISOString(),
    staleMs: 60_000
  });
  assert.equal(tooSoon, null);

  // A minute later the claim is stale and the work is available again.
  const later = new Date(Date.now() + 61_000).toISOString();
  const recovered = repo.claimNext({ owner: 'alive', nowIso: later, staleMs: 60_000 });
  assert.equal(recovered?.id, claimed.id);
  assert.equal(recovered.claimed_by, 'alive');
});

test('a crash between the ledger write and the ack posts no money twice', async () => {
  const dbPath = tempDb();
  const repo = new Repo(openDb(dbPath));
  seed(repo, 1);

  const crashed = await runWorker(dbPath, 'doomed', 'crash');
  assert.equal(crashed.code, 99, 'the worker died on purpose');

  const afterCrash = new Repo(openDb(dbPath));
  assert.equal(afterCrash.listLedger().length, 1, 'the money write survived');
  assert.equal(afterCrash.getEvent('evt_0000').status, 'processing', 'the event was not acked');

  const restarted = await runWorker(dbPath, 'restarted', 'ok', 0);
  assert.equal(restarted.handled, 1, 'the stale claim was picked up');

  const final = new Repo(openDb(dbPath));
  assert.equal(final.listLedger().length, 1, 'still one row');
  assert.equal(final.getEvent('evt_0000').status, 'processed');
});
