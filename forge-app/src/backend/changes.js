/**
 * The change flow: propose -> approve/reject -> agent claims -> agent reports.
 *
 * Authorization lives here, not in the UI:
 *   propose  Jira administrators (the fleet is only visible to them)
 *   approve  Jira administrators or admins of the change's project, and,
 *   reject   if "require a second person" is on, not the proposer
 *   claim    only the agent that reported the asset (signed request)
 *   result   only the agent that claimed the change, only while executing
 */
import { assessChange } from './risk';
import { addComment, bulletList, code, createChangeIssue, doc, mention, myPermissions, paragraph, strong, text, transitionToCategory } from './jira';
import { OPEN_STATUSES, isSafeId, getAsset, getChange, getConfig, listAssets, listChanges, saveChange, updateChange } from './store';

export const assetLabel = (asset) => {
  const where = asset.namespace ? `${asset.namespace}/` : '';
  const container = asset.container && asset.container !== asset.name ? ` (${asset.container})` : '';
  return `${where}${asset.name}${container}`;
};

/** Open change per asset id, for the fleet view and duplicate checks. */
export async function openChangesByAsset() {
  const changes = await listChanges();
  return Object.fromEntries(changes.filter((c) => OPEN_STATUSES.includes(c.status)).map((c) => [c.assetId, c]));
}

/**
 * Propose updating an asset to the version its agent reported as available.
 * Creates the Jira issue as the calling user and stores the change record.
 */
export async function proposeChange({ assetId, accountId }) {
  const config = await getConfig();
  if (!config.projectId) throw new Error('Choose a Jira project for change requests on the Agent setup tab first.');

  const asset = isSafeId(assetId) ? await getAsset(assetId) : undefined;
  if (!asset) throw new Error('This asset is no longer in the fleet. Refresh the page.');
  if (!asset.availableVersion) throw new Error('The agent has not reported an available update for this asset.');
  if (asset.availableVersion === asset.version) throw new Error('The asset already runs the available version.');

  const open = (await openChangesByAsset())[assetId];
  if (open) throw new Error(`${open.issueKey} is already open for this asset.`);

  const fleet = await listAssets();
  const risk = assessChange(asset, asset.availableVersion, fleet);
  const draft = {
    assetId,
    agentId: asset.agentId,
    assetLabel: assetLabel(asset),
    kind: asset.kind,
    fromVersion: asset.version,
    toVersion: asset.availableVersion,
    updateSummary: asset.updateSummary,
    risk: { level: risk.level, notes: risk.notes },
    method: risk.method,
    plan: risk.plan,
  };

  const issue = await createChangeIssue(config.projectId, draft);
  const now = new Date().toISOString();
  const change = {
    ...draft,
    id: issue.id,
    issueKey: issue.key,
    projectId: config.projectId,
    status: 'proposed',
    proposedBy: accountId,
    proposedAt: now,
    updatedAt: now,
    steps: [],
  };
  await saveChange(change);
  return change;
}

/** What the current user may do with a change, for the issue panel. */
export async function permissionsFor(change, accountId) {
  const perms = await myPermissions(['ADMINISTER', 'ADMINISTER_PROJECTS'], { issueId: change.id });
  const isApprover = perms.ADMINISTER || perms.ADMINISTER_PROJECTS;
  const { requireSecondApprover } = await getConfig();
  const blockedAsProposer = Boolean(requireSecondApprover) && change.proposedBy === accountId;
  return {
    canDecide: change.status === 'proposed' && isApprover && !blockedAsProposer,
    reason: !isApprover
      ? 'Only Jira administrators or administrators of this project can approve changes.'
      : blockedAsProposer
        ? 'A second person must approve: you proposed this change.'
        : undefined,
  };
}

/** Approve or reject a proposed change. */
export async function decideChange({ issueId, accountId, decision, reason }) {
  const change = await getChange(issueId);
  if (!change) throw new Error('This issue is not a ChangeGate change.');
  if (change.status !== 'proposed') throw new Error(`This change is already ${change.status}.`);

  const { canDecide, reason: denied } = await permissionsFor(change, accountId);
  if (!canDecide) throw new Error(denied ?? 'You cannot decide on this change.');

  const approved = decision === 'approve';
  const updated = await updateChange(change.id, {
    status: approved ? 'approved' : 'rejected',
    decidedBy: accountId,
    decidedAt: new Date().toISOString(),
    decisionReason: reason ? String(reason).slice(0, 500) : undefined,
  });

  // The audit trail lives on the issue too, as the approver's own comment.
  await addComment(
    change.id,
    doc(
      paragraph(
        approved ? strong('Approved') : strong('Rejected'),
        text(' by '),
        mention(accountId),
        text(approved ? `. Agent ${change.agentId} will apply it on its next check-in.` : '.'),
      ),
      ...(reason ? [paragraph(text(String(reason).slice(0, 500)))] : []),
    ),
    'user',
  );
  if (approved) await transitionToCategory(change.id, 'indeterminate', 'user');
  return updated;
}

/**
 * Hand every approved change of this agent to it, marking them executing.
 * The agent gets everything it needs from our record, never from Jira text.
 */
export async function claimChanges(agentId) {
  const approved = (await listChanges()).filter((c) => c.agentId === agentId && c.status === 'approved');
  const work = [];
  for (const change of approved) {
    const asset = await getAsset(change.assetId);
    if (!asset) {
      await finishChange(change, { status: 'failed', message: 'The asset disappeared from the inventory before the change ran.', steps: [] });
      continue;
    }
    await updateChange(change.id, { status: 'executing', claimedAt: new Date().toISOString() });
    work.push({
      changeId: change.id,
      issueKey: change.issueKey,
      method: change.method,
      fromVersion: change.fromVersion,
      toVersion: change.toVersion,
      asset: {
        id: asset.id,
        kind: asset.kind,
        name: asset.name,
        namespace: asset.namespace,
        cluster: asset.cluster,
        container: asset.container,
        image: asset.image,
        version: asset.version,
        deploy: asset.deploy,
        details: asset.details,
      },
    });
  }
  return work;
}

const RESULT_HEADLINE = {
  succeeded: '✅ Change applied',
  failed: '❌ Change failed',
  rolled_back: '↩️ Change rolled back',
};
const STEP_ICON = { ok: '✔', failed: '✘', skipped: '–' };

async function finishChange(change, result) {
  const updated = await updateChange(change.id, {
    status: result.status,
    message: result.message,
    steps: result.steps,
    finishedAt: new Date().toISOString(),
  });
  // The result is already stored: a failed comment must not make the agent
  // retry (it would be told the change is no longer executing).
  try {
    await addComment(
      change.id,
      doc(
        paragraph(strong(RESULT_HEADLINE[result.status]), text(' by agent '), code(change.agentId), text(result.message ? `: ${result.message}` : '.')),
        ...(result.steps.length
          ? [bulletList(result.steps.map((s) => [text(`${STEP_ICON[s.status]} `), strong(s.name), ...(s.detail ? [text(`: ${s.detail}`)] : [])]))]
          : []),
      ),
      'app',
    );
  } catch (err) {
    console.warn(`changegate: result stored but commenting on ${change.issueKey} failed: ${err.message}`);
  }
  if (result.status === 'succeeded') await transitionToCategory(change.id, 'done', 'app');
  return updated;
}

/** Store the agent's report on a change it claimed. */
export async function recordResult(result) {
  const change = await getChange(result.changeId);
  // Same error for "unknown" and "not yours", so an agent cannot probe for other agents' changes.
  if (!change || change.agentId !== result.agentId) throw new Error('unknown change');
  if (change.status !== 'executing') throw new Error(`change is ${change.status}, not executing`);
  return finishChange(change, result);
}
