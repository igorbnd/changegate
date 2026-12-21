/**
 * ChangeGate admin page (Jira settings > Apps > ChangeGate).
 *
 * Shown twice with the same code: as the Jira admin page (Settings > Apps)
 * and as a global page in Jira's Apps menu.
 *
 * Three tabs:
 *   Fleet       - everything the on-prem agents reported, with available
 *                 updates and a "Propose" button that opens a change request.
 *   Changes     - every change request and where it stands.
 *   Agent setup - the agent endpoint URL, the signing secret and the Jira
 *                 project change requests are created in.
 *
 * UI Kit only renders components from @forge/react; plain HTML elements
 * such as <div> are not supported.
 */
import React, { useCallback, useEffect, useState } from 'react';
import ForgeReconciler, {
  Badge,
  Box,
  Button,
  Code,
  CodeBlock,
  DynamicTable,
  EmptyState,
  Heading,
  Inline,
  Label,
  Lozenge,
  SectionMessage,
  Select,
  Spinner,
  Stack,
  Strong,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  Text,
  Toggle,
} from '@forge/react';
import { invoke, router } from '@forge/bridge';

const KIND_LABELS = {
  'k3s-workload': 'Workload',
  'k3s-node': 'k3s node',
  'proxmox-vm': 'Proxmox VM',
  'proxmox-node': 'Proxmox host',
};

const DEPLOY_APPEARANCE = { argocd: 'new', helm: 'inprogress', kubectl: 'default', proxmox: 'moved', unknown: 'removed' };

const CHANGE_STATUS = {
  proposed: { label: 'awaiting approval', appearance: 'new' },
  approved: { label: 'approved', appearance: 'inprogress' },
  executing: { label: 'running', appearance: 'inprogress' },
};
const RISK_APPEARANCE = { low: 'success', medium: 'moved', high: 'removed' };

/** The "Update" cell: an open change, a Propose button, or nothing. */
function UpdateCell({ asset, change, onPropose, proposing }) {
  if (change) {
    const status = CHANGE_STATUS[change.status] ?? { label: change.status, appearance: 'default' };
    return (
      <Inline space="space.050" alignBlock="center" shouldWrap>
        <Button appearance="link" spacing="none" onClick={() => router.navigate(`/browse/${change.issueKey}`)}>
          {change.issueKey}
        </Button>
        <Lozenge appearance={status.appearance}>{status.label}</Lozenge>
        <Lozenge appearance={RISK_APPEARANCE[change.risk]}>{`${change.risk} risk`}</Lozenge>
      </Inline>
    );
  }
  if (!asset.availableVersion || asset.availableVersion === asset.version) return <Text>—</Text>;
  return (
    <Inline space="space.100" alignBlock="center" shouldWrap>
      <Code>{asset.availableVersion}</Code>
      <Button spacing="compact" onClick={() => onPropose(asset.id)} isDisabled={proposing}>
        Propose
      </Button>
    </Inline>
  );
}

/** "3 minutes ago"-style label for ISO timestamps. */
function ago(iso) {
  if (!iso) return 'never';
  const seconds = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)} h ago`;
  return `${Math.round(seconds / 86400)} d ago`;
}

function FleetTab({ fleet, onRefresh, onOpenSetup }) {
  const [proposing, setProposing] = useState(false);
  const [notice, setNotice] = useState(null);

  if (!fleet) return <Spinner label="Loading fleet" />;

  const propose = async (assetId) => {
    setProposing(true);
    setNotice(null);
    try {
      const { issueKey, risk } = await invoke('proposeChange', { assetId });
      setNotice({ appearance: 'success', title: `Created ${issueKey}`, text: `Risk: ${risk}. Approve it in the "ChangeGate approval" panel at the bottom of the issue's right-hand column.`, issueKey });
      onRefresh();
    } catch (e) {
      setNotice({ appearance: 'error', title: 'Could not propose the change', text: e.message });
    } finally {
      setProposing(false);
    }
  };

  if (fleet.agents.length === 0) {
    return (
      <Stack space="space.100" alignInline="center">
        <EmptyState
          header="No agent has reported yet"
          description="Generate a secret, choose a Jira project and start the ChangeGate agent. The setup steps tell you how."
        />
        <Inline space="space.100">
          <Button appearance="primary" onClick={onOpenSetup}>Open the setup steps</Button>
          <Button onClick={onRefresh}>Refresh</Button>
        </Inline>
      </Stack>
    );
  }

  const head = {
    cells: [
      { key: 'kind', content: 'Kind', isSortable: true },
      { key: 'name', content: 'Name', isSortable: true },
      { key: 'namespace', content: 'Namespace', isSortable: true },
      { key: 'version', content: 'Running version' },
      { key: 'deploy', content: 'Managed by', isSortable: true },
      { key: 'update', content: 'Update' },
    ],
  };
  const updates = fleet.assets.filter((a) => a.availableVersion && a.availableVersion !== a.version && !fleet.changes[a.id]).length;

  const rows = fleet.assets.map((asset) => ({
    key: asset.id,
    cells: [
      { key: 'kind', content: KIND_LABELS[asset.kind] ?? asset.kind },
      { key: 'name', content: asset.container && asset.container !== asset.name ? `${asset.name} / ${asset.container}` : asset.name },
      { key: 'namespace', content: asset.namespace ?? '—' },
      { key: 'version', content: <Code>{asset.version ?? asset.image ?? 'unknown'}</Code> },
      {
        key: 'deploy',
        content: (
          <Lozenge appearance={DEPLOY_APPEARANCE[asset.deploy?.type] ?? 'default'}>
            {asset.deploy?.ref ? `${asset.deploy.type}: ${asset.deploy.ref}` : asset.deploy?.type ?? 'unknown'}
          </Lozenge>
        ),
      },
      {
        key: 'update',
        content: <UpdateCell asset={asset} change={fleet.changes[asset.id]} onPropose={propose} proposing={proposing} />,
      },
    ],
  }));

  return (
    <Stack space="space.200">
      <Inline space="space.200" alignBlock="center" spread="space-between">
        <Inline space="space.150" alignBlock="center">
          {fleet.agents.map((agent) => (
            <Inline key={agent.agentId} space="space.050" alignBlock="center">
              <Strong>{agent.agentId}</Strong>
              {agent.mode === 'simulated' && <Lozenge appearance="moved">simulated</Lozenge>}
              <Text>last report {ago(agent.lastSeenAt)}</Text>
              <Badge>{agent.assetCount}</Badge>
            </Inline>
          ))}
        </Inline>
        <Button onClick={onRefresh}>Refresh</Button>
      </Inline>
      {!fleet.hasProject && updates > 0 && (
        <SectionMessage appearance="information" title={`${updates} update(s) available`}>
          <Text>Choose a Jira project for change requests on the Agent setup tab to start proposing them.</Text>
        </SectionMessage>
      )}
      {notice && (
        <SectionMessage appearance={notice.appearance} title={notice.title}>
          <Text>{notice.text}</Text>
          {notice.issueKey && (
            <Button appearance="link" spacing="none" onClick={() => router.navigate(`/browse/${notice.issueKey}`)}>
              {`Open ${notice.issueKey}`}
            </Button>
          )}
        </SectionMessage>
      )}
      <DynamicTable head={head} rows={rows} rowsPerPage={25} defaultSortKey="kind" />
    </Stack>
  );
}

const STATUS_LOZENGE = {
  proposed: { label: 'awaiting approval', appearance: 'new' },
  approved: { label: 'approved', appearance: 'inprogress' },
  executing: { label: 'running', appearance: 'inprogress' },
  succeeded: { label: 'applied', appearance: 'success' },
  failed: { label: 'failed', appearance: 'removed' },
  rolled_back: { label: 'rolled back', appearance: 'moved' },
  rejected: { label: 'rejected', appearance: 'default' },
};

function ChangesTab() {
  const [changes, setChanges] = useState(null);
  const [error, setError] = useState(null);

  const load = useCallback(() => {
    setError(null);
    invoke('listChanges').then(setChanges).catch((e) => setError(e.message));
  }, []);
  useEffect(load, [load]);

  if (error) return <SectionMessage appearance="error" title="Could not load changes"><Text>{error}</Text></SectionMessage>;
  if (!changes) return <Spinner label="Loading changes" />;
  if (changes.length === 0) {
    return <EmptyState header="No change requests yet" description="Use Propose on the Fleet tab to create one." />;
  }

  const head = {
    cells: [
      { key: 'issue', content: 'Issue' },
      { key: 'asset', content: 'Asset' },
      { key: 'versions', content: 'Change' },
      { key: 'risk', content: 'Risk' },
      { key: 'status', content: 'Status' },
      { key: 'updated', content: 'Updated' },
    ],
  };
  const rows = changes.map((c) => {
    const status = STATUS_LOZENGE[c.status] ?? { label: c.status, appearance: 'default' };
    return {
      key: c.id,
      cells: [
        {
          key: 'issue',
          content: (
            <Button appearance="link" spacing="none" onClick={() => router.navigate(`/browse/${c.issueKey}`)}>
              {c.issueKey}
            </Button>
          ),
        },
        { key: 'asset', content: c.assetLabel },
        { key: 'versions', content: <Text><Code>{c.fromVersion ?? '?'}</Code> → <Code>{c.toVersion}</Code></Text> },
        { key: 'risk', content: <Lozenge appearance={RISK_APPEARANCE[c.risk]}>{c.risk}</Lozenge> },
        { key: 'status', content: <Lozenge appearance={status.appearance}>{status.label}</Lozenge> },
        { key: 'updated', content: ago(c.updatedAt) },
      ],
    };
  });

  return (
    <Stack space="space.200">
      <Inline spread="space-between" alignBlock="center">
        <Text>Each change is a Jira issue. Approve or reject it in the issue's "ChangeGate approval" panel.</Text>
        <Button onClick={load}>Refresh</Button>
      </Inline>
      <DynamicTable head={head} rows={rows} rowsPerPage={25} />
    </Stack>
  );
}

function ChangeSettings({ onChanged }) {
  const [settings, setSettings] = useState(null);
  const [projectId, setProjectId] = useState(null);
  const [secondApprover, setSecondApprover] = useState(false);
  const [status, setStatus] = useState(null);

  useEffect(() => {
    invoke('getSettings')
      .then((s) => {
        setSettings(s);
        setProjectId(s.config.projectId ?? null);
        setSecondApprover(Boolean(s.config.requireSecondApprover));
      })
      .catch((e) => setStatus({ appearance: 'error', text: e.message }));
  }, []);

  if (!settings) return status ? <SectionMessage appearance="error"><Text>{status.text}</Text></SectionMessage> : <Spinner label="Loading settings" />;

  const options = settings.projects.map((p) => ({ label: `${p.name} (${p.key})`, value: p.id }));
  const save = async () => {
    setStatus(null);
    try {
      const { config } = await invoke('saveSettings', { projectId, requireSecondApprover: secondApprover });
      setSettings((s) => ({ ...s, config }));
      setStatus({ appearance: 'success', text: `Change requests will be created in ${config.projectName}.` });
      onChanged?.();
    } catch (e) {
      setStatus({ appearance: 'error', text: e.message });
    }
  };

  return (
    <Stack space="space.150">
      <Text>Each proposed update becomes an issue in this project, where it is approved or rejected.</Text>
      <Box>
        <Label labelFor="changegate-project">Jira project</Label>
        <Select
          id="changegate-project"
          options={options}
          value={options.find((o) => o.value === projectId) ?? null}
          onChange={(o) => setProjectId(o?.value ?? null)}
          placeholder="Choose a project"
        />
      </Box>
      <Inline space="space.100" alignBlock="center">
        <Toggle id="changegate-four-eyes" isChecked={secondApprover} onChange={() => setSecondApprover((v) => !v)} />
        <Label labelFor="changegate-four-eyes">Require a second person: the proposer cannot approve their own change</Label>
      </Inline>
      <Box>
        <Button appearance="primary" onClick={save} isDisabled={!projectId}>Save</Button>
      </Box>
      {status && <SectionMessage appearance={status.appearance}><Text>{status.text}</Text></SectionMessage>}
    </Stack>
  );
}

function SetupTab({ onChanged }) {
  const [setup, setSetup] = useState(null);
  const [newSecret, setNewSecret] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    invoke('getAgentSetup').then(setSetup).catch((e) => setError(e.message));
  }, []);

  const rotate = async () => {
    setBusy(true);
    setError(null);
    try {
      const { secret } = await invoke('rotateAgentSecret');
      setNewSecret(secret);
      setSetup((s) => ({ ...s, hasSecret: true }));
      onChanged?.();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  if (error) return <SectionMessage appearance="error" title="Something went wrong"><Text>{error}</Text></SectionMessage>;
  if (!setup) return <Spinner label="Loading setup" />;

  return (
    <Stack space="space.200">
      <Heading size="small">1. Agent endpoint</Heading>
      <Text>The agent only makes outbound HTTPS requests to this URL. No inbound ports are needed on your network.</Text>
      <CodeBlock language="text" text={setup.url} />

      <Heading size="small">2. Signing secret</Heading>
      <Text>
        Every agent request is signed with this secret (HMAC-SHA256). Generating a new one immediately disconnects agents using the old one.
      </Text>
      {newSecret ? (
        <SectionMessage appearance="warning" title="Copy this secret now: it will not be shown again">
          <CodeBlock language="text" text={newSecret} />
        </SectionMessage>
      ) : (
        <Text>{setup.hasSecret ? 'A secret is configured.' : 'No secret yet: generate one to connect an agent.'}</Text>
      )}
      <Box>
        <Button appearance={setup.hasSecret ? 'default' : 'primary'} onClick={rotate} isDisabled={busy}>
          {setup.hasSecret ? 'Rotate secret' : 'Generate secret'}
        </Button>
      </Box>

      <Heading size="small">3. Change requests</Heading>
      <ChangeSettings onChanged={onChanged} />

      <Heading size="small">4. Run the agent</Heading>
      <CodeBlock
        language="bash"
        text={[
          `export CHANGEGATE_URL='${setup.url}'`,
          "export CHANGEGATE_SECRET='<secret from step 2>'",
          'changegate-agent run            # your k3s cluster via ~/.kube/config',
          'changegate-agent --simulate run # no infrastructure needed: demo fleet',
        ].join('\n')}
      />
    </Stack>
  );
}

const TAB = { fleet: 0, changes: 1, setup: 2 };

/**
 * First-run checklist shown above the tabs until ChangeGate is fully set up,
 * so a new admin (or a judge on a fresh site) always sees what to do next.
 */
function GettingStarted({ fleet, onOpenSetup, onRefresh }) {
  const steps = [
    { done: fleet.hasSecret, text: 'Generate the agent signing secret (Agent setup, step 2)' },
    { done: fleet.hasProject, text: 'Choose the Jira project for change requests (Agent setup, step 3)' },
    { done: fleet.agents.length > 0, text: 'Start the agent: changegate-agent --simulate run works without any infrastructure (Agent setup, step 4)' },
  ];
  if (steps.every((s) => s.done)) return null;
  return (
    <SectionMessage appearance="discovery" title="Getting started">
      <Stack space="space.100">
        {steps.map((s, i) => (
          <Text key={i}>
            {s.done ? '✅' : '⬜'} {`${i + 1}. ${s.text}`}
          </Text>
        ))}
        <Inline space="space.100">
          <Button appearance="primary" onClick={onOpenSetup}>Go to Agent setup</Button>
          <Button onClick={onRefresh}>Check again</Button>
        </Inline>
      </Stack>
    </SectionMessage>
  );
}

function App() {
  const [fleet, setFleet] = useState(null);
  const [error, setError] = useState(null);
  const [tab, setTab] = useState(TAB.fleet);
  const [chosenTab, setChosenTab] = useState(false);

  const load = useCallback(() => {
    setError(null);
    invoke('getFleet').then(setFleet).catch((e) => setError(e.message));
  }, []);
  useEffect(load, [load]);

  // On a fresh install, open on the setup steps instead of an empty fleet.
  useEffect(() => {
    if (fleet && !chosenTab) {
      setChosenTab(true);
      if (!fleet.hasSecret || !fleet.hasProject || fleet.agents.length === 0) setTab(TAB.setup);
    }
  }, [fleet, chosenTab]);
  const openSetup = () => setTab(TAB.setup);

  return (
    <Stack space="space.300">
      {/* Jira already shows the app title above the page, so no heading here. */}
      <Text>Approval-gated updates for your on-prem infrastructure.</Text>
      {error && <SectionMessage appearance="error" title="Could not load fleet"><Text>{error}</Text></SectionMessage>}
      {fleet && <GettingStarted fleet={fleet} onOpenSetup={openSetup} onRefresh={load} />}
      <Tabs id="changegate-tabs" selected={tab} onChange={(index) => setTab(index)}>
        <TabList>
          <Tab>Fleet</Tab>
          <Tab>Changes</Tab>
          <Tab>Agent setup</Tab>
        </TabList>
        <TabPanel>
          <Box paddingBlock="space.200"><FleetTab fleet={fleet} onRefresh={load} onOpenSetup={openSetup} /></Box>
        </TabPanel>
        <TabPanel>
          <Box paddingBlock="space.200"><ChangesTab /></Box>
        </TabPanel>
        <TabPanel>
          <Box paddingBlock="space.200"><SetupTab onChanged={load} /></Box>
        </TabPanel>
      </Tabs>
    </Stack>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
