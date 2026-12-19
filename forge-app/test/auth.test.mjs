// Unit tests for the agent request signature check (node --test).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sign, verifySignature } from '../src/backend/auth.js';

const secret = 'test-secret';
const body = '{"op":"inventory"}';
const now = 1_800_000_000;
const headersFor = (ts, sig) => ({ 'x-changegate-timestamp': [String(ts)], 'x-changegate-signature': [sig] });

test('accepts a correctly signed, fresh request', () => {
  const r = verifySignature({ secret, rawBody: body, nowSeconds: now, headers: headersFor(now, `v1=${sign(secret, now, body)}`) });
  assert.deepEqual(r, { ok: true });
});

test('rejects a tampered body', () => {
  const r = verifySignature({ secret, rawBody: body + ' ', nowSeconds: now, headers: headersFor(now, `v1=${sign(secret, now, body)}`) });
  assert.equal(r.ok, false);
});

test('rejects a stale timestamp (replay)', () => {
  const old = now - 600;
  const r = verifySignature({ secret, rawBody: body, nowSeconds: now, headers: headersFor(old, `v1=${sign(secret, old, body)}`) });
  assert.equal(r.reason, 'timestamp outside allowed window');
});

test('rejects wrong secret, missing headers, malformed signature and no secret', () => {
  assert.equal(verifySignature({ secret, rawBody: body, nowSeconds: now, headers: headersFor(now, `v1=${sign('other', now, body)}`) }).ok, false);
  assert.equal(verifySignature({ secret, rawBody: body, nowSeconds: now, headers: {} }).reason, 'missing signature headers');
  assert.equal(verifySignature({ secret, rawBody: body, nowSeconds: now, headers: headersFor(now, 'v1=zz') }).reason, 'malformed signature');
  assert.equal(verifySignature({ secret: undefined, rawBody: body, nowSeconds: now, headers: headersFor(now, 'v1=00') }).reason, 'no agent secret configured');
});
