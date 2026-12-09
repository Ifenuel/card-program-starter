const STATUS = {
  received: { label: 'waiting', tone: 'wait' },
  processing: { label: 'in flight', tone: 'busy' },
  processed: { label: 'done', tone: 'ok' },
  failed: { label: 'retrying', tone: 'warn' },
  dead: { label: 'needs review', tone: 'bad' }
};

const money = (n) =>
  new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    .format(Number(n ?? 0) / 100);

function pill(status) {
  const s = STATUS[status] ?? { label: status, tone: 'wait' };
  return `<span class="pill ${s.tone}">${esc(s.label)}</span>`;
}

function duration(seconds) {
  if (!seconds) return '—';
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  return `${Math.round(seconds / 3600)}h`;
}

export function page({ counts, events, deadLetters, lastReconcile }) {
  const total = counts.processed + counts.failed + counts.dead + counts.received + counts.processing;
  const healthy = total > 0 ? Math.round((counts.processed / total) * 100) : 0;

  const rows = events
    .map((e) => {
      const replay =
        e.status === 'dead' || e.status === 'failed'
          ? `<form method="post" action="/ops/replay"><input type="hidden" name="id" value="${esc(
              e.id
            )}"><button class="ghost">Replay</button></form>`
          : '';
      return `<tr>
        <td class="mono">${esc(e.id)}</td>
        <td class="type">${esc(e.type.replace(/^PAYMENT_CARD_/, '').replace(/_/g, ' ').toLowerCase())}</td>
        <td>${pill(e.status)}</td>
        <td class="num">${esc(e.attempts)}</td>
        <td class="reason">${e.last_error ? `<code>${esc(e.last_error)}</code>` : '<span class="muted">—</span>'}</td>
        <td class="right">${replay}</td>
      </tr>`;
    })
    .join('');

  const review = deadLetters.length
    ? deadLetters
        .map(
          (d) => `<li>
            <div class="review-head"><code>${esc(d.event_id)}</code><span class="pill bad">${esc(
              d.reason
            )}</span></div>
            <p>Nothing was written to the ledger. The event is kept, and replayable once the cause is fixed.</p>
          </li>`
        )
        .join('')
    : '';

  const rec = lastReconcile?.summary;
  const reconciliation = rec
    ? `<div class="grid four">
         <div class="stat"><span>Matched</span><strong>${rec.matched}</strong></div>
         <div class="stat"><span>Missing here</span><strong class="${rec.missingInLedger ? 'bad-text' : ''}">${
           rec.missingInLedger
         }</strong></div>
         <div class="stat"><span>Missing there</span><strong class="${
           rec.missingAtProvider ? 'bad-text' : ''
         }">${rec.missingAtProvider}</strong></div>
         <div class="stat"><span>Net difference</span><strong class="${
           rec.netDifference ? 'bad-text' : ''
         }">${rec.netDifference > 0 ? '+' : ''}${money(rec.netDifference)}</strong></div>
       </div>`
    : `<p class="muted">No reconciliation report yet. Run <code>npm run reconcile</code>.</p>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Card programme · operations</title>
<style>
  *, *::before, *::after { box-sizing: border-box; }
  :root {
    --bg: #f6f7f9;
    --panel: #ffffff;
    --ink: #14161a;
    --muted: #6b7280;
    --line: #e5e7eb;
    --accent: #4f46e5;
    --ok: #0f7b4f;
    --ok-bg: #e7f5ee;
    --warn: #8a5b00;
    --warn-bg: #fdf3dd;
    --bad: #a4262c;
    --bad-bg: #fbeced;
    --busy: #34507a;
    --busy-bg: #eaf0f9;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0e1013;
      --panel: #16191e;
      --ink: #e8eaee;
      --muted: #9aa3af;
      --line: #262b33;
      --accent: #8b86ff;
      --ok: #6ee7b7; --ok-bg: #12322a;
      --warn: #fcd34d; --warn-bg: #33290f;
      --bad: #fca5a5; --bad-bg: #3a1a1c;
      --busy: #b7c8e8; --busy-bg: #1a2436;
    }
  }
  html { -webkit-text-size-adjust: 100%; }
  body {
    margin: 0; background: var(--bg); color: var(--ink);
    font: 15px/1.55 ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    font-feature-settings: "cv11", "ss01";
  }
  .wrap { max-width: 1120px; margin: 0 auto; padding: 28px 20px 72px; }
  header.top { display: flex; align-items: baseline; justify-content: space-between; gap: 16px; flex-wrap: wrap; margin-bottom: 4px; }
  .brand { display: flex; align-items: center; gap: 10px; }
  .mark { width: 26px; height: 26px; border-radius: 8px; background: var(--accent); display: grid; place-items: center; color: #fff; font-weight: 700; font-size: 13px; }
  h1 { font-size: 19px; margin: 0; letter-spacing: -0.01em; }
  .meta { font-size: 12.5px; color: var(--muted); }
  .meta b { color: var(--ink); font-weight: 600; }
  .lede { color: var(--muted); font-size: 13.5px; margin: 6px 0 22px; max-width: 62ch; }

  section { margin-top: 26px; }
  .head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; margin-bottom: 10px; }
  h2 { font-size: 13px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--muted); margin: 0; font-weight: 600; }
  .head a { font-size: 12.5px; color: var(--accent); text-decoration: none; }

  .grid { display: grid; gap: 12px; }
  .grid.five { grid-template-columns: repeat(5, minmax(0, 1fr)); }
  .grid.four { grid-template-columns: repeat(4, minmax(0, 1fr)); }
  @media (max-width: 780px) { .grid.five, .grid.four { grid-template-columns: repeat(2, minmax(0, 1fr)); } }

  .stat { background: var(--panel); border: 1px solid var(--line); border-radius: 12px; padding: 14px 16px; }
  .stat span { display: block; font-size: 12px; color: var(--muted); letter-spacing: 0.02em; }
  .stat strong { display: block; font-size: 26px; line-height: 1.2; margin-top: 4px; font-variant-numeric: tabular-nums; letter-spacing: -0.02em; }
  .stat.total strong { font-size: 20px; }

  .panel { background: var(--panel); border: 1px solid var(--line); border-radius: 12px; overflow: hidden; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  thead th { position: sticky; top: 0; background: var(--panel); text-align: left; font-weight: 600; font-size: 11.5px;
    text-transform: uppercase; letter-spacing: 0.07em; color: var(--muted); padding: 10px 14px; border-bottom: 1px solid var(--line); }
  tbody td { padding: 10px 14px; border-bottom: 1px solid var(--line); vertical-align: middle; }
  tbody tr:last-child td { border-bottom: 0; }
  tbody tr:hover { background: color-mix(in srgb, var(--accent) 4%, transparent); }
  .mono, code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
  .num { font-variant-numeric: tabular-nums; color: var(--muted); }
  .reason code { background: var(--bad-bg); color: var(--bad); padding: 2px 6px; border-radius: 6px; }
  .muted { color: var(--muted); }
  .right { text-align: right; }
  .type { color: var(--muted); font-size: 12.5px; }
  .bad-text { color: var(--bad); }

  .pill { display: inline-block; padding: 2px 9px; border-radius: 999px; font-size: 11.5px; font-weight: 600; letter-spacing: 0.01em; }
  .pill.ok { background: var(--ok-bg); color: var(--ok); }
  .pill.wait { background: var(--line); color: var(--muted); }
  .pill.busy { background: var(--busy-bg); color: var(--busy); }
  .pill.warn { background: var(--warn-bg); color: var(--warn); }
  .pill.bad { background: var(--bad-bg); color: var(--bad); }

  button { font: inherit; font-size: 12px; }
  .ghost { background: transparent; color: var(--accent); border: 1px solid var(--line); border-radius: 8px; padding: 4px 10px; cursor: pointer; }
  .ghost:hover { border-color: var(--accent); }

  ul.review { list-style: none; margin: 0; padding: 0; }
  ul.review li { padding: 14px 16px; border-bottom: 1px solid var(--line); }
  ul.review li:last-child { border-bottom: 0; }
  .review-head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  ul.review p { margin: 6px 0 0; color: var(--muted); font-size: 12.5px; }

  .callout { border: 1px solid var(--line); background: var(--panel); border-radius: 12px; padding: 14px 16px; color: var(--muted); font-size: 13px; }
  .callout b { color: var(--ink); }
  footer { margin-top: 34px; padding-top: 16px; border-top: 1px solid var(--line); color: var(--muted); font-size: 12px; display: flex; justify-content: space-between; gap: 14px; flex-wrap: wrap; }
  .bar { height: 6px; border-radius: 999px; background: var(--line); overflow: hidden; margin-top: 8px; }
  .bar > i { display: block; height: 100%; background: var(--ok); width: ${healthy}%; }
</style>
</head>
<body>
<div class="wrap">
  <header class="top">
    <div class="brand"><div class="mark">C</div><h1>Card programme · operations</h1></div>
    <div class="meta">Seeded demo · <b>${total}</b> notifications · <a href="/metrics">/metrics</a></div>
  </header>
  <p class="lede">Webhook intake, retries and ledger reconciliation. A notification that cannot be trusted stops here and waits for a person, instead of writing a wrong amount.</p>

  <section>
    <div class="grid five">
      <div class="stat"><span>Done</span><strong>${counts.processed}</strong></div>
      <div class="stat"><span>Waiting</span><strong>${counts.received}</strong></div>
      <div class="stat"><span>Retrying</span><strong>${counts.failed + counts.processing}</strong></div>
      <div class="stat"><span>Needs review</span><strong class="${counts.dead ? 'bad-text' : ''}">${counts.dead}</strong></div>
      <div class="stat total"><span>Processed cleanly</span><strong>${healthy}%</strong><div class="bar"><i></i></div></div>
    </div>
  </section>

  <section>
    <div class="head"><h2>Recent events</h2><a href="/metrics">Raw metrics →</a></div>
    <div class="panel">
      <table>
        <thead><tr><th>Event</th><th>Kind</th><th>State</th><th>Tries</th><th>Last error</th><th></th></tr></thead>
        <tbody>${rows || '<tr><td colspan="6" class="muted" style="padding:22px">No events yet. Run <code>npm run seed</code>.</td></tr>'}</tbody>
      </table>
    </div>
  </section>

  <section>
    <div class="head"><h2>Needs review</h2><span class="meta">${deadLetters.length} item${deadLetters.length === 1 ? '' : 's'}</span></div>
    ${
      review
        ? `<div class="panel"><ul class="review">${review}</ul></div>`
        : `<div class="callout"><b>Nothing is waiting.</b> Every event either reached the ledger or was ignored on purpose.</div>`
    }
  </section>

  <section>
    <div class="head"><h2>Last reconciliation</h2><span class="meta">ledger versus provider rows</span></div>
    <div class="panel" style="padding:16px">${reconciliation}</div>
  </section>

  <footer>
    <span>Replay is safe: the ledger key is the event and the kind, so a second write is ignored.</span>
    <span>${new Date().toISOString().replace('T', ' ').slice(0, 16)} UTC</span>
  </footer>
</div>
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

export { duration };
