#!/usr/bin/env python3
"""Print the model watchdog.sh launches a sub-agent with (BELA 6891).

Usage: agent-launch-model.py <agent_dir>

An agent may follow another agent's configuration
(agent-config.json {"followConfigOf": "<leader>"}, see src/web/agent-config.ts).
The model then comes from agents/<leader>/agent-config.json, the same rule the
dashboard's launcher applies. This script mirrors that rule for the watchdog's
fallback respawn, which reads agent-config.json directly.

Exit codes:
  0  the model is on stdout ('' when the config names none: the caller keeps
     its own default, as before this script existed)
  3  the agent follows another agent but the link is broken (leader missing,
     unreadable, invalid name, itself a follower, or self-follow); the reason
     is on stderr and the caller must NOT launch -- the dashboard refuses the
     same agent, and launching it on a default model nobody chose is the very
     failure the follow link exists to prevent.
  other  unexpected failure; the caller falls back to its old behaviour.

Exit code 2 is deliberately unused: python3 itself exits 2 when the script
file is missing, and that must read as "fall back", not as "broken link".
"""
import json
import os
import re
import sys

# Mirrors FOLLOW_LEADER_NAME_RE in src/web/agent-config.ts. The TS resolver
# also refuses the main agent by id and a leader under an install marker; this
# reader has neither check. The main agent has no agents/<id>/agent-config.json,
# so it lands on rc 3 here too; a half-installed package leader would be
# followed here but refused there (the dashboard start then still refuses the
# agent, only this fallback respawn would not). Not reachable in practice.
LEADER_NAME_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$')
BROKEN = 3


def read_config(path):
    with open(path, encoding='utf-8') as f:
        return json.load(f)


def follow_target(cfg):
    if not isinstance(cfg, dict):
        return None
    raw = cfg.get('followConfigOf')
    if isinstance(raw, str) and raw.strip():
        return raw.strip()
    return None


def model_of(cfg):
    if isinstance(cfg, dict):
        m = cfg.get('model')
        if isinstance(m, str):
            return m
    return ''


def main(argv):
    if len(argv) != 2:
        print('usage: agent-launch-model.py <agent_dir>', file=sys.stderr)
        return 1
    agent_dir = os.path.abspath(argv[1])
    name = os.path.basename(agent_dir)
    try:
        own = read_config(os.path.join(agent_dir, 'agent-config.json'))
    except Exception:
        # Unreadable own config: the caller's historical fallback applies.
        return 1
    leader = follow_target(own)
    if leader is None:
        print(model_of(own))
        return 0

    def broken(reason):
        print(f'{name} follows {leader}: {reason}', file=sys.stderr)
        return BROKEN

    if leader == name:
        return broken('an agent cannot follow itself')
    if not LEADER_NAME_RE.match(leader):
        return broken('not a valid agent name')
    leader_cfg_path = os.path.join(os.path.dirname(agent_dir), leader, 'agent-config.json')
    if not os.path.isfile(leader_cfg_path):
        return broken('the leader has no agent-config.json')
    try:
        leader_cfg = read_config(leader_cfg_path)
    except Exception:
        return broken("the leader's agent-config.json is not readable JSON")
    if not isinstance(leader_cfg, dict):
        return broken("the leader's agent-config.json is not a JSON object")
    if follow_target(leader_cfg) is not None:
        return broken('the leader follows another agent itself (only one level is allowed)')
    print(model_of(leader_cfg))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
