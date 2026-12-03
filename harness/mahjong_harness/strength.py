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

The switch is fixed before a hand and does not change during it. In an
evaluation the tier never changes at all.

At a table with people the tier may move between two hands (decisions D-40
and D-45): `AdaptiveStrength` looks at the people's mean place (1 to 4) over
their last 10 hands. It makes the agent one tier weaker when that mean is 3.0
or worse, and one tier stronger when it is 2.0 or better. It only turns the
same knob, so everything above still holds.
"""

from __future__ import annotations

import random
from collections import deque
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
# The tiers from the weakest to the strongest. The adaptive controller moves
# one place along this ladder at a time.
LADDER: tuple[str, ...] = ("novice", "senior", "top")
# The tier an adaptive agent starts with: the middle one.
ADAPTIVE_START = "senior"
# The adaptive controller looks at the people's places in this many hands.
ADAPTIVE_WINDOW = 10
# The mean place of a player who is as strong as the table: (1+2+3+4) / 4.
RANK_EVEN = 2.5
# How far from `RANK_EVEN` the people's mean place must be to move the tier,
# by the number of people at the table. With one person the lines are 2.0 and
# 3.0 (the owner's choice, measured in decision D-45). The mean place of
# several people moves less than one person's, by the factor
# sqrt(k * (4 - k) / 3) / k for k people, so their bands are smaller by that
# factor: every table size then reacts to the same amount of luck. With three
# people the lines mean: the one agent's own mean place is 3.0 or 2.0.
RANK_BANDS: dict[int, float] = {1: 0.5, 2: 0.289, 3: 0.5 / 3}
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
        self.own_error = own_error
        self.rng = rng or random.Random()
        self.source = inner.source
        # How many decisions the switch played, for reports.
        self.forced = 0
        self.set_tier(tier)

    def set_tier(self, tier: str) -> None:
        """Change the tier. Call this only between two hands (decision D-40)."""
        if tier not in TIERS:
            raise ValueError(f"unknown tier {tier!r}; choose one of {sorted(TIERS)}")
        self.tier = tier
        self.rate = forced_rate(tier, self.own_error)
        self.name = f"{getattr(self.inner, 'name', type(self.inner).__name__)}@{tier}"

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


def hand_ranks(scores: list[float]) -> list[float]:
    """Return the place of every seat in one hand: 1 is the most points.

    Seats with the same score share the mean of their places, so the places
    of a table of four always add up to 10.
    """
    places = []
    for mine in scores:
        higher = sum(1 for other in scores if other > mine)
        same = sum(1 for other in scores if other == mine)
        places.append(higher + (same + 1) / 2)
    return places


class AdaptiveStrength:
    """Chooses the tier for the next hand from how the people at the table did.

    The aim is a table where the people win some hands and lose some (decision
    D-40). The signal is the people's place in each hand, 1 to 4 (decision
    D-45): a place depends less on one lucky big hand than the points do.

    - The mean place of the people over the last `window` hands is
      `RANK_EVEN` + band or worse (with one person: 3.0): one tier weaker.
    - It is `RANK_EVEN` - band or better (with one person: 2.0): one tier
      stronger.
    - After such a signal the count starts again, so the next change needs
      `window` new hands, all played at the new tier.

    "The people" are the seats that are not AI players. The controller looks
    at finished hands only, never at a tile, and it changes the tier only
    between two hands. Luck can cross a line too; then the agent is one tier
    off, the people's places shift the other way, and a later window moves
    the tier back.
    """

    def __init__(
        self,
        start: str = ADAPTIVE_START,
        window: int = ADAPTIVE_WINDOW,
        bands: dict[int, float] | None = None,
    ):
        if start not in LADDER:
            raise ValueError(f"unknown tier {start!r}; choose one of {LADDER}")
        if window < 1:
            raise ValueError("window must be at least 1")
        self.tier = start
        self.window = window
        self.bands = dict(RANK_BANDS if bands is None else bands)
        if any(band <= 0 for band in self.bands.values()):
            raise ValueError("a band must be above 0")
        # The people's mean place in each of the last hands, oldest first.
        self.recent: deque[float] = deque(maxlen=window)
        # How many people those hands had. Another number starts a new count.
        self.people = 0

    def after_hand(self, people_ranks: list[float]) -> str:
        """Take the people's places in one finished hand; return the next tier.

        `people_ranks` are places among all four seats (see `hand_ranks`).
        An empty list (no person was seated), or a number of people the rule
        has no band for (four people: no AI seat), changes nothing.
        """
        count = len(people_ranks)
        if count not in self.bands:
            return self.tier
        if count != self.people:
            # Somebody sat down or left: the old hands say nothing about now.
            self.people = count
            self.recent.clear()
        self.recent.append(sum(people_ranks) / count)
        if len(self.recent) < self.window:
            return self.tier
        mean = sum(self.recent) / len(self.recent)
        band = self.bands[count]
        # A tiny margin, so that a mean of exactly 3.0 counts as 3.0.
        if mean >= RANK_EVEN + band - 1e-9:
            step = -1  # the people do badly: play weaker
        elif mean <= RANK_EVEN - band + 1e-9:
            step = 1  # the people do well: play stronger
        else:
            return self.tier
        place = LADDER.index(self.tier) + step
        self.tier = LADDER[min(max(place, 0), len(LADDER) - 1)]
        self.recent.clear()
        return self.tier


def split_tier(name: str) -> tuple[str, str]:
    """Split a configuration name such as "A@senior" into ("A", "senior").

    A name without "@" is the top tier.
    """
    base, _, tier = name.partition("@")
    return base, tier or DEFAULT_TIER
