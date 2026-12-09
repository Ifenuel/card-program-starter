import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { Repo } from '../src/repo.js';
import { processEvent } from '../src/processor.js';
import { RetryWorker } from '../src/worker.js';

/**
 * The clock is controlled so retry backoff can be advanced on purpose.
 * A frozen clock would make every retry wait for ever.
 */
function boot() {
  let clock = Date.parse('2026-12-01T12:00:00Z');
  const repo = new Repo(openDb());
  const worker = new RetryWorker({
    repo,
    processEvent,
    baseDelayMs: 1000,
    maxAttempts: 3,
    now: () => clock
  });
  const tick = () => {
    const result = worker.tick();
    clock += 60_000;
    return result;
  };
  return { repo, tick };
}

function store(repo, id, name, node) {
  const payload = JSON.stringify({
    id,
    createdAt: '2026-12-01T10:00:00.000Z',
    name,
    node,
    extensions: { requestId: 'req_1', signatureTimestamp: Date.parse('2026-12-01T10:00:00Z') }
  });
  repo.insertEvent({ id, type: name, payload });
  return repo.getEvent(id);
}

const card = 'card_1';

const authNode = (value = 5000) => ({
  cardId: card,
  approvedAmount: { value, currency: 'USD' }
});

test('authorization then clearing is accepted', () => {
  const { repo } = boot();
  processEvent({ repo, event: store(repo, 'e1', 'PAYMENT_CARD_AUTHORIZATION_APPROVED', authNode(5000)) });
  processEvent({ repo, event: store(repo, 'e2', 'PAYMENT_CARD_CLEARED', authNode(3000)) });

  assert.deepEqual(repo.totalsForCard(card), {
    authorized: 5000,
    captured: 3000,
    refunded: 0,
    reversed: 0
  });
});

test('one event can carry two effects', () => {
  const { repo } = boot();
  const result = processEvent({
    repo,
    event: store(repo, 'e1', 'PAYMENT_CARD_AUTHORIZATION_AND_CLEAR_APPROVED', authNode(1800))
  });

  assert.deepEqual(result.effects, ['authorization', 'capture']);
  assert.equal(repo.listLedger().length, 2);
  assert.equal(repo.totalsForCard(card).captured, 1800);
});

test('a clearing larger than the authorization is parked for review', () => {
  const { repo, tick } = boot();
  processEvent({ repo, event: store(repo, 'e1', 'PAYMENT_CARD_AUTHORIZATION_APPROVED', authNode(1000)) });
  store(repo, 'e2', 'PAYMENT_CARD_CLEARED', authNode(9000));

  tick();
  tick();
  tick();

  const after = repo.getEvent('e2');
  assert.equal(after.status, 'dead');
  assert.equal(after.last_error, 'capture_exceeds_authorization');
  assert.equal(repo.listDeadLetters().length, 1);
  assert.equal(repo.totalsForCard(card).captured, 0);
});

test('a clearing that arrives before its authorization is retried, then parked', () => {
  const { repo, tick } = boot();
  store(repo, 'e1', 'PAYMENT_CARD_CLEARED', authNode(500));

  tick();
  assert.equal(repo.getEvent('e1').status, 'failed');
  assert.equal(repo.getEvent('e1').attempts, 1);

  tick();
  tick();
  assert.equal(repo.getEvent('e1').status, 'dead');
  assert.equal(repo.listDeadLetters()[0].reason, 'capture_without_authorization');
});

test('a refund larger than what was captured is parked for review', () => {
  const { repo, tick } = boot();
  processEvent({ repo, event: store(repo, 'e1', 'PAYMENT_CARD_AUTHORIZATION_APPROVED', authNode(1000)) });
  processEvent({ repo, event: store(repo, 'e2', 'PAYMENT_CARD_CLEARED', authNode(400)) });
  store(repo, 'e3', 'PAYMENT_CARD_AUTHORIZATION_REVERSED', {
    cardId: card,
    approvedAmount: { value: 900, currency: 'USD' },
    settlementImpact: true
  });

  tick();
  tick();
  tick();
  assert.equal(repo.getEvent('e3').status, 'dead');
  assert.equal(repo.getEvent('e3').last_error, 'refund_exceeds_captured');
});

test('a reversal after clearing becomes a refund', () => {
  const { repo } = boot();
  processEvent({ repo, event: store(repo, 'e1', 'PAYMENT_CARD_AUTHORIZATION_APPROVED', authNode(1000)) });
  processEvent({ repo, event: store(repo, 'e2', 'PAYMENT_CARD_CLEARED', authNode(1000)) });
  const result = processEvent({
    repo,
    event: store(repo, 'e3', 'PAYMENT_CARD_AUTHORIZATION_REVERSED', {
      cardId: card,
      approvedAmount: { value: 600, currency: 'USD' },
      settlementImpact: true
    })
  });

  assert.deepEqual(result.effects, ['refund']);
  assert.equal(repo.totalsForCard(card).refunded, 600);
});

test('a reversal before clearing releases the hold, not money', () => {
  const { repo } = boot();
  processEvent({ repo, event: store(repo, 'e1', 'PAYMENT_CARD_AUTHORIZATION_APPROVED', authNode(1000)) });
  const result = processEvent({
    repo,
    event: store(repo, 'e2', 'PAYMENT_CARD_AUTHORIZATION_REVERSED', {
      cardId: card,
      approvedAmount: { value: 400, currency: 'USD' },
      settlementImpact: false
    })
  });

  assert.deepEqual(result.effects, ['reversal']);
  assert.equal(repo.totalsForCard(card).refunded, 0);
  assert.equal(repo.totalsForCard(card).reversed, 400);
});

test('a payload whose amount path is unknown is parked, never guessed', () => {
  const { repo, tick } = boot();
  store(repo, 'e1', 'PAYMENT_CARD_CLEARED', { cardId: card, mystery: { amount: 10 } });

  tick();
  tick();
  tick();
  assert.equal(repo.getEvent('e1').status, 'dead');
  assert.equal(repo.getEvent('e1').last_error, 'unmapped_amount_path');
  assert.equal(repo.listLedger().length, 0);
});

test('a zero amount is parked', () => {
  const { repo, tick } = boot();
  store(repo, 'e1', 'PAYMENT_CARD_AUTHORIZATION_APPROVED', authNode(0));

  tick();
  tick();
  tick();
  assert.equal(repo.getEvent('e1').last_error, 'invalid_amount');
});

test('replaying a parked event works once the cause is fixed', () => {
  const { repo, tick } = boot();
  store(repo, 'e1', 'PAYMENT_CARD_CLEARED', authNode(700));
  tick();
  tick();
  tick();
  assert.equal(repo.getEvent('e1').status, 'dead');

  processEvent({ repo, event: store(repo, 'e2', 'PAYMENT_CARD_AUTHORIZATION_APPROVED', authNode(700)) });
  repo.resetEvent('e1');
  tick();

  assert.equal(repo.getEvent('e1').status, 'processed');
  assert.equal(repo.totalsForCard(card).captured, 700);
});
