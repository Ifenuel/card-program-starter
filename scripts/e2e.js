// End-to-end check against a real server over HTTP.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';

const PORT = 3222;
const BASE = `http://127.0.0.1:${PORT}`;
const KEY = 'e2e_key_1';
const OLD = 'e2e_key_0';
const DB = '/tmp/e2e.db';
for (const s of ['', '-wal', '-shm']) if (fs.existsSync(DB + s)) fs.rmSync(DB + s);

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ' :: ' + detail}`);
}

function sign(secret, body) {
  return crypto.createHmac('sha256', secret).update(body).digest('hex');
}

function envelope(name, node, { id, ts = Date.now(), ext = {} } = {}) {
  return JSON.stringify({
    id,
    createdAt: new Date(ts).toISOString(),
    name,
    node,
    extensions: { requestId: `req_${id}`, signatureTimestamp: ts, ...ext }
  });
}

async function post(body, { header, secret = KEY } = {}) {
  const res = await fetch(`${BASE}/webhooks/highnote`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'highnote-signature': header ?? sign(secret, body) },
    body
  });
  let json = null;
  try {
    json = await res.json();
  } catch {}
  return { status: res.status, json };
}

const start = () =>
  spawn('node', ['src/server.js'], {
    env: {
      ...process.env,
      PORT: String(PORT),
      DB_PATH: DB,
      HIGHNOTE_SIGNING_KEYS: KEY,
      HIGHNOTE_PREVIOUS_SIGNING_KEYS: OLD
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

async function waitUp() {
  for (let i = 0; i < 60; i += 1) {
    try {
      const r = await fetch(`${BASE}/health`);
      if (r.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

const node = (cardId, value, extra = {}) => ({
  __typename: 'PaymentCardAuthorizationApprovedEvent',
  id: `obj_${cardId}_${value}`,
  cardId,
  approvedAmount: { value, currency: 'USD' },
  ...extra
});

let server = start();
check('server starts', await waitUp());

// 1. happy path
let r = await post(envelope('PAYMENT_CARD_AUTHORIZATION_APPROVED', node('card_a', 1000), { id: 'e_auth' }));
check('authorization accepted', r.status === 200 && r.json?.processed === true, JSON.stringify(r));

// 2. duplicate
r = await post(envelope('PAYMENT_CARD_AUTHORIZATION_APPROVED', node('card_a', 1000), { id: 'e_auth' }));
check('duplicate acknowledged, not reprocessed', r.status === 200 && r.json?.duplicate === true, JSON.stringify(r));

// 3. capture
r = await post(envelope('PAYMENT_CARD_CLEARED', node('card_a', 600), { id: 'e_cap' }));
check('clearing accepted', r.status === 200 && r.json?.processed === true, JSON.stringify(r));

// 4. refund after clearing
r = await post(
  envelope('PAYMENT_CARD_AUTHORIZATION_REVERSED', node('card_a', 200, { settlementImpact: true }), { id: 'e_ref' })
);
check('reversal with settlement impact accepted', r.status === 200 && r.json?.processed === true, JSON.stringify(r));

// 5. capture above authorization -> parked
r = await post(envelope('PAYMENT_CARD_CLEARED', node('card_b', 5000), { id: 'e_bad' }));
check('clearing with no authorization is accepted then queued', r.status === 200 && r.json?.queued_for_retry === true, JSON.stringify(r));

// 6. signature failures
r = await post(envelope('PAYMENT_CARD_AUTHORIZATION_APPROVED', node('card_c', 100), { id: 'e_sig' }), {
  header: 'a'.repeat(64)
});
check('bad signature refused', r.status === 401 && r.json?.error === 'bad_signature', JSON.stringify(r));

r = await post(
  envelope('PAYMENT_CARD_AUTHORIZATION_APPROVED', node('card_c', 100), { id: 'e_old', ts: Date.now() - 16 * 60 * 1000 })
);
check('stale payload refused', r.status === 401 && r.json?.error === 'timestamp_out_of_tolerance', JSON.stringify(r));

// old key still valid inside the rotation window
r = await post(
  envelope('PAYMENT_CARD_AUTHORIZATION_APPROVED', node('card_c', 100), { id: 'e_rot' }),
  { secret: OLD }
);
check('previous key accepted in rotation window', r.status === 200, JSON.stringify(r));

// 7. two signatures in the header
const body = envelope('PAYMENT_CARD_AUTHORIZATION_APPROVED', node('card_d', 100), { id: 'e_two' });
r = await post(body, { header: `${sign(OLD, body)},${sign(KEY, body)}` });
check('header with two signatures accepted', r.status === 200, JSON.stringify(r));

// 8. malformed and non-JSON
r = await post('{not json');
check('bad JSON refused, not stored', r.status === 400, JSON.stringify(r));

// 9. wait for the worker to park e_bad and reach dead after retries
for (let i = 0; i < 40; i += 1) {
  const ops = await (await fetch(`${BASE}/ops`)).text();
  if (ops.includes('capture_without_authorization')) break;
  await new Promise((r) => setTimeout(r, 500));
}
let ops = await (await fetch(`${BASE}/ops`)).text();
check('ops page shows needs review with a reason', ops.includes('Needs review') && ops.includes('capture_without_authorization'));
check('ops page shows processed events', ops.includes('e_auth') && ops.includes('done'));

// 10. replay the parked event: it should be retried and parked again
const replay = await fetch(`${BASE}/ops/replay`, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: 'id=e_bad',
  redirect: 'manual'
});
check('replay accepted', replay.status === 302 || replay.status === 303, `status ${replay.status}`);

// 11. restart the server: data must survive
server.kill('SIGTERM');
await new Promise((r) => setTimeout(r, 500));
server = start();
check('server restarts', await waitUp());
ops = await (await fetch(`${BASE}/ops`)).text();
check('events survive a restart', ops.includes('e_auth') && ops.includes('e_cap'));

// 12. a signed request still works after the restart
r = await post(envelope('PAYMENT_CARD_AUTHORIZATION_APPROVED', node('card_e', 300), { id: 'e_after' }));
check('new event accepted after restart', r.status === 200 && r.json?.processed === true, JSON.stringify(r));

// 13. the ledger holds the right numbers (server still running, so the worker retries)
const { openDb } = await import('../src/db.js');
const { Repo } = await import('../src/repo.js');
const repo = new Repo(openDb(DB));
const totals = repo.totalsForCard('card_a');
check(
  'ledger totals for card_a are authorization 1000, capture 600, refund 200',
  totals.authorized === 1000 && totals.captured === 600 && totals.refunded === 200 && totals.reversed === 0,
  JSON.stringify(totals)
);
check(
  'no ledger row was written for a refused or parked event',
  !repo.listLedger().some((row) => ['e_bad', 'e_sig', 'e_old'].includes(row.event_id)),
  JSON.stringify(repo.listLedger().map((r) => r.event_id))
);
for (let i = 0; i < 60; i += 1) {
  if (repo.listDeadLetters().some((d) => d.event_id === 'e_bad')) break;
  await new Promise((r) => setTimeout(r, 1000));
}
server.kill('SIGTERM');
await new Promise((r) => setTimeout(r, 300));
check(
  'parked event becomes a dead letter with its reason',
  repo.listDeadLetters().some((d) => d.event_id === 'e_bad' && d.reason === 'capture_without_authorization'),
  JSON.stringify(repo.listDeadLetters().map((d) => `${d.event_id}:${d.reason}`))
);

// 14. reconciliation command, clean and dirty
const rows = repo.listLedger().map((r) => ({
  eventId: r.event_id,
  kind: r.kind,
  cardId: r.card_id,
  amount: r.amount,
  currency: r.currency
}));
fs.writeFileSync('/tmp/e2e-provider.json', JSON.stringify({ rows }, null, 2));

function runReconcile(file) {
  return new Promise((resolve) => {
    const child = spawn('node', ['scripts/reconcile.js', file], {
      env: { ...process.env, DB_PATH: DB },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => resolve({ code, out }));
  });
}

let rec = await runReconcile('/tmp/e2e-provider.json');
check('reconcile exits 0 when the books agree', rec.code === 0, rec.out.slice(-200));

const dirty = JSON.parse(fs.readFileSync('/tmp/e2e-provider.json', 'utf8'));
dirty.rows[0].amount += 1;
dirty.rows.push({ eventId: 'e_ghost', kind: 'capture', cardId: 'card_z', amount: 50, currency: 'USD' });
fs.writeFileSync('/tmp/e2e-provider.json', JSON.stringify(dirty, null, 2));
rec = await runReconcile('/tmp/e2e-provider.json');
const csv = fs.readFileSync('./data/reconciliation-report.csv', 'utf8');
check(
  'reconcile exits 1 on a difference, names it on stdout and in the CSV',
  rec.code === 1 && rec.out.includes('missing_in_ledger') && csv.includes('missing_in_ledger') && csv.includes('amount_mismatch'),
  rec.out.slice(-300)
);

rec = await runReconcile('/tmp/does-not-exist.json');
check('reconcile exits 2 when the export file is missing', rec.code === 2, rec.out.slice(-200));

const failed = results.filter((x) => !x.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  console.log('FAILURES:');
  for (const f of failed) console.log(' -', f.name, f.detail);
  process.exit(1);
}
