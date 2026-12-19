/**
 * Agent request authentication.
 *
 * Forge web triggers are public URLs: Forge itself does not authenticate the
 * caller. ChangeGate therefore signs every agent request with a shared secret
 * (HMAC-SHA256), the same pattern GitHub and Stripe use for webhooks.
 *
 * The agent sends:
 *   X-ChangeGate-Timestamp: <unix seconds>
 *   X-ChangeGate-Signature: v1=<hex HMAC-SHA256 of "<timestamp>.<raw body>">
 *
 * The timestamp is part of the signed string and must be recent, which stops
 * an attacker from replaying a captured request later.
 */
import crypto from 'node:crypto';

// Requests older (or further in the future) than this are rejected.
export const MAX_CLOCK_SKEW_SECONDS = 300;

/** Compute the signature the agent is expected to send. */
export function sign(secret, timestamp, rawBody) {
  return crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
}

/**
 * Web trigger headers arrive as { 'header-name': ['value'] } with lower-case
 * names. Return the first value of a header, or undefined.
 */
export function header(headers, name) {
  const values = headers?.[name.toLowerCase()];
  return Array.isArray(values) ? values[0] : values;
}

/**
 * Verify a signed request.
 *
 * @returns {{ ok: true } | { ok: false, reason: string }}
 *   The reason is for logs only; callers return a generic 401 to the client.
 */
export function verifySignature({ secret, headers, rawBody, nowSeconds = Math.floor(Date.now() / 1000) }) {
  if (!secret) return { ok: false, reason: 'no agent secret configured' };

  const timestamp = header(headers, 'x-changegate-timestamp');
  const signature = header(headers, 'x-changegate-signature');
  if (!timestamp || !signature) return { ok: false, reason: 'missing signature headers' };

  const ts = Number.parseInt(timestamp, 10);
  if (!Number.isFinite(ts) || Math.abs(nowSeconds - ts) > MAX_CLOCK_SKEW_SECONDS) {
    return { ok: false, reason: 'timestamp outside allowed window' };
  }

  const match = /^v1=([0-9a-f]{64})$/.exec(signature);
  if (!match) return { ok: false, reason: 'malformed signature' };

  const expected = Buffer.from(sign(secret, timestamp, rawBody ?? ''), 'hex');
  const received = Buffer.from(match[1], 'hex');
  // timingSafeEqual avoids leaking how many leading bytes matched.
  if (!crypto.timingSafeEqual(expected, received)) return { ok: false, reason: 'signature mismatch' };

  return { ok: true };
}
