/**
 * dynamicProperties handler for the issue panel (jira:issueContext).
 *
 * Jira calls this while the panel is collapsed and shows the returned
 * lozenge next to the panel label, e.g. "ChangeGate approval  [Awaiting approval]".
 * It only reveals the status word of a change on an issue the viewer is
 * already looking at, so it needs no extra permission check.
 */
import { getChange } from './store';

const STATUS = {
  proposed: { label: 'Awaiting approval', type: 'new' },
  approved: { label: 'Approved', type: 'inprogress' },
  executing: { label: 'Running', type: 'inprogress' },
  succeeded: { label: 'Applied', type: 'success' },
  failed: { label: 'Failed', type: 'removed' },
  rolled_back: { label: 'Rolled back', type: 'moved' },
  rejected: { label: 'Rejected', type: 'default' },
};

export async function issueStatus(payload) {
  const issueId = payload?.extension?.issue?.id;
  const change = issueId ? await getChange(String(issueId)) : undefined;
  const status = change && STATUS[change.status];
  if (!status) return {};
  return { status: { type: 'lozenge', value: status } };
}
