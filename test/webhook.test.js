import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { Repo } from '../src/repo.js';
import { createApp } from '../src/server.js';
import { computeSignature } from '../src/signature.js';

const KEY = 'whsec_test_key';
const PREVIOUS_KEY = 'whsec_old_key';

async function boot(extra = {}) {
  const repo = new Repo(openDb());
  const app = createApp({ repo, secrets: [KEY], ...extra });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { repo, base, close: () => new Promise((r) => server.close(r)) };
}

/** A payload in the published delivery shape. */
function envelope(name, node, { id = 'evt_1', timestamp = Date.now(), extensions = {} } = {}) {
  return JSON.stringify({
    id,
    createdAt: '2026-12-01T10:00:00.000Z',
    name,
    node,
    extensions: { requestId: 'req_1', signatureTimestamp: timestamp, ...extensions }
  });
}

function authorizationNode(cardId = 'card_1', value = 2500) {
  return {
    __typename: 'PaymentCardAuthorizationApprovedEvent',
    id: 'auth_1',
    cardId,
    approvedAmount: { value, currency: 'USD' }
  };
}

async function post(base, body, { header } = {}) {
  return fetch(`${base}/webhooks/highnote`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'highnote-signature': header ?? computeSignature(KEY, body)
    },
    body
  });
}

test('a signed event in the published shape is stored and processed once', async () => {
  const { repo, base, close } = await boot();
  try {
    const res = await post(base, envelope('PAYMENT_CARD_AUTHORIZATION_APPROVED', authorizationNode()));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, processed: true });
    assert.equal(repo.listLedger().length, 1);
    assert.equal(repo.getEvent('evt_1').status, 'processed');
    assert.equal(repo.listLedger()[0].kind, 'authorization');
    assert.equal(repo.listLedger()[0].card_id, 'card_1');
    assert.equal(repo.listLedger()[0].amount, 2500);
  } finally {
    await close();
  }
});

test('the same event delivered twice changes nothing the second time', async () => {
  const { repo, base, close } = await boot();
  try {
    const body = envelope('PAYMENT_CARD_AUTHORIZATION_APPROVED', authorizationNode(), { id: 'evt_dup' });
    const first = await post(base, body);
    const second = await post(base, body);

    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.deepEqual(await second.json(), { ok: true, duplicate: true });
    assert.equal(repo.listLedger().length, 1);
  } finally {
    await close();
  }
});

test('ten deliveries of one event still leave one ledger row', async () => {
  const { repo, base, close } = await boot();
  try {
    const body = envelope('PAYMENT_CARD_AUTHORIZATION_APPROVED', authorizationNode(), { id: 'evt_10x' });
    for (let i = 0; i < 10; i += 1) await post(base, body);
    assert.equal(repo.listLedger().length, 1);
  } finally {
    await close();
  }
});

test('a rotation window with two signatures accepts the valid one', async () => {
  const { repo, base, close } = await boot({ previousSecrets: [PREVIOUS_KEY] });
  try {
    const body = envelope('PAYMENT_CARD_AUTHORIZATION_APPROVED', authorizationNode(), { id: 'evt_rotate' });
    const header = `${computeSignature(PREVIOUS_KEY, body)},${computeSignature(KEY, body)}`;
    const res = await post(base, body, { header });
    assert.equal(res.status, 200);
    assert.equal(repo.listLedger().length, 1);
  } finally {
    await close();
  }
});

test('a signature from a retired key with no rotation window is refused', async () => {
  const { repo, base, close } = await boot();
  try {
    const body = envelope('PAYMENT_CARD_AUTHORIZATION_APPROVED', authorizationNode(), { id: 'evt_oldkey' });
    const res = await post(base, body, { header: computeSignature(PREVIOUS_KEY, body) });
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { error: 'bad_signature' });
    assert.equal(repo.listLedger().length, 0);
  } finally {
    await close();
  }
});

test('a bad signature is rejected and nothing is stored', async () => {
  const { repo, base, close } = await boot();
  try {
    const body = envelope('PAYMENT_CARD_AUTHORIZATION_APPROVED', authorizationNode(), { id: 'evt_bad' });
    const res = await post(base, body, { header: '0'.repeat(64) });
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { error: 'bad_signature' });
    assert.equal(repo.getEvent('evt_bad'), null);
  } finally {
    await close();
  }
});

test('a missing signature is rejected', async () => {
  const { base, close } = await boot();
  try {
    const res = await fetch(`${base}/webhooks/highnote`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: envelope('PAYMENT_CARD_AUTHORIZATION_APPROVED', authorizationNode(), { id: 'evt_nosig' })
    });
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { error: 'missing_signature' });
  } finally {
    await close();
  }
});

test('an old payload is refused by the payload timestamp', async () => {
  const { repo, base, close } = await boot();
  try {
    const old = Date.now() - 20 * 60 * 1000;
    const body = envelope('PAYMENT_CARD_AUTHORIZATION_APPROVED', authorizationNode(), {
      id: 'evt_old',
      timestamp: old
    });
    const res = await post(base, body);
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { error: 'timestamp_out_of_tolerance' });
    assert.equal(repo.listLedger().length, 0);
  } finally {
    await close();
  }
});

test('a payload with no signature timestamp is refused', async () => {
  const { base, close } = await boot();
  try {
    const body = JSON.stringify({
      id: 'evt_nots',
      name: 'PAYMENT_CARD_AUTHORIZATION_APPROVED',
      node: authorizationNode(),
      extensions: { requestId: 'req_1' }
    });
    const res = await post(base, body);
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { error: 'missing_signature_timestamp' });
  } finally {
    await close();
  }
});

test('the activation handshake is acknowledged and writes no money', async () => {
  const { repo, base, close } = await boot();
  try {
    const res = await post(base, envelope('NOTIFICATION_ACTIVATION', { __typename: 'NotificationTargetActivationEvent', id: 'ntt_1' }, { id: 'evt_activate' }));
    assert.equal(res.status, 200);
    assert.equal(repo.listLedger().length, 0);
    assert.equal(repo.getEvent('evt_activate').status, 'processed');
  } finally {
    await close();
  }
});

test('an event we do not map is acknowledged and ignored', async () => {
  const { repo, base, close } = await boot();
  try {
    const res = await post(base, envelope('PAYMENT_CARD_ACTIVATED', { __typename: 'PaymentCardActivatedEvent', id: 'card_1' }, { id: 'evt_unmapped' }));
    assert.equal(res.status, 200);
    assert.equal(repo.listLedger().length, 0);
  } finally {
    await close();
  }
});
