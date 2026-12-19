/**
 * Jira REST helpers for change requests.
 *
 * Two kinds of caller:
 *   asUser() - from resolvers, on behalf of the person clicking. Jira applies
 *              that person's own permissions, so they cannot create issues in
 *              projects they cannot see.
 *   asApp()  - from the agent web trigger, where no user is present (posting
 *              the result comment). The agent never chooses the issue: it
 *              only sends a change id, and the issue comes from our own
 *              stored change record.
 *
 * Text in issue bodies is built as Atlassian Document Format (ADF) nodes, so
 * agent-supplied strings are always plain text and never parsed as markup.
 */
import api, { route } from '@forge/api';

/* ------------------------------------------------------------------------ */
/* ADF builders                                                             */
/* ------------------------------------------------------------------------ */

export const text = (t, marks) => ({ type: 'text', text: String(t), ...(marks ? { marks } : {}) });
export const strong = (t) => text(t, [{ type: 'strong' }]);
export const code = (t) => text(t, [{ type: 'code' }]);
export const mention = (accountId) => ({ type: 'mention', attrs: { id: accountId } });
export const paragraph = (...content) => ({ type: 'paragraph', content: content.filter(Boolean) });
export const heading = (level, t) => ({ type: 'heading', attrs: { level }, content: [text(t)] });
export const bulletList = (items) => ({
  type: 'bulletList',
  content: items.map((item) => ({ type: 'listItem', content: [paragraph(...(Array.isArray(item) ? item : [text(item)]))] })),
});
export const orderedList = (items) => ({
  type: 'orderedList',
  content: items.map((item) => ({ type: 'listItem', content: [paragraph(text(item))] })),
});
export const doc = (...content) => ({ type: 'doc', version: 1, content });

const RISK_LABEL = { low: 'LOW', medium: 'MEDIUM', high: 'HIGH' };

/** Issue description for a new change request. */
export function changeDescription(change) {
  return doc(
    // Jira puts app panels at the bottom of the right-hand column, collapsed,
    // so say where to approve at the top of the description.
    {
      type: 'panel',
      attrs: { panelType: 'info' },
      content: [paragraph(strong('To approve or reject: '), text('open the "ChangeGate approval" panel at the bottom of the right-hand column of this issue.'))],
    },
    paragraph(
      text('ChangeGate proposes updating '),
      strong(change.assetLabel),
      text(' from '),
      code(change.fromVersion ?? 'unknown'),
      text(' to '),
      code(change.toVersion),
      text('.'),
    ),
    ...(change.updateSummary ? [paragraph(text(change.updateSummary))] : []),
    heading(3, `Risk: ${RISK_LABEL[change.risk.level]}`),
    bulletList(change.risk.notes.map((n) => [strong(`${RISK_LABEL[n.level]}: `), text(n.text)])),
    heading(3, 'Plan'),
    orderedList(change.plan),
    paragraph(
      text('Nothing runs until this change is approved in the ChangeGate approval panel. The agent '),
      code(change.agentId),
      text(' then applies it and reports the result here.'),
    ),
  );
}

/* ------------------------------------------------------------------------ */
/* REST calls                                                               */
/* ------------------------------------------------------------------------ */

async function ok(res, what) {
  if (res.ok) return res.status === 204 ? null : res.json();
  // Jira error bodies describe the request, not secrets: safe to surface.
  let detail = '';
  try {
    const body = await res.json();
    detail = [...(body.errorMessages ?? []), ...Object.values(body.errors ?? {})].join('; ');
  } catch {
    /* body was not JSON */
  }
  throw new Error(`${what} failed (HTTP ${res.status})${detail ? `: ${detail}` : ''}`);
}

/** Projects the current user can create issues in, for the settings picker. */
export async function listProjectsAsUser() {
  const res = await api.asUser().requestJira(route`/rest/api/3/project/search?action=create&maxResults=100&orderBy=name`);
  const data = await ok(res, 'Listing projects');
  return (data.values ?? []).map((p) => ({ id: p.id, key: p.key, name: p.name }));
}

/**
 * Choose the issue type for change requests: "Change" if the project has it
 * (Jira Service Management), then "Task", else the first non-subtask type.
 */
async function pickIssueType(projectId) {
  const res = await api.asUser().requestJira(route`/rest/api/3/issue/createmeta/${projectId}/issuetypes?maxResults=50`);
  const data = await ok(res, 'Reading issue types');
  // The response field was renamed from "values" to "issueTypes"; accept both.
  const types = (data.issueTypes ?? data.values ?? []).filter((t) => !t.subtask);
  const byName = (n) => types.find((t) => t.name.toLowerCase() === n);
  const chosen = byName('change') ?? byName('task') ?? types[0];
  if (!chosen) throw new Error('The configured project has no issue type ChangeGate can use');
  return chosen.id;
}

/**
 * Create the Jira issue for a change, as the proposing user.
 * The `changegate` issue property makes the ChangeGate panel appear on it.
 */
export async function createChangeIssue(projectId, change) {
  const issuetypeId = await pickIssueType(projectId);
  const res = await api.asUser().requestJira(route`/rest/api/3/issue`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fields: {
        project: { id: projectId },
        issuetype: { id: issuetypeId },
        summary: `Update ${change.assetLabel} to ${change.toVersion}`.slice(0, 250),
        description: changeDescription(change),
      },
      properties: [{ key: 'changegate', value: { assetId: change.assetId, risk: change.risk.level } }],
    }),
  });
  const data = await ok(res, 'Creating the Jira issue');
  return { id: data.id, key: data.key };
}

/** Add an ADF comment. `as` is 'user' or 'app'. */
export async function addComment(issueId, body, as = 'app') {
  const caller = as === 'user' ? api.asUser() : api.asApp();
  const res = await caller.requestJira(route`/rest/api/3/issue/${issueId}/comment`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ body }),
  });
  await ok(res, 'Adding a comment');
}

/**
 * Move the issue to the first status in a status category
 * ('indeterminate' = In Progress, 'done' = Done) if the workflow allows it.
 * Workflows differ per project, so this is best effort: failures are logged
 * and never block the change flow.
 */
export async function transitionToCategory(issueId, categoryKey, as = 'app') {
  try {
    const caller = as === 'user' ? api.asUser() : api.asApp();
    const res = await caller.requestJira(route`/rest/api/3/issue/${issueId}/transitions`);
    const data = await ok(res, 'Reading transitions');
    const transition = (data.transitions ?? []).find((t) => t.to?.statusCategory?.key === categoryKey);
    if (!transition) return false;
    const post = await caller.requestJira(route`/rest/api/3/issue/${issueId}/transitions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ transition: { id: transition.id } }),
    });
    await ok(post, 'Transitioning the issue');
    return true;
  } catch (err) {
    console.warn(`changegate: could not move issue ${issueId} to ${categoryKey}: ${err.message}`);
    return false;
  }
}

/** Global and project permissions of the current user, as { KEY: boolean }. */
export async function myPermissions(keys, { projectId, issueId } = {}) {
  const permissions = keys.join(',');
  let path;
  if (issueId) path = route`/rest/api/3/mypermissions?issueId=${issueId}&permissions=${permissions}`;
  else if (projectId) path = route`/rest/api/3/mypermissions?projectId=${projectId}&permissions=${permissions}`;
  else path = route`/rest/api/3/mypermissions?permissions=${permissions}`;
  const data = await ok(await api.asUser().requestJira(path), 'Checking permissions');
  return Object.fromEntries(keys.map((k) => [k, Boolean(data?.permissions?.[k]?.havePermission)]));
}
