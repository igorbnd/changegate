from types import SimpleNamespace

import pytest

from changegate_agent import executor, simulate


@pytest.fixture(autouse=True)
def sim_state(tmp_path, monkeypatch):
    monkeypatch.setenv("CHANGEGATE_SIM_STATE", str(tmp_path / "sim.json"))
    monkeypatch.setattr(executor.time, "sleep", lambda _s: None)


def asset_named(name, kind=None):
    return next(a for a in simulate.fleet() if a.name == name and (kind is None or a.kind == kind))


def work_for(asset, method):
    return {
        "changeId": "10001",
        "issueKey": "CG-1",
        "method": method,
        "fromVersion": asset.version,
        "toVersion": asset.available_version,
        "asset": {**asset.to_dict(), "deploy": asset.deploy.__dict__},
    }


def test_payload_uses_camel_case():
    d = asset_named("grafana").to_dict()
    assert d["availableVersion"] == "10.2.4"
    assert "available_version" not in d and "updateSummary" in d


def test_simulated_success_updates_the_fleet():
    grafana = asset_named("grafana")
    result = executor.execute_simulated(work_for(grafana, "image-patch"), pause=0)
    assert result["status"] == "succeeded"
    assert [s["status"] for s in result["steps"]] == ["ok"] * len(result["steps"])
    after = asset_named("grafana")
    assert after.version == "10.2.4" and after.available_version is None


def test_simulated_postgres_major_is_rolled_back():
    pg = asset_named("postgres")
    result = executor.execute_simulated(work_for(pg, "helm"), pause=0)
    assert result["status"] == "rolled_back"
    names = [s["name"] for s in result["steps"]]
    assert "Snapshot the persistent volumes" in names and names[-1] == "Roll back"
    assert asset_named("postgres").version == "16.3"


def test_simulated_vm_update_clears_pending_packages():
    vm = asset_named("files-nas", "proxmox-vm")
    assert executor.execute_simulated(work_for(vm, "vm-packages"), pause=0)["status"] == "succeeded"
    after = asset_named("files-nas", "proxmox-vm")
    assert after.available_version is None and after.details["pendingPackages"] == "0"


def test_drift_after_approval_stops_the_change():
    work = work_for(asset_named("grafana"), "image-patch")
    work["fromVersion"] = "10.1.0"
    result = executor.execute_simulated(work, pause=0)
    assert result["status"] == "failed"
    assert result["steps"][0]["name"] == "Preflight"


# --- live mode, against a fake Kubernetes API -------------------------------


class FakeApps:
    """Just enough of AppsV1Api for a Deployment rollout."""

    def __init__(self, image, healthy_images):
        self.image = image
        self.healthy = healthy_images
        self.patches = []

    def read_namespaced_deployment(self, name, ns):
        ok = self.image in self.healthy
        container = SimpleNamespace(name="grafana", image=self.image)
        return SimpleNamespace(
            metadata=SimpleNamespace(generation=2),
            spec=SimpleNamespace(replicas=1, template=SimpleNamespace(spec=SimpleNamespace(containers=[container]))),
            status=SimpleNamespace(observed_generation=2, updated_replicas=1, available_replicas=1 if ok else 0, replicas=1),
        )

    def patch_namespaced_deployment(self, name, ns, body):
        self.image = body["spec"]["template"]["spec"]["containers"][0]["image"]
        self.patches.append(self.image)


def live_work(**over):
    asset = asset_named("grafana")
    work = work_for(asset, "image-patch")
    work.update(over)
    return work


def test_live_patch_succeeds():
    apps = FakeApps("grafana/grafana:10.2.3", {"grafana/grafana:10.2.3", "grafana/grafana:10.2.4"})
    result = executor.execute_live(live_work(), apps=apps, timeout=0.01)
    assert result["status"] == "succeeded"
    assert apps.patches == ["grafana/grafana:10.2.4"]


def test_live_unhealthy_update_is_rolled_back():
    apps = FakeApps("grafana/grafana:10.2.3", {"grafana/grafana:10.2.3"})
    result = executor.execute_live(live_work(), apps=apps, timeout=0.01)
    assert result["status"] == "rolled_back"
    assert apps.patches == ["grafana/grafana:10.2.4", "grafana/grafana:10.2.3"]


def test_live_refuses_argocd_and_stateful():
    apps = FakeApps("x", set())
    assert executor.execute_live(live_work(method="gitops"), apps=apps)["status"] == "failed"
    pg = work_for(asset_named("postgres"), "image-patch")
    assert executor.execute_live(pg, apps=apps)["status"] == "failed"
    assert apps.patches == []
