"""Simulated fleet for demos and judging: no infrastructure required.

Models a small on-prem setup: one Proxmox host with three VMs, a three-node
k3s cluster with mixed k3s versions, and a typical self-hosted app stack with
a mix of ArgoCD-, Helm- and kubectl-managed workloads.

Several assets have updates available, chosen to show the range of risk
levels (a Grafana patch, a Traefik patch on critical ingress, a Postgres major
upgrade, a k3s control-plane upgrade, OS updates on VMs...).

Applied changes are remembered in a small state file, so after the agent runs
an approved change the next inventory report shows the new version. Delete
the state with `changegate-agent --simulate reset`.
"""

from __future__ import annotations

import json
import os
from pathlib import Path

from .models import Asset, Deploy, safe_id

CLUSTER = "demo"

# asset name -> (available version, optional update summary)
AVAILABLE = {
    "grafana": ("10.2.4", "Grafana 10.2.4: security fix for CVE-2024-1313 (dashboard snapshot access)."),
    "prometheus": ("v2.48.1", None),
    "traefik": ("v3.1.6", "Traefik v3.1.6: fixes for HTTP/3 and the Kubernetes Gateway provider."),
    "nextcloud": ("29.0.9-apache", "Nextcloud 29.0.9: maintenance release with security fixes."),
    "postgres": ("17.2", "PostgreSQL 17.2: new major version."),
    "linkding": ("1.36.0", "First pinned release: the workload currently runs the floating latest tag."),
    "k3s-cp-01": ("v1.33.7+k3s1", "k3s v1.33.7+k3s1 patch release."),
    "k3s-worker-01": ("v1.33.7+k3s1", "k3s v1.33.7+k3s1 patch release."),
}
PENDING_PACKAGES = {101: 14, 102: 14, 110: 3}

# The demo's built-in failure: this upgrade "fails" its health check and is
# rolled back, so judges can see the rollback path.
FAILS = {"postgres": "pod postgres-0 is in CrashLoopBackOff: database files are incompatible with server (initialized by 16, this is 17.2)"}


def state_path() -> Path:
    override = os.environ.get("CHANGEGATE_SIM_STATE")
    if override:
        return Path(override)
    base = Path(os.environ.get("XDG_STATE_HOME", Path.home() / ".local" / "state"))
    return base / "changegate" / "simulate.json"


def load_state() -> dict:
    try:
        return json.loads(state_path().read_text())
    except (FileNotFoundError, ValueError):
        return {"versions": {}}


def save_state(state: dict) -> None:
    path = state_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(state, indent=2))


def reset_state() -> None:
    state_path().unlink(missing_ok=True)


def record_applied(asset_id: str, version: str) -> None:
    """Remember that a simulated change moved an asset to `version`."""
    state = load_state()
    state.setdefault("versions", {})[asset_id] = version
    save_state(state)


def _workload(ns: str, name: str, image: str, version: str, deploy: Deploy, kind: str = "Deployment") -> Asset:
    short = {"Deployment": "deploy", "StatefulSet": "sts", "DaemonSet": "ds"}[kind]
    return Asset(
        id=safe_id("k3s", CLUSTER, ns, short, name, name),
        kind="k3s-workload",
        name=name,
        namespace=ns,
        cluster=CLUSTER,
        container=name,
        image=image,
        version=version,
        deploy=deploy,
        details={"workloadKind": kind},
    )


def _base_fleet() -> list[Asset]:
    assets = [
        Asset(
            id=safe_id("pve", "pve01"),
            kind="proxmox-node",
            name="pve01",
            version="8.2.4",
            deploy=Deploy("proxmox"),
            details={"kernel": "6.8.8-2-pve", "cpu": "16 cores", "memory": "64 GiB"},
        ),
    ]
    for vmid, name, os_ in [(101, "k3s-cp-01", "Ubuntu 24.04.1 LTS"), (102, "k3s-worker-01", "Ubuntu 24.04.1 LTS"), (110, "files-nas", "Debian 12.6")]:
        assets.append(
            Asset(
                id=safe_id("pve", "pve01", "vm", str(vmid)),
                kind="proxmox-vm",
                name=name,
                version=os_,
                deploy=Deploy("proxmox", f"pve01/{vmid}"),
                details={"vmid": str(vmid), "pendingPackages": str(PENDING_PACKAGES[vmid])},
            )
        )
    for node, ver in [("k3s-cp-01", "v1.33.6+k3s1"), ("k3s-worker-01", "v1.33.6+k3s1"), ("k3s-worker-02", "v1.34.3+k3s1")]:
        assets.append(
            Asset(
                id=safe_id("k3s", CLUSTER, "node", node),
                kind="k3s-node",
                name=node,
                cluster=CLUSTER,
                version=ver,
                details={"osImage": "Ubuntu 24.04.1 LTS", "roles": "control-plane,master" if "cp" in node else "worker"},
            )
        )
    assets += [
        _workload("monitoring", "grafana", "grafana/grafana", "10.2.3", Deploy("kubectl")),
        _workload("monitoring", "prometheus", "prom/prometheus", "v2.48.0", Deploy("kubectl")),
        _workload("monitoring", "loki", "grafana/loki", "2.9.3", Deploy("kubectl")),
        _workload("traefik", "traefik", "docker.io/traefik", "v3.1.5", Deploy("helm", "traefik")),
        _workload("argocd", "argocd-server", "quay.io/argoproj/argocd", "v3.5.3", Deploy("helm", "argocd")),
        _workload("apps", "nextcloud", "nextcloud", "29.0.4-apache", Deploy("argocd", "nextcloud")),
        _workload("apps", "vaultwarden", "vaultwarden/server", "1.31.0", Deploy("argocd", "vaultwarden")),
        _workload("apps", "linkding", "sissbruecker/linkding", "latest", Deploy("kubectl")),
        _workload("db", "postgres", "postgres", "16.3", Deploy("helm", "postgres"), kind="StatefulSet"),
        _workload("metallb-system", "speaker", "quay.io/metallb/speaker", "v0.13.12", Deploy("kubectl"), kind="DaemonSet"),
    ]
    return assets


def _vm_update_label(os_: str, packages: int) -> str:
    return f"{os_} + {packages} updates"


def fleet() -> list[Asset]:
    """The demo fleet, with applied changes and available updates filled in."""
    applied = load_state().get("versions", {})
    assets = _base_fleet()
    for a in assets:
        if a.kind == "proxmox-vm":
            packages = PENDING_PACKAGES[int(a.details["vmid"])]
            if a.id in applied:  # updates installed: nothing pending any more
                a.details["pendingPackages"] = "0"
                continue
            a.available_version = _vm_update_label(a.version, packages)
            a.update_summary = f"{packages} pending package updates on {a.name}"
            continue
        if a.id in applied:
            a.version = applied[a.id]
        if a.name in AVAILABLE:
            version, summary = AVAILABLE[a.name]
            if a.version != version:
                a.available_version, a.update_summary = version, summary
    return assets
