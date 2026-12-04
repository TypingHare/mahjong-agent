"""Internal estimates and the internal ranking of actions.

See docs/agent/agent-behavior.zh.md, sections 5.2 to 5.5.

IMPORTANT: nothing in this file goes into a prompt. The LLM agents see facts
only (decision D-15). These scores have two uses:

- the backup move, when the LLM fails (section 8.2);
- the baseline bots that play without an LLM (docs/evaluation.zh.md).

Every constant here is a first guess. The owner decided on 2026-11-28 not to
tune them for now. `danger` and `ready_chance` are scores for ordering, not
probabilities.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any

from mahjong_harness.actions import Action, LegalActions
from mahjong_harness.shanten import distance
from mahjong_harness.state import SeatState
from mahjong_harness.tiles import count_tiles, suit
from mahjong_harness.tools import (
    active_opponents,
    claim_report,
    discard_report,
    exchange_options,
    flow_facts,
    missing_options,
    my_player,
)

# Below this many tiles in the wall, the end-of-wall penalties count.
FLOW_THRESHOLD = 12
# Internal score taken off for each point I would lose at an exhausted wall.
FLOW_WEIGHT = 50.0
# A river with this many tiles of one suit counts as "discarding it heavily".
HEAVY_DISCARDS = 4
# An opponent at or above this `ready_chance` counts as a threat.
THREAT_LEVEL = 0.6
# A discard that leaves the hand one step further from ready than the best
# discard has its offense score divided by ten. A ready hand with 4 live tiles
# (score 4) then beats a hand one step away with 20 (score 2).
# The first formula divided by `1 + shanten`, which made the bots break ready
# hands to chase more useful tiles (found in the first local matches). The
# steps are counted from the best discard, so the offense score keeps its
# size next to the danger score whatever the shanten number is.
STEP_DECAY = 0.1
# A score that puts an action first (a win) or last (a move that hurts).
FIRST = 1e9
LAST = -1e9


@dataclass(frozen=True)
class Ranked:
    """One legal action with its internal score. Higher is better."""

    action: Action
    score: float
    # The numbers behind the score, for the decision log.
    parts: dict[str, Any] = field(default_factory=dict)


def _flush_suits(state: SeatState, seat: int) -> set[int]:
    """Return the suits that the notes say this opponent is collecting."""
    return {
        note.suit
        for note in state.notes
        if note.seat == seat and note.kind == "flush" and note.suit is not None
    }


def ready_chance(state: SeatState, seat: int) -> float:
    """Return a rough score for "this opponent is ready to win" (0 to 0.9)."""
    assert state.game is not None
    player = state.game["players"][seat]
    chance = min(0.9, 0.03 * len(player["river"]) + 0.12 * len(player["melds"]))
    # Still throwing away the missing suit: probably not ready yet.
    if any(suit(tile) == player["missing"] for tile in player["river"][-2:]):
        chance *= 0.3
    return chance


def value_weight(state: SeatState, seat: int) -> float:
    """Return how expensive this opponent's win is likely to be."""
    assert state.game is not None
    weight = 4.0 if _flush_suits(state, seat) else 1.0
    kongs = sum(1 for meld in state.game["players"][seat]["melds"] if meld["size"] == 4)
    return weight * 2.0**kongs


def _passed_since_own_discard(state: SeatState, tile: int, seat: int) -> bool:
    """Return True if someone discarded `tile` after this seat's last discard.

    The seat could have won on it and did not. A player may pass a win, so this
    lowers the danger but does not remove it.
    """
    last_own = 0
    for event in state.events:
        if event["type"] == "discard" and event["seat"] == seat:
            last_own = event["n"]
    return any(
        event["type"] == "discard"
        and event["seat"] != seat
        and event["tile"] == tile
        and event["n"] > last_own
        for event in state.events
    )


def wait_factor(state: SeatState, tile: int, seat: int) -> float:
    """Return how likely `tile` is to be a winning tile for this opponent."""
    assert state.game is not None
    player = state.game["players"][seat]
    if suit(tile) == player["missing"]:
        return 0.0  # nobody can win on their own missing suit
    rank = tile % 9
    factor = 0.7 if rank in (0, 8) else 0.85 if rank in (1, 7) else 1.0
    if state.seen[tile] == 4:
        factor *= 0.5  # only a sequence can still use it
    if not state.gap and _passed_since_own_discard(state, tile, seat):
        factor *= 0.3
    if suit(tile) in _flush_suits(state, seat):
        factor *= 2.0
    thrown = sum(1 for other in player["river"] if suit(other) == suit(tile))
    if thrown >= HEAVY_DISCARDS:
        factor *= 0.5
    return factor


def danger(state: SeatState, tile: int) -> float:
    """Return the internal danger score of discarding `tile`."""
    return sum(
        ready_chance(state, seat)
        * wait_factor(state, tile, seat)
        * value_weight(state, seat)
        for seat in active_opponents(state)
    )


def release(state: SeatState, tile: int) -> float:
    """Return how easily a tile I need will come out (section 5.2)."""
    assert state.game is not None
    factor = 1.0
    for seat in active_opponents(state):
        if suit(tile) == state.game["players"][seat]["missing"]:
            factor = max(factor, 1.2)  # this opponent has to get rid of it
        if suit(tile) in _flush_suits(state, seat):
            return 0.6  # this opponent keeps the suit
    return factor


def _mode(state: SeatState, best_shanten: int) -> tuple[str, float, float]:
    """Return the mode and its weights (alpha for offense, beta for danger)."""
    threat = max((ready_chance(state, s) for s in active_opponents(state)), default=0.0)
    if best_shanten >= 2 and threat >= THREAT_LEVEL:
        return "defense", 0.2, 3.0
    if best_shanten <= 0 or (best_shanten <= 1 and threat < THREAT_LEVEL):
        return "offense", 1.0, 0.3
    return "balance", 1.0, 1.0


def _fan(base: int) -> float:
    """Return the number of doublings plus one: 平胡 is 1, 清一色 is 3."""
    return 1.0 + math.log2(base)


def _rank_my_turn(
    state: SeatState, legal: LegalActions, efficiency_only: bool
) -> list[Ranked]:
    """Score the actions of my own turn: discards, kongs and a self-drawn win."""
    game = state.game
    assert game is not None
    player = my_player(state)
    missing = player["missing"]
    report = {entry["tile"]: entry for entry in discard_report(state)}
    best_shanten = min(entry["shanten_after"] for entry in report.values())
    mode, alpha, beta = _mode(state, best_shanten)
    if efficiency_only:
        mode, alpha, beta = "efficiency", 1.0, 0.0
    near_end = game["remaining"] < FLOW_THRESHOLD and not efficiency_only
    facts = flow_facts(state)
    opponents = len(active_opponents(state))

    ranked: list[Ranked] = []
    best_discard = LAST
    for action in legal.actions:
        if action.kind != "discard":
            continue
        entry = report[action.tile]
        wanted = entry["waits"] or entry["needed"]
        weight = (lambda t: 1.0) if efficiency_only else (lambda t: release(state, t))
        eff_total = sum(w["unseen"] * weight(w["tile"]) for w in wanted)
        if efficiency_only:
            fan = 1.0
        elif entry["waits"]:
            live = [w["amount"] for w in entry["waits"] if w["unseen"] > 0]
            fan = _fan(max(live, default=1))
        else:
            near = [
                path["base"]
                for path in entry["paths"]
                if path["shanten"] <= entry["shanten_after"]
            ]
            fan = _fan(max(near, default=1))
        offense = (
            eff_total * fan * STEP_DECAY ** (entry["shanten_after"] - best_shanten)
        )
        risk = 0.0 if efficiency_only else danger(state, action.tile)

        flow = 0.0
        if near_end:
            hand_after = list(player["hand"])
            hand_after.remove(action.tile)
            if any(suit(tile) == missing for tile in hand_after):
                flow += 16 * opponents  # 花猪
            elif entry["shanten_after"] > 0:
                flow += 1 + facts["kong_income"]  # 查大叫 and the kong refund
        if efficiency_only:
            # L1: the lowest shanten number first, then the most useful tiles.
            score = entry["needed_total"] - 1000.0 * entry["shanten_after"]
        else:
            score = alpha * offense - beta * risk - FLOW_WEIGHT * flow
        # On a tie, throw a missing-suit tile first: it can never be used.
        if suit(action.tile) == missing:
            score += 1e-6
        best_discard = max(best_discard, score)
        ranked.append(
            Ranked(
                action,
                score,
                {
                    "mode": mode,
                    "shanten_after": entry["shanten_after"],
                    "eff_total": round(eff_total, 2),
                    "fan": round(fan, 2),
                    "danger": round(risk, 3),
                    "flow": flow,
                },
            )
        )

    counts = count_tiles(player["hand"])
    melds = len(player["melds"])
    for action in legal.actions:
        if action.kind == "win":
            ranked.append(Ranked(action, FIRST, {"rule": "win when possible"}))
        elif action.kind in ("kong.concealed", "kong.added"):
            # Kong when it does not put the hand further from ready.
            if action.kind == "kong.concealed":
                counts[action.tile] -= 4
                after = distance(counts, melds + 1, missing) - 1
                counts[action.tile] += 4
            else:
                counts[action.tile] -= 1
                after = distance(counts, melds, missing) - 1
                counts[action.tile] += 1
            good = after <= best_shanten
            score = best_discard + 2 * opponents if good else LAST
            ranked.append(Ranked(action, score, {"shanten_after": after}))
    return ranked


def _rank_claim(
    state: SeatState, legal: LegalActions, efficiency_only: bool
) -> list[Ranked]:
    """Score the answers to another player's discard or added kong."""
    report = claim_report(state)
    mode, _, _ = _mode(state, report["now"])
    defending = mode == "defense" and not efficiency_only
    ranked = []
    for action in legal.actions:
        if action.kind == "win":
            ranked.append(Ranked(action, FIRST, {"rule": "win when possible"}))
        elif action.kind == "pass":
            ranked.append(Ranked(action, 0.0, {"mode": mode}))
        elif action.kind == "pung":
            # Pung only when it brings the hand closer, and not while defending.
            closer = report["pung"] is not None and report["pung"] < report["now"]
            ranked.append(
                Ranked(action, 1.0 if closer and not defending else -1.0, report)
            )
        elif action.kind == "kong.exposed":
            # Kong when the hand gets no worse: it pays two points at once.
            fine = report["kong"] is not None and report["kong"] <= report["now"]
            ranked.append(
                Ranked(action, 2.0 if fine and not defending else -1.0, report)
            )
    return ranked


def rank_actions(
    state: SeatState, legal: LegalActions, efficiency_only: bool = False
) -> list[Ranked]:
    """Return every legal action with an internal score, best first.

    With `efficiency_only`, the ranking looks only at how fast the hand gets
    ready: no danger, no pattern value, no end-of-wall penalty. That is the L1
    baseline bot.
    """
    if not legal.actions:
        return []
    if legal.situation == "exchange":
        left = {tuple(o["tiles"]): o["shanten_left"] for o in exchange_options(state)}
        ranked = [
            Ranked(a, -float(left[tuple(a.message["tiles"])]), {})
            for a in legal.actions
        ]
    elif legal.situation == "missing":
        options = {o["missing"]: o for o in missing_options(state)}
        ranked = []
        for action in legal.actions:
            option = options[action.message["missing"]]
            score = -(10.0 * option["shanten"] + option["to_clear"])
            ranked.append(Ranked(action, score, {"shanten": option["shanten"]}))
    elif legal.situation.startswith("claim"):
        ranked = _rank_claim(state, legal, efficiency_only)
    else:
        ranked = _rank_my_turn(state, legal, efficiency_only)
    # `sorted` is stable, so equal scores keep the order of the legal list.
    return sorted(ranked, key=lambda item: -item.score)
