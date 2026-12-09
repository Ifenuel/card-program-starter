/**
 * Ledger reconciliation.
 *
 * The ledger is what we recorded from notifications. The provider list is what
 * the API says happened. Highnote's own docs warn that notifications are not
 * authoritative and must not drive money movement or reconciliation, and point
 * at Data Share or Reports for the canonical state. This module is that
 * comparison step: it takes the canonical rows as input and names every
 * difference.
 *
 * Input rows use the same shape on both sides:
 *   { eventId, cardId, kind, amount, currency }
 */
function normalise(r) {
  return {
    eventId: r.eventId ?? r.event_id,
    kind: r.kind,
    cardId: r.cardId ?? r.card_id,
    amount: Number(r.amount ?? r.amount_cents),
    currency: r.currency
  };
}

export function reconcile({ ledger, provider }) {
  const key = (r) => `${r.eventId}:${r.kind}`;

  ledger = ledger.map(normalise);
  provider = provider.map(normalise);

  const ledgerMap = new Map(ledger.map((r) => [key(r), r]));
  const providerMap = new Map(provider.map((r) => [key(r), r]));

  const missingInLedger = [];
  const amountMismatch = [];
  const matched = [];

  for (const [k, p] of providerMap) {
    const l = ledgerMap.get(k);
    if (!l) {
      missingInLedger.push(p);
      continue;
    }
    if (Number(l.amount) !== Number(p.amount)) {
      amountMismatch.push({
        eventId: p.eventId,
        kind: p.kind,
        cardId: p.cardId,
        ledgerAmount: l.amount,
        providerAmount: p.amount,
        difference: Number(p.amount) - Number(l.amount)
      });
      continue;
    }
    matched.push(p);
  }

  const missingAtProvider = [];
  for (const [k, l] of ledgerMap) {
    if (!providerMap.has(k)) missingAtProvider.push(l);
  }

  return {
    summary: {
      ledgerRows: ledger.length,
      providerRows: provider.length,
      matched: matched.length,
      missingInLedger: missingInLedger.length,
      missingAtProvider: missingAtProvider.length,
      amountMismatch: amountMismatch.length,
      netDifference: amountMismatch.reduce((s, r) => s + r.difference, 0)
    },
    missingInLedger,
    missingAtProvider,
    amountMismatch
  };
}

export function toCsv(report) {
  const rows = [['section', 'event_id', 'kind', 'card_id', 'amount', 'note']];
  for (const r of report.missingInLedger) {
    rows.push(['missing_in_ledger', r.eventId, r.kind, r.cardId, r.amount, '']);
  }
  for (const r of report.missingAtProvider) {
    rows.push(['missing_at_provider', r.eventId, r.kind, r.cardId, r.amount, '']);
  }
  for (const r of report.amountMismatch) {
    rows.push([
      'amount_mismatch',
      r.eventId,
      r.kind,
      r.cardId,
      r.providerAmount,
      `ledger=${r.ledgerAmount} difference=${r.difference}`
    ]);
  }
  return rows.map((r) => r.map(escapeCsv).join(',')).join('\n');
}

function escapeCsv(value) {
  const s = String(value ?? '');
  return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}
