/**
 * Measures the two claims this project makes, on this machine:
 *   1. duplicate deliveries never double-post to the ledger
 *   2. single-process throughput for notification intake
 *
 * These are the only numbers to quote. They are local, not production.
 */
import { openDb } from '../src/db.js';
import { Repo } from '../src/repo.js';
import { processEvent } from '../src/processor.js';

const TS = Date.parse('2026-12-01T12:00:00Z');

function payloadFor(id, cardId, value) {
  return JSON.stringify({
    id,
    createdAt: '2026-12-01T10:00:00.000Z',
    name: 'PAYMENT_CARD_AUTHORIZATION_APPROVED',
    node: { cardId, approvedAmount: { value, currency: 'USD' } },
    extensions: { requestId: `req_${id}`, signatureTimestamp: TS }
  });
}

function insert(repo, id, cardId, value) {
  const payload = payloadFor(id, cardId, value);
  repo.insertEvent({ id, type: 'PAYMENT_CARD_AUTHORIZATION_APPROVED', payload });
  return repo.getEvent(id);
}

// 1. Duplicate delivery.
{
  const repo = new Repo(openDb());
  const originals = 1000;
  for (let i = 0; i < originals; i += 1) {
    const event = insert(repo, `evt_${i}`, `card_${i}`, 500);
    processEvent({ repo, event });
  }

  const started = performance.now();
  const deliveries = 5000;
  let duplicatesAccepted = 0;
  for (let i = 0; i < deliveries; i += 1) {
    const id = `evt_${i % originals}`;
    const { inserted } = repo.insertEvent({
      id,
      type: 'PAYMENT_CARD_AUTHORIZATION_APPROVED',
      payload: payloadFor(id, `card_${i % originals}`, 500)
    });
    if (!inserted) duplicatesAccepted += 1;
    else processEvent({ repo, event: repo.getEvent(id) });
  }
  const ms = performance.now() - started;

  console.log(
    JSON.stringify(
      {
        test: 'duplicate_delivery',
        uniqueEvents: originals,
        deliveries,
        duplicatesAccepted,
        ledgerRows: repo.listLedger().length,
        doublePostings: Math.max(0, repo.listLedger().length - originals),
        ms: Number(ms.toFixed(1))
      },
      null,
      2
    )
  );
}

// 2. Intake throughput with unique events.
{
  const repo = new Repo(openDb());
  const total = 5000;
  const started = performance.now();
  for (let i = 0; i < total; i += 1) {
    const id = `evt_t_${i}`;
    repo.insertEvent({
      id,
      type: 'PAYMENT_CARD_AUTHORIZATION_APPROVED',
      payload: payloadFor(id, `card_${i}`, 1000)
    });
    processEvent({ repo, event: repo.getEvent(id) });
  }
  const ms = performance.now() - started;

  console.log(
    JSON.stringify(
      {
        test: 'intake_throughput',
        events: total,
        ledgerRows: repo.listLedger().length,
        ms: Number(ms.toFixed(1)),
        eventsPerSecond: Math.round(total / (ms / 1000))
      },
      null,
      2
    )
  );
}
