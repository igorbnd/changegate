# ChangeGate

**Approval-gated updates for on-prem infrastructure, managed from Jira.**

▶️ **[Watch the demo video](https://youtu.be/7vyf2UsJN3I)** (3½ minutes)

Homelabs and small on-prem setups (Proxmox, k3s) collect updates faster than anyone applies them: container images, k3s releases and OS packages. Applying them by hand is risky, and nobody remembers who changed what. ChangeGate turns every update into a Jira change request with a risk assessment, waits for a human to approve it, and then has an agent on your network apply it safely and report back:

1. **Discover.** A small agent on your network reports your servers, VMs and Kubernetes workloads, and which of them have updates available. It only makes outbound HTTPS calls, so nothing on your network has to be exposed.
2. **Propose.** One click in Jira creates a change request issue. ChangeGate assesses the risk from context, not just from the version number: Is it a database major upgrade? The only control-plane node? The ingress that all traffic goes through? A workload pinned to `latest`? A VM that is also a k3s node?
3. **Approve.** An admin approves or rejects the change in the ChangeGate panel on the issue. The decision is recorded on the issue as a comment.
4. **Execute.** The agent picks up approved changes. It checks that nothing changed since the approval, records a rollback point, applies the update and runs a health check. If the health check fails, it **rolls back automatically**. Every step is posted to the issue, and successful changes move to Done.

**Status:** the full loop runs today on the agent's built-in simulated fleet (a Proxmox host, VMs and a k3s cluster), which is how you can test it. Against a real Kubernetes cluster, the agent currently reports your nodes and workloads read-only. It doesn't look up new versions yet, so nothing can be proposed for a real cluster until that lands. See [Using it with a real cluster](#using-it-with-a-real-cluster).

Built on [Atlassian Forge](https://developer.atlassian.com/platform/forge/) for Jira Cloud (Codegeist 2026, Apps for Software Teams).

---

## Testing ChangeGate (about 10 minutes)

You don't need any servers: the agent has a **simulated fleet** (a Proxmox host, three VMs, a three-node k3s cluster and ten workloads) that behaves like a real one.

**You need:** a Jira Cloud site where you are a site admin, and Python 3.11 or newer with `git`.

### 1. Install the app

Open the **installation link** from the Codegeist submission, choose your site and approve the requested permissions.

### 2. Open ChangeGate

In Jira, open **ChangeGate** from the **Apps** section of Jira's navigation. It is also in **Settings (⚙️) → Apps → ChangeGate** in the left sidebar. The page opens on the **Agent setup** tab, with a **Getting started** checklist at the top.

### 3. Set it up (Agent setup tab)

1. **Step 2:** click **Generate secret** and copy the secret. It is shown only once; if you lose it, generate a new one.
2. **Step 1:** copy the **agent endpoint URL**.
3. **Step 3:** choose the **Jira project** for change requests and click **Save**. Any project works; ChangeGate uses its "Change" or "Task" issue type.

### 4. Run the agent with the simulated fleet

```bash
git clone https://github.com/igorbnd/changegate.git
cd changegate/agent
python3 -m venv .venv
.venv/bin/pip install -e .

export CHANGEGATE_URL='<agent endpoint URL from step 1>'
export CHANGEGATE_SECRET='<secret from step 2>'
.venv/bin/changegate-agent --simulate run
```

<details><summary>Windows (PowerShell)</summary>

```powershell
git clone https://github.com/igorbnd/changegate.git
cd changegate\agent
python -m venv .venv
.venv\Scripts\pip install -e .
$env:CHANGEGATE_URL = '<agent endpoint URL>'
$env:CHANGEGATE_SECRET = '<secret>'
.venv\Scripts\changegate-agent --simulate run
```
</details>

Leave it running: it reports the inventory and checks for approved changes every 30 seconds. In Jira, click **Check again** in the Getting started box. The box disappears, and the **Fleet** tab lists 17 assets, 11 of which have an update with a **Propose** button.

### 5. A successful change

1. On **Fleet**, click **Propose** next to **grafana** (10.2.3 → 10.2.4). A Jira issue is created; open it with the link in the green message.
2. In the issue, find the **ChangeGate approval** panel. **It is at the bottom of the right-hand column, collapsed, labeled "Awaiting approval".** Jira places app panels there, and the issue description also points to it. Expand it to see the risk notes and the plan, then click **Approve**.
3. Within about 30 seconds, the agent's terminal logs each step. The issue gets a "✅ Change applied" comment listing them and moves to Done, if the project's workflow allows it. **Fleet** shows grafana at 10.2.4.

### 6. A failed change that rolls back

Propose **postgres** (16.3 → 17.2). It is rated **high risk**: a database major upgrade on a StatefulSet, where rolling back the image does not undo on-disk changes. Approve it. The simulated health check fails (`database files are incompatible with server`), and the agent rolls back to 16.3. The issue gets a "↩️ Change rolled back" comment with each step, and Fleet still shows 16.3.

### 7. Look at the other risk assessments

Propose a few more and compare their risk notes:

| Asset | What ChangeGate notices |
|---|---|
| `k3s-cp-01` (k3s node) | the only control-plane node: the Kubernetes API is down during the upgrade (high) |
| `traefik` | ingress controller: all web traffic goes through it (medium); managed by Helm |
| `nextcloud` | managed by ArgoCD: the change goes to git, the live object is never patched |
| `linkding` | runs the unpinned `latest` tag, so a rollback cannot be reproduced exactly |
| `k3s-cp-01` (Proxmox VM) | the VM hosts the k3s control plane, so drain it before rebooting (high) |

The **Changes** tab lists every change request and its status. To start the demo over, stop the agent and run `.venv/bin/changegate-agent --simulate reset`.

---

## Using it with a real cluster

Without `--simulate`, the agent reads your cluster through `~/.kube/config`, or through its service account when it runs as a pod:

```bash
.venv/bin/changegate-agent inventory    # prints what it sees and sends nothing
.venv/bin/changegate-agent run
```

Inventory is read-only (`get`/`list` on Deployments, StatefulSets, DaemonSets and Nodes). It also detects how each workload is managed (ArgoCD, Helm or kubectl), because that decides how an update may be applied.

**What the live executor can apply:** image updates of **kubectl-managed Deployments and DaemonSets**, with a rollout health check and automatic rollback to the previous image. Everything else is refused, and the reason is posted to the issue:

- **ArgoCD-managed workloads** must be changed in git; patching them would be reverted by ArgoCD.
- **Stateful workloads** need a volume snapshot first.
- **Nodes, VMs and hypervisors** are supported in the simulated fleet only.

Live mode does not look for new versions yet, so a real cluster has no updates to propose and the executor can't be triggered from Jira yet. Registry lookups are the next step. In the simulated fleet, the agent reports the available versions itself.

## Security

- **Signed agent requests.** Forge web triggers are public URLs, so every agent request is signed with HMAC-SHA256 over a timestamp and the body (`X-ChangeGate-Signature: v1=…`). Requests older than 5 minutes are rejected to stop replays. The secret is generated in the app and stored in Forge's encrypted secret storage.
- **Untrusted input.** Even signed agent data is validated, length-capped and stripped of unknown fields. Text placed in Jira issues is built as structured document nodes, never parsed as markup.
- **Authorization in the backend, not the UI.** Every resolver re-checks permissions: Jira admin for the fleet and settings, and Jira or project admin to approve. An optional setting stops proposers from approving their own changes.
- **Each change goes to the agent that reported the asset,** and a result is accepted only while that change is running. One secret is shared by all agents on a site; per-agent secrets are on the roadmap.
- **Outbound only.** The agent needs no inbound ports or VPN.

## How it is built

```
forge-app/                  Forge app (Node.js, UI Kit)
  manifest.yml              web trigger, Jira admin page, Apps-menu page, issue panel
  src/backend/agentApi.js   web trigger the agent calls: inventory, claim, result
  src/backend/auth.js       HMAC signature check
  src/backend/risk.js       context-based risk rules and the plan for each method
  src/backend/changes.js    propose -> approve/reject -> claim -> result
  src/backend/jira.js       issue creation, comments, transitions
  src/frontend/admin.jsx    Fleet, Changes and Agent setup tabs
  src/frontend/issue.jsx    ChangeGate approval panel on the issue
agent/                      Python agent
  changegate_agent/collectors/k3s.py   read-only Kubernetes inventory
  changegate_agent/executor.py         runs changes: preflight, apply, health check, rollback
  changegate_agent/simulate.py         simulated fleet for demos
```

Data is stored in Forge storage on your Jira site. ChangeGate has no servers of its own. See [PRIVACY.md](PRIVACY.md).

### Development

```bash
cd forge-app && npm install && npm test     # risk rules and signature checks
cd agent && .venv/bin/pip install -e '.[dev]' && .venv/bin/pytest
```

## License

[MIT](LICENSE)
