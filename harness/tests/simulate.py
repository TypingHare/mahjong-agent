"""Play whole hands against the server's real rules engine, and check the harness.

`EngineBridge` talks to `tools/engine_bridge.mjs`, which runs the engine from
the team repository. `play_hand` drives four seats with a simple policy built
on the harness tools. `check_reply` holds the checks that need only the
snapshots and the hidden truth, so the same checks also run on recorded games.
"""

from __future__ import annotations

import json
import random
from collections import Counter
from typing import Any

from mahjong_harness.actions import Action, LegalActions, act, legal_actions
from mahjong_harness.local_engine import EngineBridge
from mahjong_harness.state import SeatState
from mahjong_harness.tools import current_win, discard_report, nominal_scores
from tests.support import check_scores

# Names that cannot be confused with anything else in a snapshot. The privacy
# check searches the state for them.
NAMES = ["Zed_Alpha", "Zed_Bravo", "Zed_Charlie", "Zed_Delta"]


def check_reply(
    states: list[SeatState], reply: dict[str, Any], stats: Counter
) -> list[LegalActions]:
    """Feed one engine reply to every seat and check the snapshot-only rules.

    Returns each seat's legal actions. Covers T3, T6, T7 and T11.
    """
    truth = reply["truth"]
    legal_lists = []
    for seat, state in enumerate(states):
        message = reply["messages"][seat]
        new_events = state.update(message)
        for event in new_events:
            stats["event." + event["type"]] += 1
        game = message["room"]["game"]
        if game is None:
            assert state.game is None
            legal_lists.append(legal_actions(state))
            continue

        legal = legal_actions(state)  # raises if it disagrees with `options`
        legal_lists.append(legal)
        kinds = {action.message["action"] for action in legal.actions}

        # T3: the action names equal `options`; the discards equal `legalDiscards`.
        assert kinds == set(game["options"])
        discards = {a.tile for a in legal.actions if a.kind == "discard"}
        assert discards == set(game["legalDiscards"])
        # T6: 胡 is in the list only when the server offers it.
        assert ("win" in kinds) == ("win" in game["options"])
        assert legal.key == game["key"]

        # T7: no username and no other seat's hand anywhere in the state.
        dump = json.dumps([state.game, state.events, state.last])
        assert not any(name in dump for name in NAMES)
        assert state.game is not None
        for other, player in enumerate(state.game["players"]):
            assert other == seat or "hand" not in player

        # T11: the unseen count equals what is really hidden from this seat:
        # the wall, the hands of the other players who have not won, and their
        # concealed kongs.
        hidden = Counter(truth["wall"])
        for other in range(len(states)):
            if other == seat or truth["won"][other]:
                continue
            hidden.update(truth["hands"][other])
            for meld in truth["melds"][other]:
                if meld.get("concealed"):
                    hidden.update([meld["tile"]] * 4)
        assert all(0 <= n <= 4 for n in state.seen)
        assert state.unseen == [hidden[tile] for tile in range(27)]

        # T9: nominal points (the ledger's full amounts) always add up to zero.
        assert sum(nominal_scores(state)) == 0
    return legal_lists


def check_win(
    seat: int,
    win: dict[str, Any],
    ledger: list[dict[str, Any]],
    want: dict[str, Any],
    stats: Counter,
) -> None:
    """T4: check a win against what the winner predicted before sending it."""
    assert win["event"] == want["event"], (win, want)
    assert win["pattern"] == want["pattern"]
    assert win["amount"] == want["amount"]
    lines = [line for line in ledger if line["type"] == "win" and line["to"] == seat]
    assert sorted(line["from"] for line in lines) == sorted(want["payers"])
    # The winner is credited the full amount by every payer. Only rules
    # version 2 has a separate `credit` field.
    assert all(line["amount"] == want["amount"] for line in lines)
    assert all(line.get("credit", want["amount"]) == want["amount"] for line in lines)
    stats["win." + win["event"]] += 1
    stats["pattern." + win["pattern"]] += 1


def choose(state: SeatState, legal: LegalActions, rng: random.Random) -> Action:
    """Pick an action: mostly sensible, sometimes random, so hands reach wins."""
    by_kind: dict[str, list[Action]] = {}
    for action in legal.actions:
        by_kind.setdefault(action.kind, []).append(action)

    if "win" in by_kind and rng.random() < 0.9:
        return by_kind["win"][0]
    if "missing" in by_kind:
        assert state.game is not None and state.me is not None
        hand = state.game["players"][state.me]["hand"]
        fewest = min(range(3), key=lambda s: sum(1 for t in hand if t // 9 == s))
        return by_kind["missing"][fewest if rng.random() < 0.8 else rng.randrange(3)]
    for kind in ("kong.concealed", "kong.added", "kong.exposed", "pung"):
        if kind in by_kind and rng.random() < 0.6:
            return rng.choice(by_kind[kind])
    if "pass" in by_kind:
        return by_kind["pass"][0]
    if "discard" in by_kind and rng.random() < 0.85:
        # The discard that leaves the hand closest to winning.
        report = discard_report(state)
        best = min(report, key=lambda r: (r["shanten_after"], -r["needed_total"]))
        return next(a for a in by_kind["discard"] if a.tile == best["tile"])
    return rng.choice(by_kind.get("discard") or legal.actions)


def play_hand(
    bridge: EngineBridge,
    rng: random.Random,
    stats: Counter,
    record: list[dict[str, Any]] | None = None,
    probe: bool = True,
) -> list[SeatState]:
    """Play one hand to the end and check everything on the way.

    Covers T2 (the engine accepts every listed action) and T4 (a predicted win
    payment equals the ledger), on top of the checks in `check_reply`.
    """
    states = [SeatState() for _ in NAMES]
    reply = bridge.send({"cmd": "deal", "names": NAMES, "dealer": rng.randrange(4)})
    discards_made: list[Counter] = [Counter() for _ in NAMES]
    discard_order: list[tuple[int, int]] = []
    predicted: dict[int, dict[str, Any]] = {}

    for _ in range(1000):
        if record is not None:
            record.append(reply)
        legal_lists = check_reply(states, reply, stats)
        if reply["finished"]:
            # T4 for wins in the last step, read from the finished record.
            for seat, want in predicted.items():
                last = states[seat].last
                assert last is not None
                win = last["results"][seat].get("win")
                if win:
                    check_win(seat, win, last["ledger"], want, stats)
            break

        # T4: a win that just happened matches what the winner predicted.
        for seat in list(predicted):
            game = states[seat].game
            assert game is not None
            win = game["players"][seat].get("win")
            if win:
                check_win(seat, win, game["ledger"], predicted.pop(seat), stats)

        waiting = [seat for seat, legal in enumerate(legal_lists) if legal.actions]
        assert waiting, "the hand is not finished but nobody can act"

        # T2: the real engine accepts every action in every list.
        if probe:
            for seat in waiting:
                for action in legal_lists[seat].actions:
                    message = act(legal_lists[seat], action.id)
                    answer = bridge.send(
                        {"cmd": "probe", "seat": seat, "message": message}
                    )
                    assert answer["ok"], (action, answer)
                    stats["probed"] += 1

        seat = rng.choice(waiting)
        action = choose(states[seat], legal_lists[seat], rng)
        if action.kind == "win":
            want = current_win(states[seat])
            assert want is not None and want["certain"]
            predicted[seat] = want
        if action.kind == "discard":
            discards_made[seat][action.tile] += 1
            discard_order.append((seat, action.tile))
        stats["action." + action.kind] += 1
        reply = bridge.send(
            {"cmd": "act", "seat": seat, "message": act(legal_lists[seat], action.id)}
        )
        assert reply["ok"], (action, reply.get("error"))
    else:
        raise AssertionError("the hand did not finish")

    # Every discard that was made appears as one event for every seat. The
    # one exception is a discard that ends the hand: the finished record has
    # no rivers. (A redeal clears the events, so those hands are not compared.)
    for state in states:
        assert not state.gap
        if not any(event["type"] == "redeal" for event in state.events):
            missed = 0
            for seat in range(len(NAMES)):
                seen = Counter(
                    event["tile"]
                    for event in state.events
                    if event["type"] == "discard" and event["seat"] == seat
                )
                assert not seen - discards_made[seat]
                missed += sum((discards_made[seat] - seen).values())
            assert missed <= 1
            # T12: the discards this seat rebuilt are the accepted discard
            # actions, in the same order (the hand's last one may be missing).
            rebuilt = [
                (event["seat"], event["tile"])
                for event in state.events
                if event["type"] == "discard"
            ]
            assert rebuilt == discard_order[: len(rebuilt)]
            assert len(discard_order) - len(rebuilt) <= 1
        assert state.events[-1]["type"] == "finished"
        # The displayed scores match the ledger, under either rules version.
        assert state.last is not None
        check_scores(state.last["scores"], state.last["ledger"])
    stats["hands"] += 1
    stats["end." + str(reply["truth"]["end"])] += 1
    return states
