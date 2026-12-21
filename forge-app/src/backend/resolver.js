/**
 * Resolver functions called from the UI Kit frontend via invoke().
 *
 * The admin page is only shown to Jira admins, but display rules are not a
 * security boundary: any user could call a resolver directly. Every resolver
 * that reads fleet data or touches the agent secret therefore re-checks that
 * the caller is a Jira administrator.
 */
import Resolver from '@forge/resolver';
import api, { route, webTrigger } from '@forge/api';
import crypto from 'node:crypto';
import { listAgents, listAssets, listChanges, setAgentSecret, getAgentSecret, getChange, getConfig, saveConfig } from './store';
import { decideChange, openChangesByAsset, permissionsFor, proposeChange } from './changes';
import { listProjectsAsUser, myPermissions } from './jira';

const resolver = new Resolver();

/** Throw unless the calling user has the global ADMINISTER permission. */
async function requireJiraAdmin() {
  const res = await api.asUser().requestJira(route`/rest/api/3/mypermissions?permissions=ADMINISTER`);
  if (!res.ok) throw new Error(`permission check failed (${res.status})`);
  const data = await res.json();
  if (!data?.permissions?.ADMINISTER?.havePermission) throw new Error('Jira administrator permission required');
}

/** Fleet overview for the admin page. */
resolver.define('getFleet', async () => {
  await requireJiraAdmin();
  const [assets, agents, openChanges, config, secret] = await Promise.all([listAssets(), listAgents(), openChangesByAsset(), getConfig(), getAgentSecret()]);
  assets.sort((a, b) => `${a.kind}${a.namespace ?? ''}${a.name}`.localeCompare(`${b.kind}${b.namespace ?? ''}${b.name}`));
  // Only what the table needs from each open change.
  const changes = Object.fromEntries(
    Object.entries(openChanges).map(([assetId, c]) => [assetId, { issueKey: c.issueKey, status: c.status, risk: c.risk.level }]),
  );
  // hasSecret / hasProject drive the "Getting started" checklist; never the secret itself.
  return { assets, agents, changes, hasProject: Boolean(config.projectId), hasSecret: Boolean(secret) };
});

/** Connection details the agent needs. Never returns the secret itself. */
resolver.define('getAgentSetup', async () => {
  await requireJiraAdmin();
  const [url, secret] = await Promise.all([webTrigger.getUrl('agent-api'), getAgentSecret()]);
  return { url, hasSecret: Boolean(secret) };
});

/**
 * Generate a new signing secret. It is returned exactly once so the admin can
 * copy it into the agent's configuration; afterwards only its presence is
 * visible. Rotating it immediately invalidates the old one.
 */
resolver.define('rotateAgentSecret', async () => {
  await requireJiraAdmin();
  const secret = crypto.randomBytes(32).toString('base64url');
  await setAgentSecret(secret);
  return { secret };
});

/* ------------------------------------------------------------------------ */
/* Settings                                                                 */
/* ------------------------------------------------------------------------ */

resolver.define('getSettings', async () => {
  await requireJiraAdmin();
  const [config, projects] = await Promise.all([getConfig(), listProjectsAsUser()]);
  return { config, projects };
});

resolver.define('saveSettings', async ({ payload }) => {
  await requireJiraAdmin();
  // Only accept a project the admin can actually create issues in.
  const project = (await listProjectsAsUser()).find((p) => p.id === payload?.projectId);
  if (!project) throw new Error('Choose a project you can create issues in.');
  const config = {
    ...(await getConfig()),
    projectId: project.id,
    projectKey: project.key,
    projectName: project.name,
    requireSecondApprover: Boolean(payload?.requireSecondApprover),
  };
  await saveConfig(config);
  return { config };
});

/* ------------------------------------------------------------------------ */
/* Change requests                                                          */
/* ------------------------------------------------------------------------ */

/** Every change request, newest first, for the Changes tab. */
resolver.define('listChanges', async () => {
  await requireJiraAdmin();
  const changes = await listChanges();
  changes.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
  return changes.map((c) => ({
    id: c.id,
    issueKey: c.issueKey,
    assetLabel: c.assetLabel,
    fromVersion: c.fromVersion,
    toVersion: c.toVersion,
    risk: c.risk.level,
    status: c.status,
    updatedAt: c.updatedAt,
  }));
});

/** Create a Jira change request for an asset's available update. */
resolver.define('proposeChange', async ({ payload, context }) => {
  await requireJiraAdmin();
  const change = await proposeChange({ assetId: String(payload?.assetId ?? ''), accountId: context.accountId });
  return { issueKey: change.issueKey, status: change.status, risk: change.risk.level };
});

/**
 * The change shown in the issue panel. The issue id comes from Forge's own
 * context (which issue the panel is rendered on), never from the payload.
 */
resolver.define('getIssueChange', async ({ context }) => {
  const issueId = context.extension?.issue?.id;
  if (!issueId) throw new Error('No issue in context');
  // The panel can only be opened by people who can see the issue, but a
  // resolver can be called directly: check BROWSE_PROJECTS on this issue.
  const { BROWSE_PROJECTS } = await myPermissions(['BROWSE_PROJECTS'], { issueId });
  if (!BROWSE_PROJECTS) throw new Error('You cannot view this issue.');
  const change = await getChange(String(issueId));
  if (!change) return { change: null };
  return { change, ...(await permissionsFor(change, context.accountId)) };
});

resolver.define('decideChange', async ({ payload, context }) => {
  const issueId = context.extension?.issue?.id;
  if (!issueId) throw new Error('No issue in context');
  const decision = payload?.decision === 'approve' ? 'approve' : 'reject';
  const change = await decideChange({ issueId: String(issueId), accountId: context.accountId, decision, reason: payload?.reason });
  return { change, ...(await permissionsFor(change, context.accountId)) };
});

export const handler = resolver.getDefinitions();
