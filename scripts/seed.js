/**
 * Seeder for the demo.
 *
 * Seeds a database in the published notification shape, runs the worker and
 * the reconciliation, then prints what happened.
 *
 *   npm run seed && npm start
 */
import fs from 'node:fs';
import path from 'node:path';
import { openDb } from '../src/db.js';
import { Repo } from '../src/repo.js';
import { processEvent } from '../src/processor.js';
import { RetryWorker } from '../src/worker.js';
import { reconcile } from '../src/reconcile.js';

const dbPath = process.env.DB_PATH ?? './data/app.db';
fs.mkdirSync(path.dirname(dbPath), { recursive: true });
// Remove the write-ahead log and shared-memory files too. Deleting only the
// database leaves a WAL that belongs to it, and the next open fails with a
// disk I/O error.
for (const suffix of ['', '-wal', '-shm']) {
  const file = `${dbPath}${suffix}`;
  if (fs.existsSync(file)) fs.rmSync(file);
}

const repo = new Repo(openDb(dbPath));

const TS = Date.parse('2026-12-01T12:00:00Z');
const CUR = 'USD';

const money = (value) => ({ approvedAmount: { value, currency: CUR } });
// The published schema puts the card id on a payment event as `cardId`.
const card = (id) => ({ cardId: id });

const events = [
  ['evt_a1', 'PAYMENT_CARD_AUTHORIZATION_APPROVED', { ...card('card_ada'), ...money(12500) }],
  ['evt_a2', 'PAYMENT_CARD_CLEARED', { ...card('card_ada'), ...money(12500) }],
  ['evt_a3', 'PAYMENT_CARD_AUTHORIZATION_APPROVED', { ...card('card_ada'), ...money(4000) }],
  // Reversal after clearing: a refund, because settlementImpact is true.
  ['evt_a4', 'PAYMENT_CARD_AUTHORIZATION_REVERSED', {
    ...card('card_ada'),
    ...money(1500),
    settlementImpact: true
  }],

  ['evt_b1', 'PAYMENT_CARD_AUTHORIZATION_APPROVED', { ...card('card_bola'), ...money(9000) }],
  // One message, two effects.
  ['evt_b2', 'PAYMENT_CARD_AUTHORIZATION_AND_CLEAR_APPROVED', { ...card('card_bola'), ...money(9000) }],

  // Refund with no clearing behind it: parked for review.
  ['evt_c1', 'PAYMENT_CARD_AUTHORIZATION_REVERSED', {
    ...card('card_chidi'),
    ...money(3000),
    settlementImpact: true
  }],

  // Clearing larger than its authorization: parked for review.
  ['evt_d1', 'PAYMENT_CARD_AUTHORIZATION_APPROVED', { ...card('card_dayo'), ...money(2000) }],
  ['evt_d2', 'PAYMENT_CARD_CLEARED', { ...card('card_dayo'), ...money(5000) }],

  // Zero amount: parked for review.
  ['evt_e1', 'PAYMENT_CARD_AUTHORIZATION_APPROVED', { ...card('card_emeka'), ...money(0) }],

  // Verify-address handshake: acknowledged, no money.
  ['evt_f1', 'NOTIFICATION_ACTIVATION', { __typename: 'NotificationTargetActivationEvent', id: 'ntt_1' }],

  // An event we do not map: acknowledged, no money.
  ['evt_g1', 'PAYMENT_CARD_ACTIVATED', { __typename: 'PaymentCardActivatedEvent', id: 'card_1' }],

  // A payload whose amount path we do not know: parked, never guessed.
  ['evt_h1', 'PAYMENT_CARD_CLEARED', { ...card('card_hauwa'), mystery: { amount: 10 } }]
];

for (const [id, name, node] of events) {
  const payload = JSON.stringify({
    id,
    createdAt: '2026-12-01T10:00:00.000Z',
    name,
    node,
    extensions: { requestId: `req_${id}`, signatureTimestamp: TS }
  });
  repo.insertEvent({ id, type: name, payload });
}

// A controllable clock, so the demo reaches the parked state without waiting.
let clock = TS;
const worker = new RetryWorker({
  repo,
  processEvent,
  maxAttempts: 3,
  baseDelayMs: 1000,
  now: () => clock
});

for (let i = 0; i < 6; i += 1) {
  const r = worker.tick();
  clock += 60_000;
  if (r.examined === 0) break;
}

// The provider's view of the same day, out of step in two places: one clearing
// we never received, and one recorded 100 too low.
const provider = repo.listLedger().map((r) => ({
  eventId: r.event_id,
  kind: r.kind,
  cardId: r.card_id,
  amount: r.amount,
  currency: r.currency
}));

const low = provider.find((r) => r.eventId === 'evt_a2');
if (low) low.amount -= 100;
provider.push({ eventId: 'evt_missing', kind: 'capture', cardId: 'card_bola', amount: 2500, currency: CUR });

const report = reconcile({ ledger: repo.listLedger(), provider });
fs.writeFileSync('./data/reconciliation-report.json', JSON.stringify(report, null, 2));

console.log('Seeded', events.length, 'notifications');
console.log('Statuses:', repo.statusCounts());
console.log('Ledger rows:', repo.listLedger().length);
console.log(
  'Events:',
  repo.listRecent(20).map((e) => `${e.id}=${e.status}${e.last_error ? `(${e.last_error})` : ''}`)
);
console.log('Needs review:', repo.listDeadLetters().map((d) => `${d.event_id}: ${d.reason}`));
console.log('Reconciliation:', report.summary);
console.log('Report written to ./data/reconciliation-report.json');
