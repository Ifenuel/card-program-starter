import test from 'node:test';
import assert from 'node:assert/strict';
import { reconcile, toCsv } from '../src/reconcile.js';

const row = (eventId, kind, amount, cardId = 'card_1') => ({
  eventId,
  kind,
  cardId,
  amount,
  currency: 'USD'
});

test('a clean day reconciles with no differences', () => {
  const ledger = [row('e1', 'authorization', 5000), row('e2', 'capture', 5000)];
  const provider = [row('e1', 'authorization', 5000), row('e2', 'capture', 5000)];

  const report = reconcile({ ledger, provider });
  assert.equal(report.summary.matched, 2);
  assert.equal(report.summary.missingInLedger, 0);
  assert.equal(report.summary.missingAtProvider, 0);
  assert.equal(report.summary.amountMismatch, 0);
  assert.equal(report.summary.netDifference, 0);
});

test('a transaction the provider has but we never recorded is named', () => {
  const report = reconcile({
    ledger: [row('e1', 'authorization', 5000)],
    provider: [row('e1', 'authorization', 5000), row('e2', 'capture', 2000)]
  });
  assert.equal(report.summary.missingInLedger, 1);
  assert.equal(report.missingInLedger[0].eventId, 'e2');
});

test('a transaction we recorded but the provider does not have is named', () => {
  const report = reconcile({
    ledger: [row('e1', 'authorization', 5000), row('e3', 'refund', 500)],
    provider: [row('e1', 'authorization', 5000)]
  });
  assert.equal(report.summary.missingAtProvider, 1);
  assert.equal(report.missingAtProvider[0].eventId, 'e3');
});

test('an amount difference is reported with its sign', () => {
  const report = reconcile({
    ledger: [row('e1', 'capture', 4000)],
    provider: [row('e1', 'capture', 4500)]
  });
  assert.equal(report.summary.amountMismatch, 1);
  assert.equal(report.amountMismatch[0].difference, 500);
  assert.equal(report.summary.netDifference, 500);
});

test('raw database rows reconcile against camelCase provider rows', () => {
  // Regression: comparing snake_case rows to camelCase rows once made every
  // row look missing, and the report still looked plausible.
  const ledger = [
    { event_id: 'e1', kind: 'authorization', card_id: 'card_1', amount: 5000, currency: 'USD' },
    { event_id: 'e2', kind: 'capture', card_id: 'card_1', amount: 5000, currency: 'USD' }
  ];
  const provider = [row('e1', 'authorization', 5000), row('e2', 'capture', 5000)];

  const report = reconcile({ ledger, provider });
  assert.equal(report.summary.matched, 2);
  assert.equal(report.summary.missingInLedger, 0);
  assert.equal(report.summary.missingAtProvider, 0);
});

test('the CSV export has one line per difference plus a header', () => {
  const csv = toCsv(
    reconcile({
      ledger: [row('e1', 'capture', 4000)],
      provider: [row('e1', 'capture', 4500), row('e9', 'refund', 100)]
    })
  );
  const lines = csv.trim().split('\n');
  assert.equal(lines.length, 3);
  assert.match(lines[1], /missing_in_ledger/);
  assert.match(lines[2], /amount_mismatch/);
});
