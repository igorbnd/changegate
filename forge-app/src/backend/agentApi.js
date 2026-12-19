/**
 * Web trigger handler: the on-prem agent's API.
 *
 * Every request is a signed JSON POST of the form { "op": "<operation>", ... }.
 * Supported operations:
 *   inventory  - full snapshot of what the agent can see; replaces that
 *                agent's previous assets.
 *   claim      - "any approved work for me?" Returns the approved changes
 *                for this agent and marks them executing.
 *   result     - the outcome of one claimed change (steps, final status).
 *
 * Responses are always JSON. Authentication failures return a generic 401
 * so the caller learns nothing about why the request was rejected.
 */
import { verifySignature } from './auth';
import { cleanClaim, cleanInventory, cleanResult } from './validate';
import { claimChanges, recordResult } from './changes';
import { getAgentSecret, replaceAgentAssets, saveAgent } from './store';

// Reject bodies above this size before parsing them.
const MAX_BODY_BYTES = 1024 * 1024;

const json = (statusCode, body) => ({
  statusCode,
  headers: { 'Content-Type': ['application/json'] },
  body: JSON.stringify(body),
});

async function handleInventory(body) {
  const report = cleanInventory(body);
  const now = new Date().toISOString();
  const result = await replaceAgentAssets(report.agentId, report.assets, now);
  await saveAgent({
    agentId: report.agentId,
    agentVersion: report.agentVersion,
    mode: report.mode,
    lastSeenAt: now,
    assetCount: report.assets.length,
  });
  return json(200, { ok: true, ...result });
}

async function handleClaim(body) {
  const { agentId } = cleanClaim(body);
  return json(200, { ok: true, changes: await claimChanges(agentId) });
}

async function handleResult(body) {
  const change = await recordResult(cleanResult(body));
  return json(200, { ok: true, status: change.status, issueKey: change.issueKey });
}

const OPERATIONS = {
  inventory: handleInventory,
  claim: handleClaim,
  result: handleResult,
};

export async function agentApi(request) {
  try {
    if (request.method !== 'POST') return json(405, { error: 'method not allowed' });

    const rawBody = request.body ?? '';
    if (Buffer.byteLength(rawBody, 'utf8') > MAX_BODY_BYTES) return json(413, { error: 'payload too large' });

    const auth = verifySignature({ secret: await getAgentSecret(), headers: request.headers, rawBody });
    if (!auth.ok) {
      // Log the reason for the app owner, never the body or headers.
      console.warn(`agent-api: rejected request (${auth.reason})`);
      return json(401, { error: 'unauthorized' });
    }

    let body;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return json(400, { error: 'body must be JSON' });
    }

    const handler = OPERATIONS[body?.op];
    if (!handler) return json(400, { error: `unknown op; expected one of ${Object.keys(OPERATIONS).join(', ')}` });

    try {
      return await handler(body);
    } catch (err) {
      // Validation errors are safe to echo back: they only describe the input.
      return json(422, { error: err.message });
    }
  } catch (err) {
    console.error('agent-api: unexpected failure', err);
    return json(500, { error: 'internal error' });
  }
}
