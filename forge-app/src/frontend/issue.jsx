/**
 * ChangeGate panel on a change request issue (Jira issue view, context area).
 *
 * Shows the proposed change, its risk notes and plan, the Approve / Reject
 * buttons while it waits for a decision, and the agent's execution log once
 * it has run. All permission checks happen in the resolvers; this component
 * only hides buttons the user could not use anyway.
 */
import React, { useCallback, useEffect, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  ButtonGroup,
  Code,
  Heading,
  Inline,
  List,
  ListItem,
  Lozenge,
  SectionMessage,
  Spinner,
  Stack,
  Strong,
  Text,
  TextArea,
} from '@forge/react';
import { invoke } from '@forge/bridge';

const RISK_APPEARANCE = { low: 'success', medium: 'moved', high: 'removed' };

const STATUS = {
  proposed: { label: 'Waiting for approval', appearance: 'new' },
  approved: { label: 'Approved: waiting for agent', appearance: 'inprogress' },
  executing: { label: 'Running', appearance: 'inprogress' },
  succeeded: { label: 'Applied', appearance: 'success' },
  failed: { label: 'Failed', appearance: 'removed' },
  rolled_back: { label: 'Rolled back', appearance: 'moved' },
  rejected: { label: 'Rejected', appearance: 'default' },
};

const STEP_ICON = { ok: '✔', failed: '✘', skipped: '–' };

function App() {
  const [state, setState] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState('');

  const load = useCallback(() => {
    setError(null);
    invoke('getIssueChange').then(setState).catch((e) => setError(e.message));
  }, []);
  useEffect(load, [load]);

  const decide = async (decision) => {
    setBusy(true);
    setError(null);
    try {
      setState(await invoke('decideChange', { decision, reason: reason.trim() || undefined }));
      setReason('');
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  if (!state && !error) return <Spinner label="Loading change" />;
  if (!state?.change) {
    return error ? (
      <SectionMessage appearance="error" title="Could not load the change"><Text>{error}</Text></SectionMessage>
    ) : (
      <Text>This issue is not linked to a ChangeGate change.</Text>
    );
  }

  const { change, canDecide, reason: whyNot } = state;
  const status = STATUS[change.status] ?? { label: change.status, appearance: 'default' };
  const waiting = ['approved', 'executing'].includes(change.status);

  return (
    <Stack space="space.200">
      <Inline space="space.100" alignBlock="center" shouldWrap>
        <Lozenge appearance={status.appearance} isBold>{status.label}</Lozenge>
        <Lozenge appearance={RISK_APPEARANCE[change.risk.level]}>{`${change.risk.level} risk`}</Lozenge>
      </Inline>

      <Text>
        <Strong>{change.assetLabel}</Strong> <Code>{change.fromVersion ?? '?'}</Code> → <Code>{change.toVersion}</Code>
      </Text>
      {change.updateSummary && <Text>{change.updateSummary}</Text>}

      <Heading size="xsmall">Why this risk level</Heading>
      <List type="unordered">
        {change.risk.notes.map((n, i) => (
          <ListItem key={i}>
            <Lozenge appearance={RISK_APPEARANCE[n.level]}>{n.level}</Lozenge> {n.text}
          </ListItem>
        ))}
      </List>

      <Heading size="xsmall">{change.steps?.length ? 'Execution log' : 'Plan'}</Heading>
      {change.steps?.length ? (
        <List type="unordered">
          {change.steps.map((s, i) => (
            <ListItem key={i}>
              {STEP_ICON[s.status] ?? ''} <Strong>{s.name}</Strong>
              {s.detail ? `: ${s.detail}` : ''}
            </ListItem>
          ))}
        </List>
      ) : (
        <List type="ordered">
          {change.plan.map((step, i) => (
            <ListItem key={i}>{step}</ListItem>
          ))}
        </List>
      )}
      {change.message && <Text>{change.message}</Text>}

      {error && <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage>}

      {change.status === 'proposed' && canDecide && (
        <Stack space="space.100">
          <TextArea placeholder="Optional note for the audit trail" value={reason} onChange={(e) => setReason(e.target.value)} />
          <ButtonGroup>
            <Button appearance="primary" onClick={() => decide('approve')} isDisabled={busy}>Approve</Button>
            <Button appearance="subtle" onClick={() => decide('reject')} isDisabled={busy}>Reject</Button>
          </ButtonGroup>
        </Stack>
      )}
      {change.status === 'proposed' && !canDecide && whyNot && <Text>{whyNot}</Text>}

      {waiting && (
        <Box>
          <Button onClick={load} isDisabled={busy}>Refresh</Button>
        </Box>
      )}
    </Stack>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
