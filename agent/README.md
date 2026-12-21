# ChangeGate agent

Python agent that runs on your network, reports infrastructure inventory to the
ChangeGate Forge app in Jira, and carries out changes once they are approved in Jira. It only
makes outbound HTTPS requests; nothing needs to be exposed to the internet.

```bash
uv venv && uv pip install -e '.[dev]'
.venv/bin/changegate-agent inventory               # what the agent sees in your k3s cluster
.venv/bin/changegate-agent --simulate inventory    # demo fleet, no infrastructure needed
export CHANGEGATE_URL=... CHANGEGATE_SECRET=...    # from Jira > Apps > ChangeGate > Agent setup
.venv/bin/changegate-agent run --once
.venv/bin/pytest
```

See the [main README](../README.md) for the full walkthrough.
