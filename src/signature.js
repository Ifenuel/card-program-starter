import crypto from 'node:crypto';

/**
 * Highnote webhook signature check, implemented against the published contract
 * (docs.highnote.com, "Notifications" > "Verify payloads").
 *
 * Contract, as published:
 *   - header `highnote-signature` holds a comma-separated list of signatures.
 *   - each entry is an HMAC-SHA256 of the raw request body, hex encoded.
 *   - the list holds one entry normally, and more while a signing key is being
 *     rotated. Up to five keys can be active; the old key expires after 24h.
 *   - the timestamp is NOT in the header. It is in the payload at
 *     `extensions.signatureTimestamp`, in milliseconds since the Unix epoch.
 *   - the docs' own sample uses a 15 minute window.
 *
 * Signatures are computed over the raw bytes. Parsing and re-serialising JSON
 * changes key order and whitespace and breaks a valid signature.
 */
export function computeSignature(secret, body) {
  return crypto.createHmac('sha256', secret).update(body).digest('hex');
}

/**
 * @param {object} input
 * @param {string|undefined} input.header   raw `highnote-signature` header
 * @param {string} input.body               raw request body, as received
 * @param {string[]} input.secrets          active signing keys
 * @param {string[]} [input.previousSecrets] keys still inside the rotation window
 */
export function verifySignature({ header, body, secrets = [], previousSecrets = [] }) {
  if (!header) return { ok: false, reason: 'missing_signature' };

  const keys = [...secrets, ...previousSecrets].filter(Boolean);
  if (keys.length === 0) return { ok: false, reason: 'no_signing_key_configured' };

  const candidates = header
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  if (candidates.length === 0) return { ok: false, reason: 'malformed_signature' };

  for (const key of keys) {
    const expected = Buffer.from(computeSignature(key, body), 'utf8');
    for (const candidate of candidates) {
      const received = Buffer.from(candidate, 'utf8');
      if (received.length !== expected.length) continue;
      if (crypto.timingSafeEqual(received, expected)) return { ok: true };
    }
  }

  return { ok: false, reason: 'bad_signature' };
}

/**
 * The timestamp check that follows a good signature.
 * A payload with no timestamp is refused: we cannot age it, so we cannot trust it.
 */
export function checkTimestamp(payload, { nowMs = Date.now(), toleranceMs = 15 * 60 * 1000 } = {}) {
  const timestamp = payload?.extensions?.signatureTimestamp;
  if (!Number.isFinite(timestamp)) return { ok: false, reason: 'missing_signature_timestamp' };

  const age = nowMs - timestamp;
  if (age > toleranceMs) return { ok: false, reason: 'timestamp_out_of_tolerance' };
  if (age < -toleranceMs) return { ok: false, reason: 'timestamp_in_the_future' };

  return { ok: true };
}
