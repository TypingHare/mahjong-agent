"""The strength switch: three fixed tiers of play (decisions D-35 to D-37).

The owner wants the agent at three strengths: top, senior and novice. A tier
is a share of decisions that are played badly on purpose. Two things make the
strength predictable:

- The yardstick is the baseline bot L1, not the agent. L1's ranking is
  computed, so "the best move" means the same thing in every tier.
- The code decides which decisions are played badly, with a random source
  that can be seeded. On such a step the code plays the move itself, exactly
  as the benchmark bot of that tier would, and does not ask the LLM.

The benchmark bot of a tier is `StrengthDecider` around L1 (in the evaluation:
`L1@senior`, `L1@novice`). Its win rate against three Ebony bots was measured
(D-36). The LLM agent of a tier is accepted when its win rate lies inside the
benchmark's interval.

What the switch never touches: a possible win (a beginner wins too), a step
with one legal action, and the fixed rule that clears the missing suit. Those
never reach a decider, or are left alone here.

The switch is fixed before a hand and does not change during it. The adaptive
controller stays shelved (invariant 9 in CLAUDE.md).
"""

from __future__ import annotations

import random
from typing import Any

from mahjong_harness.actions import Action, LegalActions
from mahjong_harness.analysis import rank_actions
from mahjong_harness.harness import Choice, Decider
from mahjong_harness.state import SeatState
from mahjong_harness.tiles import suit

# Tier name -> the share of decisions that the benchmark bot plays badly.
# Measured against three Ebony bots (D-36): win rates of about 70%, 50%, 30%.
TIERS: dict[str, float] = {"top": 0.0, "senior": 0.23, "novice": 0.45}
DEFAULT_TIER = "top"
# The decision log's `source` of a step that the switch played.
SOURCE = "strength"


def forced_rate(tier: str, own_error: float = 0.0) -> float:
    """Return the share of decisions the switch must play badly.

    `own_error` is the share of bad decisions the decider already makes by
    itself, measured against L1 (0 for L1). With a share `q` of its own and a
    forced share `p`, the total is `p + (1 - p) * q`. This solves that for
    `p`, so that the total equals the tier's share. A decider that is already
    worse than the tier is left alone (0).
    """
    target = TIERS[tier]
    if not 0.0 <= own_error < 1.0:
        raise ValueError(f"own_error must be in [0, 1), got {own_error}")
    return max(0.0, (target - own_error) / (1.0 - own_error))


def benchmark_mistake(
    state: SeatState, legal: LegalActions, rng: random.Random
) -> tuple[Action, Action] | None:
    """Return (the bad move to play, L1's best move), or None to leave it alone.

    The bad move is any other legal action, picked at random. Two things stay
    as a beginner would play them: a possible win is taken, and while L1
    throws the missing suit, the other choice is a missing-suit tile too.
    """
    assert state.game is not None and state.me is not None
    best = rank_actions(state, legal, efficiency_only=True)[0].action
    if best.kind == "win":
        return None
    others = [a for a in legal.actions if a.id != best.id and a.kind != "win"]
    if best.kind == "discard":
        missing = state.game["players"][state.me]["missing"]
        if suit(best.tile) == missing:
            others = [
                a for a in others if a.kind == "discard" and suit(a.tile) == missing
            ]
    if not others:
        return None
    return rng.choice(others), best


class StrengthDecider:
    """Plays a share of the decisions badly and leaves the rest to `inner`.

    `inner` is any decider: the LLM agent or a baseline bot. Everything else
    the harness asks a decider for (the fixed rule, the snapshots for the
    observer, the background work) goes to `inner` unchanged.
    """

    def __init__(
        self,
        inner: Decider,
        tier: str = DEFAULT_TIER,
        rng: random.Random | None = None,
        own_error: float = 0.0,
    ) -> None:
        if tier not in TIERS:
            raise ValueError(f"unknown tier {tier!r}; choose one of {sorted(TIERS)}")
        self.inner = inner
        self.tier = tier
        self.rate = forced_rate(tier, own_error)
        self.rng = rng or random.Random()
        self.source = inner.source
        self.name = f"{getattr(inner, 'name', type(inner).__name__)}@{tier}"
        # How many decisions the switch played, for reports.
        self.forced = 0

    def __getattr__(self, name: str) -> Any:
        # Only called for names this class does not have: pass them on.
        return getattr(self.inner, name)

    async def decide(self, state: SeatState, legal: LegalActions) -> Choice:
        # One random number for every decision, forced or not, so that the
        # same seed gives the same steps whatever `inner` answers.
        if self.rng.random() < self.rate:
            mistake = benchmark_mistake(state, legal, self.rng)
            if mistake is not None:
                played, best = mistake
                self.forced += 1
                detail = {
                    "strength": {
                        "tier": self.tier,
                        "rate": round(self.rate, 4),
                        "forced": True,
                        "benchmark_best": best.id,
                    }
                }
                return Choice(played.id, detail, source=SOURCE)
        choice = await self.inner.decide(state, legal)
        choice.detail["strength"] = {"tier": self.tier, "forced": False}
        return choice


def with_strength(
    decider: Decider,
    tier: str,
    rng: random.Random | None = None,
    own_error: float = 0.0,
) -> Decider:
    """Return `decider` at the given tier. The top tier is the decider itself."""
    if tier not in TIERS:
        raise ValueError(f"unknown tier {tier!r}; choose one of {sorted(TIERS)}")
    if forced_rate(tier, own_error) == 0.0:
        return decider
    return StrengthDecider(decider, tier, rng, own_error)


def split_tier(name: str) -> tuple[str, str]:
    """Split a configuration name such as "A@senior" into ("A", "senior").

    A name without "@" is the top tier.
    """
    base, _, tier = name.partition("@")
    return base, tier or DEFAULT_TIER
