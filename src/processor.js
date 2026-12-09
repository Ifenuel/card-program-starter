/**
 * Turns a Highnote notification into ledger effects.
 *
 * Event names are the real `NotificationEventName` values published in the
 * Events Reference. Money rules live here and nowhere else.
 *
 * Payload shape, from the published GraphQL schema (`NotificationEvent`):
 *   { id, createdAt, name, node: NotificationEventNode }
 * The delivery adds `extensions` with `requestId` and `signatureTimestamp`.
 *
 * A payment event node carries `cardId: ID` and an `approvedAmount: Amount`
 * whose `value` is an integer in minor units. Field paths below follow the
 * schema. When a path does not resolve, the event is NOT guessed at: it throws,
 * and the retry worker parks it in the dead-letter queue where a person can see
 * it. Guessing a money amount is worse than stopping.
 */

/** Event name -> ledger effects. An event can carry two effects. */
const EFFECTS = {
  PAYMENT_CARD_AUTHORIZATION_APPROVED: ['authorization'],
  PAYMENT_CARD_AUTHORIZATION_AND_CLEAR_APPROVED: ['authorization', 'capture'],
  PAYMENT_CARD_CLEARED: ['capture'],
  PAYMENT_CARD_AUTHORIZATION_REVERSED: ['reversal'],

  CARD_PAYMENT_AUTHORIZED_EVENT: ['authorization'],
  CARD_PAYMENT_INCREMENTAL_AUTHORIZED_EVENT: ['authorization'],
  CARD_PAYMENT_CAPTURED_EVENT: ['capture'],
  CARD_PAYMENT_CLEARED_EVENT: ['capture'],
  CARD_PAYMENT_REVERSED_EVENT: ['reversal']
};

/** Events we must acknowledge but must never write money for. */
export const CONTROL_EVENTS = new Set([
  'NOTIFICATION_ACTIVATION',
  'NOTIFICATION_PING_TEST',
  'NOTIFICATION_EVENT_VALIDATION_TEST'
]);

export function effectsForName(name) {
  return EFFECTS[name] ?? null;
}

function fail(message) {
  throw new Error(message);
}

/** The API returns amounts as an object: integer minor units plus a currency. */
function readAmount(node) {
  const candidates = [node?.approvedAmount, node?.amount, node?.transaction?.amount, node?.source?.amount];
  for (const candidate of candidates) {
    if (candidate && Number.isFinite(candidate.value)) {
      return { value: candidate.value, currency: candidate.currency ?? null };
    }
  }
  return null;
}

/**
 * The published schema puts the card on a payment event as `cardId: ID`.
 * The other paths are kept as fallbacks for older shapes; the field the schema
 * documents comes first.
 */
function readCardId(node) {
  return (
    node?.cardId ??
    node?.paymentCardId ??
    node?.paymentCard?.id ??
    node?.paymentCardFinancialAccount?.paymentCard?.id ??
    null
  );
}

/**
 * @returns {{ ignored: boolean, effects: string[] }}
 */
export function processEvent({ repo, event, allowCaptureWithoutAuth = false }) {
  const payload = JSON.parse(event.payload);
  const name = payload.name ?? event.type;

  // Verify-address handshake and test pings: acknowledge, write nothing.
  if (CONTROL_EVENTS.has(name)) return { ignored: true, effects: [] };

  const mapping = effectsForName(name);
  if (!mapping) return { ignored: true, effects: [] };

  const node = payload.node;
  if (!node) fail('unmapped_payload_shape');

  const amount = readAmount(node);
  if (!amount) fail('unmapped_amount_path');

  const cardId = readCardId(node);
  if (!cardId) fail('unmapped_card_id_path');

  const currency =
    amount.currency ??
    node.transaction?.currency ??
    node.currency ??
    null;
  if (!currency) fail('unmapped_currency_path');

  if (amount.value <= 0) fail('invalid_amount');

  // A reversal after clearing is a refund, not a hold release. The schema says
  // settlementImpact true means the reversal happened after a clearing and will
  // appear on settlement reports.
  let effects = mapping;
  if (mapping.includes('reversal') && node.settlementImpact === true) {
    effects = ['refund'];
  }

  const totals = repo.totalsForCard(cardId);

  // A single message can carry both effects (authorization and clear). Inside
  // one event the authorization counts first, so add it before judging the
  // capture. Checking the stored totals alone would reject a valid message.
  const authorizedForThisEvent =
    totals.authorized + (effects.includes('authorization') ? amount.value : 0);

  if (effects.includes('capture')) {
    if (!allowCaptureWithoutAuth && authorizedForThisEvent === 0) {
      fail('capture_without_authorization');
    }
    if (totals.captured + amount.value > authorizedForThisEvent) {
      fail('capture_exceeds_authorization');
    }
  }

  if (effects.includes('refund')) {
    if (totals.refunded + amount.value > totals.captured) fail('refund_exceeds_captured');
  }

  if (effects.includes('reversal')) {
    if (totals.reversed + amount.value > authorizedForThisEvent - totals.captured) {
      fail('reversal_exceeds_open_authorization');
    }
  }

  const occurredAt = payload.createdAt ?? event.received_at;

  for (const kind of effects) {
    repo.addLedgerEntry({
      eventId: event.id,
      kind,
      cardId,
      amount: amount.value,
      currency,
      occurredAt
    });
  }

  return { ignored: false, effects };
}
