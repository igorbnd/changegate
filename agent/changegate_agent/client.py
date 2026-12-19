"""Signed HTTP client for the ChangeGate Forge web trigger.

Every request carries:
    X-ChangeGate-Timestamp: unix seconds
    X-ChangeGate-Signature: v1=<hex HMAC-SHA256(secret, "<timestamp>.<body>")>

The Forge side (forge-app/src/backend/auth.js) recomputes the signature and
rejects requests older than 5 minutes, so keep the host clock in sync (NTP).
"""

from __future__ import annotations

import hashlib
import hmac
import json
import time

import requests


class ChangeGateError(RuntimeError):
    pass


def sign(secret: str, timestamp: str, body: str) -> str:
    return hmac.new(secret.encode(), f"{timestamp}.{body}".encode(), hashlib.sha256).hexdigest()


class ChangeGateClient:
    def __init__(self, url: str, secret: str, timeout: float = 30.0):
        if not url.startswith("https://"):
            raise ChangeGateError("CHANGEGATE_URL must be an https:// web trigger URL")
        self.url = url
        self.secret = secret
        self.timeout = timeout
        self.session = requests.Session()

    def send(self, payload: dict) -> dict:
        # Serialize once: the exact bytes we sign are the bytes we send.
        body = json.dumps(payload, separators=(",", ":"), sort_keys=True)
        timestamp = str(int(time.time()))
        headers = {
            "Content-Type": "application/json",
            "X-ChangeGate-Timestamp": timestamp,
            "X-ChangeGate-Signature": f"v1={sign(self.secret, timestamp, body)}",
        }
        resp = self.session.post(self.url, data=body.encode(), headers=headers, timeout=self.timeout)
        try:
            data = resp.json()
        except ValueError:
            data = {"error": resp.text[:200]}
        if resp.status_code >= 400:
            raise ChangeGateError(f"{payload.get('op')} failed: HTTP {resp.status_code}: {data.get('error', data)}")
        return data
