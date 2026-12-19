/**
 * Storage layer on top of the Forge Key-Value Store (KVS).
 *
 * Key layout (KVS keys may only contain letters, digits and : . _ - # space):
 *   asset:<assetId>   one record per discovered thing (k3s workload, node, VM)
 *   agent:<agentId>   last heartbeat and metadata for each on-prem agent
 *   change:<issueId>  one change request, keyed by its Jira issue id
 *   config            app settings chosen on the admin page (Jira project...)
 *   secret agent-hmac the shared signing secret (stored with setSecret, so
 *                     it never appears in query results)
 *
 * Values are limited to 240 KiB each, so assets are stored individually
 * rather than as one big fleet document.
 */
import { kvs, WhereConditions } from '@forge/kvs';

export const SECRET_KEY = 'agent-hmac';
const ASSET_PREFIX = 'asset:';
const AGENT_PREFIX = 'agent:';
const CHANGE_PREFIX = 'change:';
const CONFIG_KEY = 'config';

// KVS keys must match /^[a-zA-Z0-9:._\s-#]+$/ and be <= 500 chars.
const KEY_SAFE = /^[a-zA-Z0-9:._\-#]+$/;
export function isSafeId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= 400 && KEY_SAFE.test(id);
}

export const getAgentSecret = () => kvs.getSecret(SECRET_KEY);
export const setAgentSecret = (secret) => kvs.setSecret(SECRET_KEY, secret);

/** Read every value whose key starts with `prefix`, following cursors. */
async function listByPrefix(prefix) {
  const out = [];
  let cursor;
  do {
    let query = kvs.query().where('key', WhereConditions.beginsWith(prefix)).limit(100);
    if (cursor) query = query.cursor(cursor);
    const page = await query.getMany();
    out.push(...page.results.map((r) => r.value));
    cursor = page.nextCursor;
  } while (cursor);
  return out;
}

export const listAssets = () => listByPrefix(ASSET_PREFIX);
export const listAgents = () => listByPrefix(AGENT_PREFIX);

export const getAsset = (id) => kvs.get(`${ASSET_PREFIX}${id}`);

/**
 * Upsert a batch of assets reported by one agent and remove assets that agent
 * reported before but no longer sees (e.g. a deleted Deployment).
 *
 * Writes go through transactions of at most 25 operations (the KVS limit).
 */
export async function replaceAgentAssets(agentId, assets, seenAt) {
  const existing = (await listAssets()).filter((a) => a.agentId === agentId);
  const incomingIds = new Set(assets.map((a) => a.id));

  const ops = [];
  for (const asset of assets) {
    const previous = existing.find((e) => e.id === asset.id);
    ops.push({
      type: 'set',
      key: `${ASSET_PREFIX}${asset.id}`,
      // firstSeenAt survives re-reports so the UI can show "new" assets.
      value: { ...asset, agentId, lastSeenAt: seenAt, firstSeenAt: previous?.firstSeenAt ?? seenAt },
    });
  }
  for (const gone of existing.filter((e) => !incomingIds.has(e.id))) {
    ops.push({ type: 'delete', key: `${ASSET_PREFIX}${gone.id}` });
  }

  for (let i = 0; i < ops.length; i += 25) {
    let tx = kvs.transact();
    for (const op of ops.slice(i, i + 25)) {
      tx = op.type === 'set' ? tx.set(op.key, op.value) : tx.delete(op.key);
    }
    await tx.execute();
  }
  return { upserted: assets.length, removed: ops.length - assets.length };
}

export const saveAgent = (agent) => kvs.set(`${AGENT_PREFIX}${agent.agentId}`, agent);

/* ------------------------------------------------------------------------ */
/* Change requests                                                          */
/* ------------------------------------------------------------------------ */

/**
 * Change lifecycle:
 *   proposed -> approved -> executing -> succeeded | failed | rolled_back
 *            \-> rejected
 * "Open" changes block a second proposal for the same asset.
 */
export const OPEN_STATUSES = ['proposed', 'approved', 'executing'];

export const listChanges = () => listByPrefix(CHANGE_PREFIX);
export const getChange = (id) => kvs.get(`${CHANGE_PREFIX}${id}`);
export const saveChange = (change) => kvs.set(`${CHANGE_PREFIX}${change.id}`, change);

/** Apply `patch` to a stored change and return the updated record. */
export async function updateChange(id, patch) {
  const current = await getChange(id);
  if (!current) throw new Error(`change ${id} not found`);
  const next = { ...current, ...patch, updatedAt: new Date().toISOString() };
  await saveChange(next);
  return next;
}

/* ------------------------------------------------------------------------ */
/* App configuration                                                        */
/* ------------------------------------------------------------------------ */

export const getConfig = async () => (await kvs.get(CONFIG_KEY)) ?? {};
export const saveConfig = (config) => kvs.set(CONFIG_KEY, config);
