const STATUS_LABEL = {
  received: 'waiting',
  processed: 'done',
  failed: 'retrying',
  dead: 'needs review'
};

export function page({ counts, events, deadLetters, lastReconcile }) {
  const rows = events
    .map(
      (e) => `<tr>
        <td><code>${esc(e.id)}</code></td>
        <td>${esc(e.type)}</td>
        <td><span class="pill ${esc(e.status)}">${esc(STATUS_LABEL[e.status] ?? e.status)}</span></td>
        <td>${esc(e.attempts)}</td>
        <td>${esc(e.last_error ?? '')}</td>
        <td>${
          e.status === 'dead' || e.status === 'failed'
            ? `<form method="post" action="/ops/replay"><input type="hidden" name="id" value="${esc(
                e.id
              )}"><button>replay</button></form>`
            : ''
        }</td>
      </tr>`
    )
    .join('');

  const dead = deadLetters
    .map(
      (d) => `<li><code>${esc(d.event_id)}</code> — ${esc(d.reason)}</li>`
    )
    .join('');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Card programme ops</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 15px/1.5 ui-sans-serif, system-ui, sans-serif; margin: 32px; max-width: 1080px; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  p.sub { margin: 0 0 24px; opacity: .65; }
  .cards { display: flex; gap: 12px; flex-wrap: wrap; margin-bottom: 28px; }
  .card { border: 1px solid #8883; border-radius: 10px; padding: 12px 16px; min-width: 120px; }
  .card b { display: block; font-size: 24px; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #8882; vertical-align: top; }
  .pill { padding: 1px 8px; border-radius: 999px; font-size: 11px; background: #8882; }
  .pill.done { background: #2e7d3222; }
  .pill.retrying { background: #f9a82533; }
  .pill.dead { background: #c6282822; }
  code { font-size: 12px; }
  button { font: inherit; font-size: 12px; padding: 2px 10px; }
  ul { padding-left: 18px; }
</style>
</head>
<body>
  <h1>Card programme ops</h1>
  <p class="sub">Webhook intake, retries and ledger reconciliation. Seeded test data.</p>

  <div class="cards">
    <div class="card"><b>${counts.processed}</b>done</div>
    <div class="card"><b>${counts.received}</b>waiting</div>
    <div class="card"><b>${counts.failed}</b>retrying</div>
    <div class="card"><b>${counts.dead}</b>needs review</div>
    <div class="card"><b>${counts.processed + counts.failed + counts.dead + counts.received}</b>received total</div>
  </div>

  <h2 style="font-size:16px">Events</h2>
  <table>
    <thead><tr><th>event</th><th>type</th><th>state</th><th>tries</th><th>last error</th><th></th></tr></thead>
    <tbody>${rows || '<tr><td colspan="6">No events yet.</td></tr>'}</tbody>
  </table>

  <h2 style="font-size:16px;margin-top:28px">Needs review</h2>
  <p class="sub">These events passed the signature check, then failed a rule or did not match a known payload shape.
  Nothing was written to the ledger and nothing was dropped. Each one waits for a decision.</p>
  <ul>${dead || '<li>None.</li>'}</ul>

  <h2 style="font-size:16px;margin-top:28px">Last reconciliation</h2>
  <pre>${esc(JSON.stringify(lastReconcile ?? { note: 'not run yet' }, null, 2))}</pre>
</body>
</html>`;
}

export function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[c]);
}
