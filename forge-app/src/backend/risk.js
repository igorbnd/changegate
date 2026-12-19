/**
 * Context-based risk assessment for a proposed change.
 *
 * Pure functions only (no Forge APIs), so they are unit tested directly and
 * can later be reused by a Rovo action.
 *
 * The assessment looks at more than the version number: it uses what the
 * agent told us about the asset (how it is deployed, whether it holds data,
 * whether it runs on every node) and about the rest of the fleet (how many
 * control-plane nodes exist, which VM hosts which k3s node, ...).
 *
 * Output:
 *   level  'low' | 'medium' | 'high'   the worst level of any note
 *   notes  [{ level, text }]           why, in plain language
 *   method how the agent will apply it (decides the plan and the rollback)
 *   plan   [string]                    the steps the agent will run, in order
 */

const LEVELS = ['low', 'medium', 'high'];
const worst = (a, b) => (LEVELS.indexOf(a) >= LEVELS.indexOf(b) ? a : b);

/**
 * Parse the numeric core of a version tag.
 * 'v1.33.6+k3s1' -> [1, 33, 6]; '29.0.4-apache' -> [29, 0, 4]; 'latest' -> null
 */
export function parseVersion(v) {
  const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(String(v ?? '').trim());
  if (!m) return null;
  return [m[1], m[2], m[3]].map((n) => Number(n ?? 0));
}

/** 'major' | 'minor' | 'patch' | 'same' | 'downgrade' | 'unknown' */
export function versionJump(from, to) {
  const a = parseVersion(from);
  const b = parseVersion(to);
  if (!a || !b) return 'unknown';
  for (let i = 0; i < 3; i += 1) {
    if (b[i] > a[i]) return ['major', 'minor', 'patch'][i];
    if (b[i] < a[i]) return 'downgrade';
  }
  return 'same';
}

// Workloads that everything else depends on: a failure here is never local.
const CRITICAL_INFRA = [
  { match: /traefik|ingress|nginx-ingress|haproxy/, text: 'Ingress controller: all web traffic to the cluster goes through it, so a failed update takes every app offline.' },
  { match: /argocd|flux/, text: 'GitOps controller: while it is down no application in the cluster is synced or self-healed.' },
  { match: /metallb|kube-vip|speaker/, text: 'Load balancer: if it fails, services lose their external IP addresses.' },
  { match: /coredns/, text: 'Cluster DNS: if it fails, workloads cannot find each other.' },
  { match: /cert-manager/, text: 'Certificate manager: a broken version can stop TLS certificates from renewing.' },
];

const DATABASES = /postgres|mysql|mariadb|mongo|redis|valkey|clickhouse|elasticsearch|opensearch/;

/** How the agent applies a change, chosen from what manages the asset. */
export function changeMethod(asset) {
  if (asset.kind === 'proxmox-vm') return 'vm-packages';
  if (asset.kind === 'proxmox-node') return 'hypervisor';
  if (asset.kind === 'k3s-node') return 'k3s-node';
  const type = asset.deploy?.type;
  if (type === 'argocd') return 'gitops';
  if (type === 'helm') return 'helm';
  if (type === 'kubectl') return 'image-patch';
  return 'manual';
}

function planFor(method, asset, toVersion) {
  const stateful = asset.details?.workloadKind === 'StatefulSet';
  const where = asset.namespace ? `${asset.namespace}/${asset.name}` : asset.name;
  switch (method) {
    case 'image-patch':
      return [
        ...(stateful ? ['Snapshot the persistent volumes'] : []),
        `Record the current image of ${where} as the rollback point`,
        `Set the ${asset.container ?? asset.name} image to ${asset.image ?? asset.name}:${toVersion}`,
        'Wait for the rollout (all replicas ready, 5 min timeout)',
        'If the health check fails: restore the previous image and wait for it to be ready',
      ];
    case 'helm':
      return [
        ...(stateful ? ['Snapshot the persistent volumes'] : []),
        `Record the current revision of Helm release ${asset.deploy?.ref ?? asset.name}`,
        `helm upgrade --reuse-values with image tag ${toVersion}`,
        'Wait for the rollout (all replicas ready, 5 min timeout)',
        'If the health check fails: helm rollback to the recorded revision',
      ];
    case 'gitops':
      return [
        `Commit version ${toVersion} for ArgoCD application ${asset.deploy?.ref ?? asset.name} to its git repository`,
        'Wait for ArgoCD to sync and report the application Healthy',
        'If it does not become Healthy: revert the commit and let ArgoCD sync back',
      ];
    case 'vm-packages':
      return [
        `Take a Proxmox snapshot of VM ${asset.name}`,
        'Install the pending package updates',
        'Reboot if the updates require it',
        'Health check: the VM boots and the guest agent responds',
        'If the health check fails: roll the VM back to the snapshot',
      ];
    case 'k3s-node':
      return [
        `Cordon and drain node ${asset.name}`,
        `Upgrade k3s on ${asset.name} to ${toVersion}`,
        'Wait for the node to report Ready, then uncordon it',
        'If the node does not become Ready: reinstall the previous k3s version',
      ];
    case 'hypervisor':
      return [
        `Shut down or migrate the VMs on ${asset.name}`,
        'Install the Proxmox updates and reboot the host',
        'Health check: the host is back and all VMs start',
        'If the health check fails: manual recovery (hypervisors cannot be snapshotted)',
      ];
    default:
      return ['ChangeGate cannot tell how this asset is managed: apply the change manually.'];
  }
}

/**
 * Assess the risk of moving `asset` to `toVersion`.
 *
 * @param asset  the asset record from the fleet (validated agent data)
 * @param toVersion the target version
 * @param fleet  every asset ChangeGate knows about (for context)
 */
export function assessChange(asset, toVersion, fleet = []) {
  const notes = [];
  const add = (level, text) => notes.push({ level, text });
  const from = asset.version;
  const name = `${asset.image ?? ''} ${asset.name}`.toLowerCase();
  const stateful = asset.details?.workloadKind === 'StatefulSet';
  const isDatabase = DATABASES.test(name);
  const method = changeMethod(asset);

  // 1. Version distance.
  if (asset.kind !== 'proxmox-vm') {
    const jump = versionJump(from, toVersion);
    if (jump === 'major') add('high', `Major version upgrade (${from} → ${toVersion}): expect breaking changes, so read the release notes first.`);
    else if (jump === 'minor') add('medium', `Minor version upgrade (${from} → ${toVersion}): new features, usually backwards compatible.`);
    else if (jump === 'patch') add('low', `Patch upgrade (${from} → ${toVersion}): bug and security fixes only.`);
    else if (jump === 'downgrade') add('high', `This is a downgrade (${from} → ${toVersion}): data written by the newer version may not be readable.`);
    else if (jump === 'unknown') add('medium', `The versions ${from ?? '(unknown)'} and ${toVersion} cannot be compared, so the size of the change is unknown.`);
  }
  if (String(from).toLowerCase() === 'latest') {
    add('medium', 'The workload runs the unpinned "latest" tag, so the previous image cannot be reproduced exactly on rollback. Pin a version.');
  }

  // 2. What kind of thing it is.
  if (stateful || isDatabase) {
    const jump = versionJump(from, toVersion);
    if (isDatabase && jump === 'major') {
      add('high', 'Database major upgrade: the on-disk format usually changes and needs a dump/restore or an upgrade tool. Rolling the image back will not undo that, so take a backup first.');
    } else {
      add('medium', 'Stateful workload: its data lives on persistent volumes. A rollback restores the image, not the data, so take a snapshot first.');
    }
  }
  if (asset.details?.workloadKind === 'DaemonSet') {
    const nodes = fleet.filter((a) => a.kind === 'k3s-node' && a.cluster === asset.cluster).length;
    add('medium', `DaemonSet: runs on every node${nodes ? ` (${nodes} in cluster ${asset.cluster})` : ''}, so a bad version hits all of them at once.`);
  }
  for (const infra of CRITICAL_INFRA) {
    if (asset.kind === 'k3s-workload' && infra.match.test(name)) {
      add('medium', infra.text);
      break;
    }
  }

  // 3. How it will be applied.
  if (method === 'gitops') {
    add('low', `Managed by ArgoCD application "${asset.deploy?.ref ?? asset.name}": ChangeGate changes git and lets ArgoCD sync. It never patches the live object, because ArgoCD would revert that.`);
  } else if (method === 'helm') {
    add('low', `Managed by Helm release "${asset.deploy?.ref ?? asset.name}": the upgrade and rollback go through Helm, so the release history stays consistent.`);
  } else if (method === 'manual') {
    add('medium', 'ChangeGate cannot tell how this asset is deployed, so it cannot apply or roll back the change automatically.');
  }

  // 4. Nodes and hosts: look at the rest of the fleet.
  if (asset.kind === 'k3s-node') {
    const nodes = fleet.filter((a) => a.kind === 'k3s-node' && a.cluster === asset.cluster);
    const controlPlanes = nodes.filter((n) => /control-plane|master/.test(n.details?.roles ?? ''));
    const isControlPlane = /control-plane|master/.test(asset.details?.roles ?? '');
    if (isControlPlane && controlPlanes.length <= 1) {
      add('high', 'This is the only control-plane node: the Kubernetes API is unavailable during the upgrade, so nothing can be deployed or rescheduled.');
    } else if (isControlPlane) {
      add('medium', `Control-plane node (${controlPlanes.length} in the cluster): upgrade control-plane nodes one at a time, before the workers.`);
    } else {
      add('low', `Worker node: its pods move to the other ${Math.max(nodes.length - 1, 0)} node(s) while it is drained.`);
    }
    // Kubernetes allows kubelets at most a few minor versions behind the API server, never ahead of it.
    const target = parseVersion(toVersion);
    const cpVersion = controlPlanes.map((n) => parseVersion(n.version)).find(Boolean);
    if (target && cpVersion && !isControlPlane && (target[0] > cpVersion[0] || target[1] > cpVersion[1])) {
      add('high', `Version skew: the worker would run a newer version (${toVersion}) than the control plane (${controlPlanes[0].version}), which Kubernetes does not support. Upgrade the control plane first.`);
    }
    const versions = new Set(nodes.map((n) => n.version));
    if (versions.size > 1) add('low', `The cluster already runs mixed k3s versions (${[...versions].join(', ')}).`);
  }

  if (asset.kind === 'proxmox-vm') {
    add('low', `${asset.updateSummary ?? 'Pending OS package updates'}. A VM snapshot is taken first, so the rollback is complete.`);
    const k3sNode = fleet.find((a) => a.kind === 'k3s-node' && a.name === asset.name);
    if (k3sNode) {
      add('medium', `This VM is k3s node ${k3sNode.name}: drain it first so its pods move elsewhere before a reboot.`);
      if (/control-plane|master/.test(k3sNode.details?.roles ?? '')) {
        add('high', 'It hosts the k3s control plane: the Kubernetes API is down while it reboots.');
      }
    }
  }

  if (asset.kind === 'proxmox-node') {
    const vms = fleet.filter((a) => a.kind === 'proxmox-vm' && (a.deploy?.ref ?? '').startsWith(`${asset.name}/`));
    add('high', `Hypervisor: the ${vms.length || 'all'} VM(s) on ${asset.name} go down while it reboots${vms.length ? ` (${vms.map((v) => v.name).join(', ')})` : ''}.`);
  }

  const level = notes.reduce((acc, n) => worst(acc, n.level), 'low');
  return { level, notes, method, plan: planFor(method, asset, toVersion) };
}
