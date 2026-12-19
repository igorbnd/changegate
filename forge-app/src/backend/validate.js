/**
 * Validation for data arriving from the on-prem agent.
 *
 * Even with a valid signature we treat agent input as untrusted: it is shown
 * in Jira UIs and later copied into Jira issues, so every field is
 * type-checked, length-capped and unknown fields are dropped.
 */
import { isSafeId } from './store';

export const ASSET_KINDS = ['k3s-workload', 'k3s-node', 'proxmox-vm', 'proxmox-node'];
export const DEPLOY_METHODS = ['argocd', 'helm', 'kubectl', 'proxmox', 'unknown'];
export const MAX_ASSETS = 500;

const str = (v, max = 200) => (typeof v === 'string' ? v.slice(0, max) : undefined);

function cleanDeploy(d) {
  if (!d || typeof d !== 'object') return { type: 'unknown' };
  return {
    type: DEPLOY_METHODS.includes(d.type) ? d.type : 'unknown',
    // e.g. Helm release name or ArgoCD application name.
    ref: str(d.ref, 200),
  };
}

/** Return a cleaned asset, or throw an Error describing the problem. */
export function cleanAsset(raw, index) {
  if (!raw || typeof raw !== 'object') throw new Error(`assets[${index}] is not an object`);
  if (!isSafeId(raw.id)) throw new Error(`assets[${index}].id is missing or contains unsupported characters`);
  if (!ASSET_KINDS.includes(raw.kind)) throw new Error(`assets[${index}].kind must be one of ${ASSET_KINDS.join(', ')}`);
  if (!str(raw.name)) throw new Error(`assets[${index}].name is required`);

  return {
    id: raw.id,
    kind: raw.kind,
    name: str(raw.name),
    namespace: str(raw.namespace, 100),
    cluster: str(raw.cluster, 100),
    container: str(raw.container, 100),
    image: str(raw.image, 300),
    // The running version: an image tag, a k3s version, a package version...
    version: str(raw.version, 100),
    // A newer version the agent found (image tag, k3s release...), if any.
    availableVersion: str(raw.availableVersion, 100),
    // Human-readable description of the pending update, e.g. "14 packages".
    updateSummary: str(raw.updateSummary, 300),
    deploy: cleanDeploy(raw.deploy),
    // Free-form, small key/value context (e.g. node OS image). Capped hard.
    details: Object.fromEntries(
      Object.entries(raw.details && typeof raw.details === 'object' ? raw.details : {})
        .slice(0, 20)
        .map(([k, v]) => [String(k).slice(0, 50), str(String(v), 200)]),
    ),
  };
}

/** Validate an `inventory` message body. Throws on invalid input. */
export function cleanInventory(body) {
  if (!isSafeId(body.agentId)) throw new Error('agentId is missing or contains unsupported characters');
  if (!Array.isArray(body.assets)) throw new Error('assets must be an array');
  if (body.assets.length > MAX_ASSETS) throw new Error(`at most ${MAX_ASSETS} assets per report`);

  const assets = body.assets.map(cleanAsset);
  const ids = new Set(assets.map((a) => a.id));
  if (ids.size !== assets.length) throw new Error('asset ids must be unique');

  return {
    agentId: body.agentId,
    agentVersion: str(body.agentVersion, 50),
    mode: body.mode === 'simulated' ? 'simulated' : 'live',
    assets,
  };
}

/** Validate a `claim` message body (the agent asks for approved work). */
export function cleanClaim(body) {
  if (!isSafeId(body.agentId)) throw new Error('agentId is missing or contains unsupported characters');
  return { agentId: body.agentId };
}

export const RESULT_STATUSES = ['succeeded', 'failed', 'rolled_back'];
export const STEP_STATUSES = ['ok', 'failed', 'skipped'];
export const MAX_STEPS = 20;

/** Validate a `result` message body (the outcome of one change). */
export function cleanResult(body) {
  if (!isSafeId(body.agentId)) throw new Error('agentId is missing or contains unsupported characters');
  if (!isSafeId(body.changeId)) throw new Error('changeId is missing or contains unsupported characters');
  if (!RESULT_STATUSES.includes(body.status)) throw new Error(`status must be one of ${RESULT_STATUSES.join(', ')}`);
  if (body.steps !== undefined && !Array.isArray(body.steps)) throw new Error('steps must be an array');

  const steps = (body.steps ?? []).slice(0, MAX_STEPS).map((raw, i) => {
    if (!raw || typeof raw !== 'object') throw new Error(`steps[${i}] is not an object`);
    if (!str(raw.name)) throw new Error(`steps[${i}].name is required`);
    return {
      name: str(raw.name, 150),
      status: STEP_STATUSES.includes(raw.status) ? raw.status : 'ok',
      detail: str(raw.detail, 500),
      at: str(raw.at, 40),
    };
  });

  return {
    agentId: body.agentId,
    changeId: body.changeId,
    status: body.status,
    message: str(body.message, 500),
    steps,
  };
}
