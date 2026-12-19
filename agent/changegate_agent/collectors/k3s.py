"""Read-only k3s / Kubernetes inventory collector.

Reports every container of every Deployment, StatefulSet and DaemonSet, plus
each node's k3s version. Needs only `get`/`list` on those resources (see
deploy/rbac.yaml for a minimal ClusterRole).

It also works out how each workload is managed, because that decides how an
approved update may be applied later:
    argocd  - the agent must change git, never the live object (ArgoCD would
              revert it)
    helm    - `helm upgrade` the release
    kubectl - patch the image directly
"""

from __future__ import annotations

from kubernetes import client, config

from ..models import Asset, Deploy, safe_id

SKIP_NAMESPACES_DEFAULT = {"kube-node-lease", "kube-public"}
KIND_SHORT = {"Deployment": "deploy", "StatefulSet": "sts", "DaemonSet": "ds"}


def load_kube_config(in_cluster: bool | None = None) -> None:
    """Use the in-cluster service account when running as a pod, else ~/.kube/config."""
    if in_cluster is None:
        try:
            config.load_incluster_config()
            return
        except config.ConfigException:
            pass
    if in_cluster:
        config.load_incluster_config()
    else:
        config.load_kube_config()


def split_image(image: str) -> tuple[str, str]:
    """'ghcr.io/org/app:1.2.3' -> ('ghcr.io/org/app', '1.2.3'). Digests are kept as the version."""
    if "@" in image:
        repo, digest = image.split("@", 1)
        return repo, digest
    last = image.rsplit("/", 1)[-1]
    if ":" in last:
        repo, tag = image.rsplit(":", 1)
        return repo, tag
    return image, "latest"


def detect_deploy(metadata) -> Deploy:
    annotations = metadata.annotations or {}
    # ArgoCD 3.x default tracking: "<app>:<group>/<kind>:<ns>/<name>".
    tracking = annotations.get("argocd.argoproj.io/tracking-id")
    if tracking:
        return Deploy("argocd", tracking.split(":", 1)[0])
    release = annotations.get("meta.helm.sh/release-name")
    if release:
        return Deploy("helm", release)
    return Deploy("kubectl")


def collect(cluster: str, skip_namespaces: set[str] | None = None) -> list[Asset]:
    skip = SKIP_NAMESPACES_DEFAULT if skip_namespaces is None else skip_namespaces
    apps = client.AppsV1Api()
    core = client.CoreV1Api()
    assets: list[Asset] = []

    workloads = [
        ("Deployment", apps.list_deployment_for_all_namespaces().items),
        ("StatefulSet", apps.list_stateful_set_for_all_namespaces().items),
        ("DaemonSet", apps.list_daemon_set_for_all_namespaces().items),
    ]
    for kind, items in workloads:
        for obj in items:
            ns, name = obj.metadata.namespace, obj.metadata.name
            if ns in skip:
                continue
            deploy = detect_deploy(obj.metadata)
            for c in obj.spec.template.spec.containers or []:
                repo, version = split_image(c.image)
                assets.append(
                    Asset(
                        id=safe_id("k3s", cluster, ns, KIND_SHORT[kind], name, c.name),
                        kind="k3s-workload",
                        name=name,
                        namespace=ns,
                        cluster=cluster,
                        container=c.name,
                        image=repo,
                        version=version,
                        deploy=deploy,
                        details={"workloadKind": kind},
                    )
                )

    for node in core.list_node().items:
        info = node.status.node_info
        labels = node.metadata.labels or {}
        roles = sorted(k.split("/", 1)[1] for k in labels if k.startswith("node-role.kubernetes.io/"))
        assets.append(
            Asset(
                id=safe_id("k3s", cluster, "node", node.metadata.name),
                kind="k3s-node",
                name=node.metadata.name,
                cluster=cluster,
                version=info.kubelet_version,
                deploy=Deploy("unknown"),
                details={
                    "osImage": info.os_image,
                    "kernel": info.kernel_version,
                    "containerRuntime": info.container_runtime_version,
                    "roles": ",".join(roles) or "worker",
                },
            )
        )
    return assets
