"""Command-line entry point.

    changegate-agent inventory            print what the agent sees (no network calls to Jira)
    changegate-agent run --once           report, run any approved changes, and exit
    changegate-agent run                  keep running: check for approved changes every --poll
                                          seconds, report inventory every --interval seconds
    changegate-agent --simulate reset     forget changes applied to the demo fleet
    ... --simulate                        use the built-in demo fleet instead of real infrastructure

Configuration comes from the environment so secrets never land in shell
history or process listings:
    CHANGEGATE_URL      web trigger URL (from the ChangeGate admin page)
    CHANGEGATE_SECRET   signing secret (from the ChangeGate admin page)
    CHANGEGATE_AGENT_ID optional, defaults to the hostname
    CHANGEGATE_CLUSTER  optional cluster name, defaults to "home"
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import re
import socket
import sys
import time

from . import __version__, executor, simulate
from .client import ChangeGateClient, ChangeGateError
from .models import Asset

log = logging.getLogger("changegate")


def agent_id(simulated: bool) -> str:
    raw = os.environ.get("CHANGEGATE_AGENT_ID") or socket.gethostname().split(".")[0]
    raw = re.sub(r"[^a-zA-Z0-9._\-]", "-", raw)
    return f"{raw}-sim" if simulated and not raw.endswith("-sim") else raw


def collect(args) -> list[Asset]:
    if args.simulate:
        return simulate.fleet()
    from .collectors import k3s  # imported lazily: the simulator needs no kube config

    k3s.load_kube_config()
    return k3s.collect(cluster=os.environ.get("CHANGEGATE_CLUSTER", "home"))


def inventory_payload(args, assets: list[Asset]) -> dict:
    return {
        "op": "inventory",
        "agentId": agent_id(args.simulate),
        "agentVersion": __version__,
        "mode": "simulated" if args.simulate else "live",
        "assets": [a.to_dict() for a in assets],
    }


def cmd_inventory(args) -> int:
    assets = collect(args)
    if args.json:
        print(json.dumps(inventory_payload(args, assets), indent=2))
        return 0
    for a in assets:
        where = f"{a.namespace}/" if a.namespace else ""
        via = f"{a.deploy.type}" + (f":{a.deploy.ref}" if a.deploy.ref else "")
        update = f"  -> {a.available_version}" if a.available_version else ""
        print(f"{a.kind:13} {where}{a.name:40} {a.version or '?':24} {via}{update}")
    print(f"\n{len(assets)} assets", file=sys.stderr)
    return 0


def report_inventory(client: ChangeGateClient, args) -> None:
    assets = collect(args)
    result = client.send(inventory_payload(args, assets))
    log.info("reported %d assets (upserted=%s removed=%s)", len(assets), result.get("upserted"), result.get("removed"))


def run_approved_changes(client: ChangeGateClient, args) -> int:
    """Claim approved changes, run each one and report its result. Returns how many ran."""
    work = client.send({"op": "claim", "agentId": agent_id(args.simulate)}).get("changes", [])
    for item in work:
        result = executor.execute(item, simulated=args.simulate)
        reply = client.send({"op": "result", "agentId": agent_id(args.simulate), "changeId": item["changeId"], **result})
        log.info("%s: %s", item.get("issueKey"), reply.get("status"))
    return len(work)


def cmd_run(args) -> int:
    url, secret = os.environ.get("CHANGEGATE_URL"), os.environ.get("CHANGEGATE_SECRET")
    if not url or not secret:
        log.error("CHANGEGATE_URL and CHANGEGATE_SECRET must be set (see the ChangeGate admin page in Jira)")
        return 2
    client = ChangeGateClient(url, secret)

    next_inventory = 0.0
    while True:
        try:
            if time.monotonic() >= next_inventory:
                report_inventory(client, args)
                next_inventory = time.monotonic() + args.interval
            if run_approved_changes(client, args):
                # Show the new versions in Jira right away, not at the next interval.
                report_inventory(client, args)
                next_inventory = time.monotonic() + args.interval
        except ChangeGateError as e:
            log.error("%s", e)
            if args.once:
                return 1
        except Exception:  # keep the daemon alive on transient cluster/network errors
            log.exception("cycle failed")
            if args.once:
                return 1
        if args.once:
            return 0
        time.sleep(args.poll)


def cmd_reset(args) -> int:
    if not args.simulate:
        log.error("reset only applies to the simulated fleet: use --simulate reset")
        return 2
    simulate.reset_state()
    log.info("simulated fleet reset (%s)", simulate.state_path())
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="changegate-agent", description="ChangeGate on-prem agent")
    parser.add_argument("--simulate", action="store_true", help="use the built-in demo fleet")
    parser.add_argument("-v", "--verbose", action="store_true")
    sub = parser.add_subparsers(dest="command", required=True)

    p_inv = sub.add_parser("inventory", help="print discovered assets and exit")
    p_inv.add_argument("--json", action="store_true", help="print the exact payload that would be sent")
    p_inv.set_defaults(func=cmd_inventory)

    p_run = sub.add_parser("run", help="report to ChangeGate")
    p_run.add_argument("--once", action="store_true", help="report, run approved changes, and exit")
    p_run.add_argument("--interval", type=int, default=300, help="seconds between inventory reports (default 300)")
    p_run.add_argument("--poll", type=int, default=30, help="seconds between checks for approved changes (default 30)")
    p_run.set_defaults(func=cmd_run)

    p_reset = sub.add_parser("reset", help="with --simulate: forget changes applied to the demo fleet")
    p_reset.set_defaults(func=cmd_reset)

    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.DEBUG if args.verbose else logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
