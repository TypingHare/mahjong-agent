"""Trusted seat projection and independent gate shared by both transports."""

import json
import math
import re

from mahjong_harness.actions import legal_actions
from mahjong_harness.agents import fixed_action
from mahjong_harness.analysis import rank_actions
from mahjong_harness.state import ACCEPTED_RULES_VERSIONS, SeatState, SnapshotError


def canonical(obj):
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), allow_nan=False)


def _fields(obj, keys):
    return {k: obj[k] for k in keys.split() if k in obj}


def _numbers_only(obj):
    if isinstance(obj, list):
        return all(_numbers_only(v) for v in obj)
    return obj is None or isinstance(obj, (int, bool))


def _checked_numbers(obj, keys):
    result = _fields(obj, keys)
    if not all(_numbers_only(v) for v in result.values()):
        raise SnapshotError("Invalid numeric seat data")
    return result


def _enum(value, allowed):
    if value is not None and value not in allowed.split():
        raise SnapshotError("Unrecognized game field")
    return value


def public_view(seat, view):
    """Construct a worker input from the wire allowlist. Never forward raw frames."""
    players = view["players"]
    if not 0 <= seat < len(players) or len(players) > 4:
        raise SnapshotError("Invalid seat")
    if view.get("version") not in ACCEPTED_RULES_VERSIONS or "wall" in view:
        raise SnapshotError("Unrecognized or private game data")
    if not re.fullmatch(r"[a-zA-Z0-9_-]{1,96}/\d{1,10}", view["key"]):
        raise SnapshotError("Invalid decision key")
    clean = _checked_numbers(
        view,
        "turn remaining deadline drawn claim dealer redeals sent received "
        "legalDiscards",
    )
    clean.update(
        key=view["key"],
        version=view["version"],
        phase=_enum(view["phase"], "exchange missing discard claim finished"),
        claimKind=_enum(view.get("claimKind"), "discard addedKong"),
        options=[
            _enum(o, "exchange missing discard kong pung win pass")
            for o in view["options"]
        ],
    )
    clean["players"] = []
    names = [p["name"] for p in players]
    if len(set(names)) != len(names):
        raise SnapshotError("Ambiguous seats")
    for i, p in enumerate(players):
        if i != seat and (
            p.get("hand") is not None or (p.get("win") or {}).get("hand") is not None
        ):
            raise SnapshotError("Concealed opponent hand")
        out = _checked_numbers(p, "score wins river missing count hand")
        out.update(name=f"seat{i}", win=None, melds=[])
        for meld in p["melds"]:
            if i != seat and meld.get("concealed") and meld.get("tile") is not None:
                raise SnapshotError("Concealed opponent kong")
            out["melds"].append(_checked_numbers(meld, "size tile from concealed"))
        if p.get("win"):
            out["win"] = _checked_numbers(p["win"], "tile source eventId amount")
            out["win"]["event"] = _enum(
                p["win"].get("event"),
                "self discard afterKong rob replacement heaven earth",
            )
        clean["players"].append(out)
    clean["ledger"] = []
    for line in view.get("ledger", []):
        item = _checked_numbers(line, "id event amount refundOf debit credit")
        item["type"] = _enum(line["type"], "kong win refund pig ready")
        item["reason"] = _enum(
            line.get("reason"),
            "added concealed exposed missingSuit bestWait "
            "self discard afterKong rob replacement heaven earth",
        )
        for k in ("from", "to"):
            item[k] = f"seat{names.index(line[k])}"
        clean["ledger"].append(item)
    return clean


def public_events(history):
    """Keep evidence IDs in the same order as eval/archive.mjs publicEvents."""
    events = []
    # Joining late or missing a snapshot makes absolute replay event IDs unknowable.
    # Keep the visible history for play, but offer no citations on that stream.
    if history and (
        history[0]["phase"] != "exchange"
        or any(p["river"] or p["melds"] for p in history[0]["players"])
    ):
        return []
    for before, after in zip(history, history[1:], strict=False):
        if (
            int(after["key"].rsplit("/", 1)[1]) - int(before["key"].rsplit("/", 1)[1])
            > 1
        ):
            return []
        if before["redeals"] != after["redeals"]:
            events.append(dict(type="redeal", number=after["redeals"]))
            continue
        if (
            after.get("claimKind") == "addedKong"
            and before.get("claimKind") != "addedKong"
        ):
            events.append(
                dict(type="offeredKong", seat=after["turn"], tile=after["claim"])
            )
        for seat, (old, new) in enumerate(
            zip(before["players"], after["players"], strict=True)
        ):
            for tile in new["river"][len(old["river"]) :]:
                events.append(dict(type="discard", seat=seat, tile=tile))
            if new.get("missing") is not None and new["missing"] != old.get("missing"):
                events.append(dict(type="missing", seat=seat, suit=new["missing"]))
            for i, meld in enumerate(new["melds"]):
                if i >= len(old["melds"]) or old["melds"][i]["size"] != meld["size"]:
                    events.append(
                        dict(
                            type="pung" if meld["size"] == 3 else "kong",
                            seat=seat,
                            **meld,
                        )
                    )
            if new.get("win") and not old.get("win"):
                events.append(
                    dict(type="win", seat=seat, **_fields(new["win"], "event tile"))
                )
    return [dict(id=f"e{i}", **event) for i, event in enumerate(events, 1)]


def decision_options(seat, view, *, team_rules=False, ranked=True):
    """Return the legal menu and any team rule that settles this decision."""
    state = SeatState()
    state.update({"name": f"seat{seat}", "room": {"game": view}})
    legal = legal_actions(state)
    moves = [action.message for action in legal.actions]
    if team_rules and len(moves) > 1:
        rule = fixed_action(state, legal)
        if rule is not None:
            action_id, reason = rule
            move = next(a.message for a in legal.actions if a.id == action_id)
            return moves, (move, reason)
    if ranked and len(moves) > 1:
        moves = [c.action.message for c in rank_actions(state, legal)]
    return moves, None


def choices(seat, view, *, ranked=True):
    moves, _ = decision_options(seat, view, ranked=ranked)
    return moves


def valid_usage(usage):
    if not isinstance(usage, dict):
        return False
    usd = usage.get("costUsd")
    return (
        type(usd) in (int, float)
        and math.isfinite(usd)
        and usd >= 0
        and all(
            type(usage.get(k)) is int and usage[k] >= 0
            for k in ("inputTokens", "outputTokens")
        )
    )


def verify(reply, request):
    """Validate a complete permutation and references before accepting a proposal."""
    if reply.get("attemptId") != request["attemptId"]:
        raise ValueError("Mismatched attempt")
    ranking, refs = reply.get("ranking"), reply.get("evidence")
    if not isinstance(ranking, list) or sorted(map(canonical, ranking)) != sorted(
        map(canonical, request["legalMoves"])
    ):
        raise ValueError("Invalid legal action ranking")
    ids = {e["id"] for e in request["evidence"]}
    if not isinstance(refs, list) or any(
        not isinstance(r, str) or r not in ids for r in refs
    ):
        raise ValueError("Invalid public evidence reference")
    if not valid_usage(reply.get("usage")):
        raise ValueError("Unavailable usage")
    rationale = reply.get("reason")
    if not isinstance(rationale, str) or not rationale.strip() or len(rationale) > 500:
        raise ValueError("Missing or oversized rationale")
    return {
        "move": ranking[0],
        "ranking": ranking,
        "evidence": refs,
        "justification": rationale,
        "usage": _fields(reply["usage"], "inputTokens outputTokens costUsd"),
    }


def arbitrate(moves, workers):
    """Lowest total rank wins. The team's public-state heuristic breaks ties."""
    positions = [{canonical(m): n for n, m in enumerate(w["ranking"])} for w in workers]
    return min(moves, key=lambda m: sum(p[canonical(m)] for p in positions))
