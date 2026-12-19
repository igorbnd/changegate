"""Carry out approved changes and record every step.

The Forge app hands the agent a "work item" per approved change (see
forge-app/src/backend/changes.js, claimChanges):

    {"changeId", "issueKey", "method", "fromVersion", "toVersion",
     "asset": {"id", "kind", "name", "namespace", "container", "image", "details", ...}}

The agent answers with a result:

    {"status": "succeeded" | "failed" | "rolled_back", "message", "steps": [...]}

Safety rules, in order of importance:
  * Preflight first: if the asset no longer runs `fromVersion`, someone changed
    it after approval. Stop, because the approval was for a different change.
  * ArgoCD-managed workloads are never patched directly: ArgoCD would revert
    it, and git must stay the source of truth.
  * Anything this agent cannot roll back (stateful volumes, nodes, VMs in live
    mode) is refused rather than half-done.

Live mode currently applies only the `image-patch` method (kubectl-managed
Deployments and DaemonSets). The simulator covers every method so the full
flow can be demonstrated without infrastructure.
"""

from __future__ import annotations

import logging
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone

from . import simulate

log = logging.getLogger("changegate")


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


class StepFailed(Exception):
    """A step failed: stop and (if possible) roll back."""


@dataclass
class Run:
    """Collects the steps of one change for the result report."""

    steps: list[dict] = field(default_factory=list)

    def step(self, name: str, status: str = "ok", detail: str | None = None) -> None:
        log.info("  %s %s%s", {"ok": "✔", "failed": "✘", "skipped": "-"}[status], name, f": {detail}" if detail else "")
        self.steps.append({"name": name, "status": status, "detail": detail, "at": _now()})

    def result(self, status: str, message: str) -> dict:
        return {"status": status, "message": message, "steps": [{k: v for k, v in s.items() if v is not None} for s in self.steps]}


# --------------------------------------------------------------------------
# Simulated execution
# --------------------------------------------------------------------------

SNAPSHOT_STEP = {
    "vm-packages": "Take a Proxmox snapshot of the VM",
    "k3s-node": "Cordon and drain the node",
    "hypervisor": "Shut down the VMs on the host",
    "gitops": "Record the current git commit as the rollback point",
    "helm": "Record the current Helm release revision",
    "image-patch": "Record the current image as the rollback point",
}
APPLY_STEP = {
    "vm-packages": "Install the pending package updates and reboot",
    "k3s-node": "Upgrade k3s to {to}",
    "hypervisor": "Install the Proxmox updates and reboot",
    "gitops": "Commit version {to} to git and wait for ArgoCD to sync",
    "helm": "helm upgrade --reuse-values to {to}",
    "image-patch": "Set the image to {image}:{to}",
}


def execute_simulated(work: dict, pause: float = 0.6) -> dict:
    """Walk through the plan against the demo fleet, including one scripted failure."""
    asset, to = work["asset"], work["toVersion"]
    method = work["method"]
    run = Run()

    current = next((a for a in simulate.fleet() if a.id == asset["id"]), None)
    if current is None:
        run.step("Preflight", "failed", "asset not found in the simulated fleet")
        return run.result("failed", "The asset no longer exists.")
    if current.kind != "proxmox-vm" and current.version != work["fromVersion"]:
        run.step("Preflight", "failed", f"runs {current.version}, approval was for {work['fromVersion']}")
        return run.result("failed", "The asset changed after approval; propose the change again.")
    run.step("Preflight", detail=f"{asset['name']} runs {current.version}, as approved")

    if method == "manual":
        run.step("Apply", "skipped", "the deployment method is unknown")
        return run.result("failed", "ChangeGate cannot apply changes to this asset automatically.")

    time.sleep(pause)
    if asset.get("details", {}).get("workloadKind") == "StatefulSet":
        run.step("Snapshot the persistent volumes", detail=f"snapshot cg-{work['issueKey'].lower()}")
    run.step(SNAPSHOT_STEP[method])
    time.sleep(pause)
    run.step(APPLY_STEP[method].format(to=to, image=asset.get("image") or asset["name"]))
    time.sleep(pause)

    failure = simulate.FAILS.get(asset["name"])
    if failure:
        run.step("Health check", "failed", failure)
        time.sleep(pause)
        run.step("Roll back", detail=f"restored {work['fromVersion']}; the service is healthy again")
        return run.result("rolled_back", f"The health check failed, so {asset['name']} was rolled back to {work['fromVersion']}.")

    run.step("Health check", detail="all replicas ready" if asset["kind"] == "k3s-workload" else "healthy")
    simulate.record_applied(asset["id"], to)
    return run.result("succeeded", f"{asset['name']} now runs {to}.")


# --------------------------------------------------------------------------
# Live execution (kubectl-managed workloads)
# --------------------------------------------------------------------------

ROLLOUT_TIMEOUT = 300


def _apps_api():
    from kubernetes import client  # lazily: the simulator needs no kubernetes config

    return client.AppsV1Api()


# AppsV1Api method suffix per workload kind (read_namespaced_<x>, patch_namespaced_<x>).
API_SUFFIX = {"Deployment": "deployment", "DaemonSet": "daemon_set", "StatefulSet": "stateful_set"}


def _read(apps, kind: str, ns: str, name: str):
    return getattr(apps, f"read_namespaced_{API_SUFFIX[kind]}")(name, ns)


def _patch_image(apps, kind: str, ns: str, name: str, container: str, image: str) -> None:
    # Strategic merge patch: containers are matched by name, so only this one changes.
    body = {"spec": {"template": {"spec": {"containers": [{"name": container, "image": image}]}}}}
    getattr(apps, f"patch_namespaced_{API_SUFFIX[kind]}")(name, ns, body)


def rollout_done(kind: str, obj) -> bool:
    """True when the controller has rolled out the current spec to every replica."""
    st, gen = obj.status, obj.metadata.generation
    if (st.observed_generation or 0) < (gen or 0):
        return False
    if kind == "Deployment":
        want = obj.spec.replicas if obj.spec.replicas is not None else 1
        return (st.updated_replicas or 0) >= want and (st.available_replicas or 0) >= want and (st.replicas or 0) == want
    if kind == "DaemonSet":
        want = st.desired_number_scheduled or 0
        return (st.updated_number_scheduled or 0) >= want and (st.number_available or 0) >= want
    return False


def _wait(apps, kind: str, ns: str, name: str, timeout: float = ROLLOUT_TIMEOUT, poll: float = 5.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if rollout_done(kind, _read(apps, kind, ns, name)):
            return
        time.sleep(poll)
    raise StepFailed(f"rollout not finished after {int(timeout)}s")


def _container_image(obj, container: str) -> str | None:
    for c in obj.spec.template.spec.containers or []:
        if c.name == container:
            return c.image
    return None


def execute_live(work: dict, apps=None, timeout: float = ROLLOUT_TIMEOUT) -> dict:
    from .collectors.k3s import split_image

    asset, to, method = work["asset"], work["toVersion"], work["method"]
    run = Run()
    kind = asset.get("details", {}).get("workloadKind")

    # Refuse what this agent cannot do safely, before touching anything.
    if method == "gitops":
        run.step("Apply", "skipped", f"ArgoCD application {asset.get('deploy', {}).get('ref')} must be changed in git")
        return run.result("failed", "ArgoCD-managed: ChangeGate does not patch it directly. Update the version in git; the git integration is not available in this agent yet.")
    if method != "image-patch":
        run.step("Apply", "skipped", f"method {method} is not supported in live mode yet")
        return run.result("failed", f"This agent cannot apply '{method}' changes yet: apply it manually.")
    if kind not in ("Deployment", "DaemonSet"):
        run.step("Apply", "skipped", f"{kind}: persistent volume snapshots are not supported yet")
        return run.result("failed", "Stateful workloads need a volume snapshot first, which this agent cannot take yet: apply it manually after a backup.")

    apps = apps or _apps_api()
    ns, name, container = asset["namespace"], asset["name"], asset.get("container") or asset["name"]

    try:
        previous = _container_image(_read(apps, kind, ns, name), container)
    except Exception as e:  # noqa: BLE001 - report any API error as a failed preflight
        run.step("Preflight", "failed", f"cannot read {kind} {ns}/{name}: {e}")
        return run.result("failed", "Could not read the workload.")
    if previous is None:
        run.step("Preflight", "failed", f"container {container} not found")
        return run.result("failed", "The workload changed after approval.")
    repo, running = split_image(previous)
    if running != work["fromVersion"]:
        run.step("Preflight", "failed", f"runs {running}, approval was for {work['fromVersion']}")
        return run.result("failed", "The workload changed after approval; propose the change again.")
    run.step("Preflight", detail=f"{ns}/{name} runs {previous}")
    run.step("Record the current image as the rollback point", detail=previous)

    target = f"{repo}:{to}"
    try:
        _patch_image(apps, kind, ns, name, container, target)
        run.step(f"Set the image to {target}")
        _wait(apps, kind, ns, name, timeout=timeout)
        run.step("Health check", detail="all replicas updated and available")
        return run.result("succeeded", f"{ns}/{name} now runs {target}.")
    except Exception as e:  # noqa: BLE001 - any failure here triggers the rollback
        run.step("Health check", "failed", str(e)[:300])

    try:
        _patch_image(apps, kind, ns, name, container, previous)
        _wait(apps, kind, ns, name, timeout=timeout)
        run.step("Roll back", detail=f"restored {previous}")
        return run.result("rolled_back", f"The update did not become healthy, so {ns}/{name} was rolled back to {previous}.")
    except Exception as e:  # noqa: BLE001
        run.step("Roll back", "failed", str(e)[:300])
        return run.result("failed", f"The update failed AND the rollback did not finish: check {ns}/{name} by hand.")


def execute(work: dict, simulated: bool) -> dict:
    log.info("executing %s: %s %s -> %s", work.get("issueKey"), work["asset"]["name"], work["fromVersion"], work["toVersion"])
    try:
        return execute_simulated(work) if simulated else execute_live(work)
    except Exception as e:  # noqa: BLE001 - always report something back to Jira
        log.exception("change %s crashed", work.get("issueKey"))
        run = Run()
        run.step("Agent error", "failed", str(e)[:300])
        return run.result("failed", "The agent hit an unexpected error.")
