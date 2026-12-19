"""Data shapes shared by collectors, the simulator and the API client.

These mirror the validation in forge-app/src/backend/validate.js: if you add a
field here, add it there too or the Forge app will drop it.
"""

from __future__ import annotations

import re
from dataclasses import asdict, dataclass, field

# Forge KVS keys allow letters, digits and ":._-#". Anything else becomes "-".
_UNSAFE = re.compile(r"[^a-zA-Z0-9:._\-#]")


def safe_id(*parts: str) -> str:
    """Build a stable asset id such as 'k3s:home:monitoring:deploy:grafana:grafana'."""
    return ":".join(_UNSAFE.sub("-", p) for p in parts if p)


@dataclass
class Deploy:
    """How an asset is managed, which decides how the agent may change it."""

    type: str  # argocd | helm | kubectl | proxmox | unknown
    ref: str | None = None  # Helm release / ArgoCD application name


@dataclass
class Asset:
    id: str
    kind: str  # k3s-workload | k3s-node | proxmox-vm | proxmox-node
    name: str
    version: str | None = None
    namespace: str | None = None
    cluster: str | None = None
    container: str | None = None
    image: str | None = None
    deploy: Deploy = field(default_factory=lambda: Deploy("unknown"))
    details: dict[str, str] = field(default_factory=dict)
    # A newer version found for this asset (image tag, k3s release...), if any.
    available_version: str | None = None
    # Human-readable description of the pending update, e.g. "14 packages".
    update_summary: str | None = None

    def to_dict(self) -> dict:
        # The Forge app uses camelCase; drop empty values to keep payloads small.
        out = {}
        for k, v in asdict(self).items():
            if v in (None, {}, ""):
                continue
            head, *rest = k.split("_")
            out[head + "".join(w.title() for w in rest)] = v
        return out
