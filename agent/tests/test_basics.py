from types import SimpleNamespace

from changegate_agent.client import sign
from changegate_agent.collectors.k3s import detect_deploy, split_image
from changegate_agent.models import safe_id
from changegate_agent.simulate import fleet


def test_sign_matches_forge_side_format():
    # Same inputs as forge-app/test/auth.test.mjs; both sides must agree.
    import hashlib, hmac

    expected = hmac.new(b"s", b"1.body", hashlib.sha256).hexdigest()
    assert sign("s", "1", "body") == expected


def test_split_image():
    assert split_image("ghcr.io/org/app:1.2.3") == ("ghcr.io/org/app", "1.2.3")
    assert split_image("nginx") == ("nginx", "latest")
    assert split_image("localhost:5000/app") == ("localhost:5000/app", "latest")
    assert split_image("app@sha256:abc") == ("app", "sha256:abc")


def test_detect_deploy():
    meta = lambda ann: SimpleNamespace(annotations=ann)  # noqa: E731
    assert detect_deploy(meta({"argocd.argoproj.io/tracking-id": "nexus:apps/Deployment:nexus/nexus"})).__dict__ == {"type": "argocd", "ref": "nexus"}
    assert detect_deploy(meta({"meta.helm.sh/release-name": "traefik"})).__dict__ == {"type": "helm", "ref": "traefik"}
    assert detect_deploy(meta(None)).type == "kubectl"


def test_safe_id_and_simulated_ids_are_unique():
    assert safe_id("k3s", "home", "ns/x", "a b") == "k3s:home:ns-x:a-b"
    ids = [a.id for a in fleet()]
    assert len(ids) == len(set(ids))
