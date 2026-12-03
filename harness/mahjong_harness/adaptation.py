"""The adaptation evaluation: does the adaptive strength follow a player?

The other evaluations measure how strong a configuration is. This one
measures something else: when the skill of the player at the table changes,
do the agents change their tier with it (decisions D-40 and D-45)?

**The table.** One *stand-in* plays the part of the person. It is the bot L1
behind the strength switch, so its skill is known: the test sets its tier.
The three other seats are agents that share the same bot and the same switch;
their tier is moved by `AdaptiveStrength`, exactly as a room agent's is. The
rule looks only at the places of finished hands, so it does not matter that
no language model plays here, and the evaluation costs nothing.

**The schedule.** A run is one table that plays many hands in a row. The
stand-in changes its tier every `phase_hands` hands, one tier at a time, for
example top, senior, novice, senior, top. A run is repeated on many sets of
walls (`runs`); a wall depends only on the seed, the run and the hand.

**The control.** With `adaptive=False` the agents keep one tier. Played with
the same seed it has the same walls, the same dealers and the same schedule.

**What is reported** (`summarize`):

- *Followed*: after a change of the stand-in, did the agents reach its tier
  within the phase, and after how many hands.
- *Even play*: the stand-in's mean place in the later part of each phase. A
  place is 1 to 4, and 2.5 means the table is even.
- *Moves*: how often the agents left the stand-in's tier although they had
  reached it. Luck causes these; they are counted and not judged.
"""

from __future__ import annotations

import asyncio
import random
from dataclasses import asdict, dataclass
from typing import Any

from mahjong_harness.bots import make_bot
from mahjong_harness.evaluation import mean_interval, wall_seed
from mahjong_harness.harness import BotDecider, Harness
from mahjong_harness.local_engine import EngineBridge
from mahjong_harness.local_match import play_hand
from mahjong_harness.strength import (
    ADAPTIVE_START,
    ADAPTIVE_WINDOW,
    LADDER,
    RANK_EVEN,
    AdaptiveStrength,
    StrengthDecider,
    hand_ranks,
)

SEATS = 4
# The bot behind every seat. The strength switch around it sets the tier.
BOT = "L1"
# The stand-in changes one tier at a time: down twice, then up twice. Every
# change between two neighbouring tiers happens once.
DEFAULT_PHASES = ("top", "senior", "novice", "senior", "top")
DEFAULT_PHASE_HANDS = 50
# The stand-in's mean place is taken from the hands of a phase after this
# many: the agents get that long to follow a change.
SETTLE_HANDS = 20

# The pass lines (the owner, 2026-12-03). A change counts as followed when
# the agents reach the stand-in's tier before the phase ends.
FOLLOWED_TARGET = 0.90
FOLLOW_MEDIAN_LIMIT = 20
EVEN_PLACE_LOW = 2.3
EVEN_PLACE_HIGH = 2.7


@dataclass
class AdaptHand:
    """One hand of a run, from the stand-in's side."""

    run: int
    hand: int  # counted from 0 within the run
    phase: int  # which part of the schedule, counted from 0
    person_tier: str  # the stand-in's tier in this hand
    agent_tier: str  # the agents' tier in this hand
    rank: float  # the stand-in's place, 1 (best) to 4
    score: int  # the stand-in's nominal points
    won: bool


def schedule(phases: list[str] | tuple[str, ...], phase_hands: int) -> list[str]:
    """Return the stand-in's tier for every hand of a run."""
    unknown = [tier for tier in phases if tier not in LADDER]
    if unknown or not phases:
        raise ValueError(f"phases must be tiers from {LADDER}, got {list(phases)}")
    if phase_hands < 1:
        raise ValueError("a phase needs at least one hand")
    return [tier for tier in phases for _ in range(phase_hands)]


async def play_run(
    bridge: EngineBridge,
    run: int,
    phases: list[str] | tuple[str, ...] = DEFAULT_PHASES,
    phase_hands: int = DEFAULT_PHASE_HANDS,
    seed: int = 1,
    adaptive: bool = True,
    start: str = ADAPTIVE_START,
    window: int = ADAPTIVE_WINDOW,
) -> list[AdaptHand]:
    """Play one run: one table, `len(phases) * phase_hands` hands in a row.

    Player 0 is the stand-in and players 1 to 3 are the agents. The players
    move one seat every hand. With `adaptive`, every agent has its own
    `AdaptiveStrength`, as in a room; all three see the same places, so they
    always hold the same tier. Without it the agents stay at `start`.
    """
    plan = schedule(phases, phase_hands)
    deciders = []
    for player in range(SEATS):
        # A player's random numbers depend only on the seed, the run and the
        # player, so the control run meets the same stand-in.
        rng = random.Random(f"adapt/{seed}/{run}/{player}")
        tier = plan[0] if player == 0 else start
        deciders.append(StrengthDecider(BotDecider(make_bot(BOT), rng), tier, rng))
    harnesses = [Harness(decider) for decider in deciders]
    names = ["person", "agent1", "agent2", "agent3"]
    controllers = [AdaptiveStrength(start, window) for _ in deciders[1:]]
    hands: list[AdaptHand] = []
    for number, person_tier in enumerate(plan):
        deciders[0].set_tier(person_tier)
        # Seat `seat` is taken by player `(seat + number) % SEATS`.
        order = [(seat + number) % SEATS for seat in range(SEATS)]
        person_seat = order.index(0)
        result = await play_hand(
            bridge,
            [harnesses[player] for player in order],
            random.Random(f"adapt-order/{seed}/{run}/{number}"),
            [names[player] for player in order],
            dealer=random.Random(f"adapt-dealer/{seed}/{run}/{number}").randrange(
                SEATS
            ),
            # One number for every hand of every run.
            wall_seed=wall_seed(seed, run * 100_000 + number),
        )
        place = hand_ranks([float(points) for points in result.nominal])[person_seat]
        hands.append(
            AdaptHand(
                run=run,
                hand=number,
                phase=number // phase_hands,
                person_tier=person_tier,
                agent_tier=deciders[1].tier,
                rank=place,
                score=result.nominal[person_seat],
                won=result.won[person_seat],
            )
        )
        if adaptive:
            for decider, controller in zip(deciders[1:], controllers, strict=True):
                decider.set_tier(controller.after_hand([place]))
    return hands


def play_runs(
    runs: list[int],
    phases: list[str] | tuple[str, ...] = DEFAULT_PHASES,
    phase_hands: int = DEFAULT_PHASE_HANDS,
    seed: int = 1,
    adaptive: bool = True,
    start: str = ADAPTIVE_START,
    window: int = ADAPTIVE_WINDOW,
) -> list[dict[str, Any]]:
    """Play the given runs one after the other and return their hands.

    The hands come back as plain dictionaries, so that this function can run
    in another process (`tools/evaluate.py adapt --parallel`).
    """

    async def play() -> list[AdaptHand]:
        hands: list[AdaptHand] = []
        with EngineBridge() as bridge:
            for run in runs:
                hands += await play_run(
                    bridge, run, phases, phase_hands, seed, adaptive, start, window
                )
        return hands

    return [asdict(hand) for hand in asyncio.run(play())]


# --- Report ------------------------------------------------------------------


def _median(values: list[int]) -> float | None:
    """Return the middle value, or None for an empty list."""
    if not values:
        return None
    ordered = sorted(values)
    middle = len(ordered) // 2
    if len(ordered) % 2:
        return float(ordered[middle])
    return (ordered[middle - 1] + ordered[middle]) / 2


def _phases_of(hands: list[dict[str, Any]]) -> dict[tuple[int, int], list[dict]]:
    """Group hands by (run, phase), each group in the order it was played."""
    groups: dict[tuple[int, int], list[dict]] = {}
    for hand in sorted(hands, key=lambda hand: (hand["run"], hand["hand"])):
        groups.setdefault((hand["run"], hand["phase"]), []).append(hand)
    return groups


def summarize(
    hands: list[dict[str, Any]], settle: int = SETTLE_HANDS
) -> dict[str, Any]:
    """Return the report of one set of runs (adaptive, or the control).

    `follow`: for every change of the stand-in (every phase but the first of
    a run), after how many hands the agents were at its tier. 0 means they
    were there already. `None` in `delays` does not occur: a change that was
    not followed within the phase is counted in `missed`.

    `phases`: for each phase of the schedule, the stand-in's mean place in
    the hands after the first `settle`, with a 95% interval over the runs.

    `moves_per_100`: tier changes of the agents for every 100 hands.
    `left_per_100`: of those, the changes that left the stand-in's tier.
    """
    groups = _phases_of(hands)
    runs = sorted({run for run, _ in groups})
    phase_numbers = sorted({phase for _, phase in groups})

    kinds: dict[str, dict[str, Any]] = {}
    first_follow: list[int] = []
    for (run, phase), group in groups.items():
        target = group[0]["person_tier"]
        reached = next(
            (index for index, hand in enumerate(group) if hand["agent_tier"] == target),
            None,
        )
        if phase == 0:
            # The start is not a change of the stand-in; it is reported apart.
            if reached is not None:
                first_follow.append(reached)
            continue
        before = groups[(run, phase - 1)][0]["person_tier"]
        kind = kinds.setdefault(
            f"{before}->{target}", {"changes": 0, "delays": [], "missed": 0}
        )
        kind["changes"] += 1
        if reached is None:
            kind["missed"] += 1
        else:
            kind["delays"].append(reached)

    all_delays = [delay for kind in kinds.values() for delay in kind["delays"]]
    changes = sum(kind["changes"] for kind in kinds.values())
    for kind in kinds.values():
        kind["followed"] = len(kind["delays"]) / kind["changes"]
        kind["median"] = _median(kind["delays"])
        kind["delays"].sort()

    phases = []
    for phase in phase_numbers:
        places, matched = [], []
        for run in runs:
            tail = groups.get((run, phase), [])[settle:]
            if tail:
                places.append(sum(hand["rank"] for hand in tail) / len(tail))
                same = sum(hand["agent_tier"] == hand["person_tier"] for hand in tail)
                matched.append(same / len(tail))
        mean, interval = mean_interval(places)
        phases.append(
            {
                "phase": phase,
                "person_tier": groups[(runs[0], phase)][0]["person_tier"],
                "place": mean,
                "interval": interval,
                "matched": sum(matched) / len(matched) if matched else None,
                "by_run": places,
            }
        )

    moves = left = 0
    ordered = sorted(hands, key=lambda hand: (hand["run"], hand["hand"]))
    for before, after in zip(ordered, ordered[1:], strict=False):
        if before["run"] != after["run"]:
            continue
        if before["agent_tier"] != after["agent_tier"]:
            moves += 1
            # The agents were at the stand-in's tier, the stand-in did not
            # change, and they moved away all the same.
            if (
                before["agent_tier"] == before["person_tier"]
                and before["person_tier"] == after["person_tier"]
            ):
                left += 1

    places = [phase["place"] for phase in phases]
    followed = len(all_delays) / changes if changes else None
    median = _median(all_delays)
    return {
        "runs": len(runs),
        "hands": len(hands),
        "changes": changes,
        "followed": followed,
        "follow_median": median,
        "follow_kinds": kinds,
        "first_follow_median": _median(first_follow),
        "phases": phases,
        "moves_per_100": 100 * moves / len(hands) if hands else 0.0,
        "left_per_100": 100 * left / len(hands) if hands else 0.0,
        "verdicts": {
            "followed": None if followed is None else followed >= FOLLOWED_TARGET,
            "follow_median": None if median is None else median <= FOLLOW_MEDIAN_LIMIT,
            "even_place": all(
                EVEN_PLACE_LOW <= place <= EVEN_PLACE_HIGH for place in places
            )
            if places
            else None,
        },
    }


def compare_places(
    adaptive: dict[str, Any], control: dict[str, Any]
) -> list[dict[str, Any]]:
    """Compare the stand-in's place, phase by phase, between two reports.

    Both sets of runs must have played the same seed and schedule. The
    question is which one keeps the stand-in nearer to an even table, so the
    value compared is the distance of the place from `RANK_EVEN`, run by run.
    A negative `closer` means the adaptive agents kept the table more even.
    """
    rows = []
    for ours, theirs in zip(adaptive["phases"], control["phases"], strict=True):
        pairs = list(zip(ours["by_run"], theirs["by_run"], strict=True))
        closer, interval = mean_interval(
            [abs(a - RANK_EVEN) - abs(b - RANK_EVEN) for a, b in pairs]
        )
        rows.append(
            {
                "phase": ours["phase"],
                "person_tier": ours["person_tier"],
                "adaptive": ours["place"],
                "control": theirs["place"],
                "closer": closer,
                "interval": interval,
            }
        )
    return rows
