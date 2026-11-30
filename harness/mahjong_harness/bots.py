"""Baseline bots that play without an LLM.

See docs/evaluation.zh.md, section 3.1. The LLM agent is compared with these.

- L0: the server's timeout rule (`automatic()` in `game/lib/engine.js`): a
  random legal discard, always pass, never win.
- L1: tile efficiency only: get ready as fast as possible, win when possible,
  no defense.
- L2: the full internal ranking of `analysis.py`: efficiency, pattern value,
  danger and end-of-wall risk.

Like the agent, a bot only picks one of the actions in `legal_actions()`.
"""

from __future__ import annotations

import random
from typing import Protocol

from mahjong_harness.actions import Action, LegalActions
from mahjong_harness.analysis import rank_actions
from mahjong_harness.state import SeatState
from mahjong_harness.tiles import suit


class Bot(Protocol):
    """A bot picks one legal action. `legal.actions` is never empty here."""

    name: str

    def choose(
        self, state: SeatState, legal: LegalActions, rng: random.Random
    ) -> Action:
        """Return the action to play."""
        ...


class L0Bot:
    """The server's timeout player, rebuilt on the legal action list.

    One difference from the server: in the exchange, the server gives away the
    three lowest tiles of a random suit. This bot picks a random entry of the
    harness's short exchange list instead, because the legal list is the only
    source of actions.
    """

    name = "L0"

    def choose(
        self, state: SeatState, legal: LegalActions, rng: random.Random
    ) -> Action:
        assert state.game is not None and state.me is not None
        player = state.game["players"][state.me]
        kinds = {action.kind for action in legal.actions}
        if "exchange" in kinds:
            return rng.choice(legal.actions)
        if "missing" in kinds:
            # The suit with the fewest tiles; the lowest suit on a tie.
            hand = player["hand"]
            fewest = min(range(3), key=lambda s: sum(1 for t in hand if suit(t) == s))
            return legal.actions[fewest]
        for action in legal.actions:
            if action.kind == "pass":
                return action
        # My turn: a random tile, taken from the missing suit while I hold any.
        # Picking from the hand keeps the server's odds: a tile held twice is
        # twice as likely.
        hand = player["hand"]
        pool = [tile for tile in hand if suit(tile) == player["missing"]] or hand
        tile = rng.choice(pool)
        return next(a for a in legal.actions if a.kind == "discard" and a.tile == tile)


class L1Bot:
    """Looks only at its own hand: fastest way to ready, win when possible."""

    name = "L1"

    def choose(
        self, state: SeatState, legal: LegalActions, rng: random.Random
    ) -> Action:
        return rank_actions(state, legal, efficiency_only=True)[0].action


class L2Bot:
    """Plays the first action of the full internal ranking."""

    name = "L2"

    def choose(
        self, state: SeatState, legal: LegalActions, rng: random.Random
    ) -> Action:
        return rank_actions(state, legal)[0].action


BOTS: dict[str, type] = {"L0": L0Bot, "L1": L1Bot, "L2": L2Bot}


def make_bot(name: str) -> Bot:
    """Return a new bot by name: "L0", "L1" or "L2"."""
    if name not in BOTS:
        raise ValueError(f"unknown bot {name!r}; choose one of {sorted(BOTS)}")
    return BOTS[name]()
