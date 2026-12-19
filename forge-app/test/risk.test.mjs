// Unit tests for the context-based risk assessment (node --test).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assessChange, changeMethod, parseVersion, versionJump } from '../src/backend/risk.js';

const workload = (over = {}) => ({
  id: 'w',
  kind: 'k3s-workload',
  name: 'grafana',
  namespace: 'monitoring',
  cluster: 'demo',
  container: 'grafana',
  image: 'grafana/grafana',
  version: '10.2.3',
  deploy: { type: 'kubectl' },
  details: { workloadKind: 'Deployment' },
  ...over,
});
const node = (name, version, roles) => ({ id: `n-${name}`, kind: 'k3s-node', name, cluster: 'demo', version, details: { roles } });
const texts = (r) => r.notes.map((n) => n.text).join('\n');

test('parses and compares versions', () => {
  assert.deepEqual(parseVersion('v1.33.6+k3s1'), [1, 33, 6]);
  assert.deepEqual(parseVersion('29.0.4-apache'), [29, 0, 4]);
  assert.equal(parseVersion('latest'), null);
  assert.equal(versionJump('10.2.3', '10.2.4'), 'patch');
  assert.equal(versionJump('10.2.3', '10.4.0'), 'minor');
  assert.equal(versionJump('10.2.3', '11.0.0'), 'major');
  assert.equal(versionJump('v2', 'v1.9'), 'downgrade');
  assert.equal(versionJump('latest', '1.0'), 'unknown');
});

test('a patch of a stateless kubectl workload is low risk', () => {
  const r = assessChange(workload(), '10.2.4');
  assert.equal(r.level, 'low');
  assert.equal(r.method, 'image-patch');
  assert.match(r.plan.at(-1), /restore the previous image/);
});

test('a database major upgrade is high risk and plans a volume snapshot', () => {
  const pg = workload({ name: 'postgres', image: 'postgres', version: '16.3', deploy: { type: 'helm', ref: 'postgres' }, details: { workloadKind: 'StatefulSet' } });
  const r = assessChange(pg, '17.2', []);
  assert.equal(r.level, 'high');
  assert.match(texts(r), /dump\/restore/);
  assert.equal(r.method, 'helm');
  assert.match(r.plan[0], /Snapshot the persistent volumes/);
});

test('ArgoCD workloads are changed through git, never patched', () => {
  const r = assessChange(workload({ name: 'nextcloud', deploy: { type: 'argocd', ref: 'nextcloud' } }), '10.2.4');
  assert.equal(r.method, 'gitops');
  assert.match(r.plan[0], /Commit version 10.2.4/);
  assert.ok(!r.plan.some((s) => /image to/.test(s)));
});

test('critical infrastructure and DaemonSets get context notes', () => {
  const fleet = [node('a', 'v1.33.6+k3s1', 'control-plane'), node('b', 'v1.33.6+k3s1', 'worker')];
  const traefik = assessChange(workload({ name: 'traefik', image: 'docker.io/traefik', version: 'v3.1.5' }), 'v3.1.6', fleet);
  assert.equal(traefik.level, 'medium');
  assert.match(texts(traefik), /Ingress controller/);
  const ds = assessChange(workload({ name: 'speaker', details: { workloadKind: 'DaemonSet' } }), '10.2.4', fleet);
  assert.match(texts(ds), /2 in cluster demo/);
});

test('the latest tag is flagged as not reproducible', () => {
  const r = assessChange(workload({ version: 'latest' }), '1.36.1');
  assert.match(texts(r), /unpinned "latest"/);
});

test('k3s nodes: single control plane and version skew are high risk', () => {
  const cp = node('cp', 'v1.33.6+k3s1', 'control-plane,master');
  const w = node('w', 'v1.33.6+k3s1', 'worker');
  const fleet = [cp, w];
  assert.equal(assessChange(cp, 'v1.33.7+k3s1', fleet).level, 'high');
  const skew = assessChange(w, 'v1.34.3+k3s1', fleet);
  assert.equal(skew.level, 'high');
  assert.match(texts(skew), /Version skew/);
  assert.equal(assessChange(w, 'v1.33.7+k3s1', fleet).level, 'low');
});

test('a VM that is a k3s node is linked to it', () => {
  const vm = { id: 'vm', kind: 'proxmox-vm', name: 'cp', version: 'Ubuntu 24.04.1 LTS', deploy: { type: 'proxmox', ref: 'pve01/101' }, updateSummary: '14 packages' };
  const r = assessChange(vm, '14 updates', [node('cp', 'v1.33.6+k3s1', 'control-plane'), vm]);
  assert.equal(r.method, 'vm-packages');
  assert.equal(r.level, 'high');
  assert.match(texts(r), /This VM is k3s node cp/);
});

test('unknown deployment falls back to manual', () => {
  assert.equal(changeMethod(workload({ deploy: { type: 'unknown' } })), 'manual');
});
