"""An estimate of how likely my hand is to win, for each action I may take.

The lead agent can ask for these numbers through its tool `win_chance`
(decision D-30). They are an estimate from a simulation, not an exact value.

How one trial works:

1. The rest of the wall is drawn at random from the tiles I cannot see. From
   my seat every unseen tile is equally likely to be anywhere, so this uses
   only my own view (CLAUDE.md, invariant 4).
2. A simple player plays my hand to the end of the wall. It discards by the
   L1 rule: stay as close to a win as possible, and among those discards keep
   the most useful tiles open. It never claims a tile. While the hand is two
   or more steps from ready, it keeps a drawn tile only when the tile brings
   the hand closer; this keeps the calculation fast.
3. While my hand is ready, a tile I wait for can also come from another
   player. When a player draws such a tile, the simulation lets them discard
   it always if it is of their missing suit (they must get rid of it), and
   otherwise half of the time (`RIVAL_DISCARDS`). The half is an assumption,
   not a measured value.
4. Two results are counted: `total`, the share of trials I won, and
   `self_draw`, the share I won with a tile I drew myself.

What the simulation leaves out: opponents who win and stop drawing, tiles
that opponents discard from their concealed hands, claims that change the
order of the draws, and my own pungs and kongs later in the hand.

Every action of one decision is tried against the same random walls. That
makes the numbers of two actions comparable even when the estimate itself is
rough.
"""

from __future__ import annotations

import random
import time
from dataclasses import dataclass
from functools import lru_cache

from mahjong_harness.actions import Action
from mahjong_harness.shanten import distance
from mahjong_harness.state import SeatState
from mahjong_harness.tiles import TILE_KINDS, count_tiles, suit
from mahjong_harness.tools import active_opponents, my_player

# How many random walls are tried. With 400 trials a chance near 30% is off by
# about 2 percentage points (one standard error).
TRIALS = 400
# The simulation stops after this many seconds, but not before `MIN_TRIALS`
# trials. Early in a hand, with many draws left, 400 trials can take a second.
TIME_LIMIT_S = 2.0
MIN_TRIALS = 50
# How often another player discards a tile I wait for after drawing it, when
# it is not of their missing suit. An assumption (decision D-30).
RIVAL_DISCARDS = 0.5

# The simulated player tries every swap after a draw only while the hand is
# this near to a win (2 = one step from ready). See `_play`.
FULL_RULE_WITHIN = 2

_Hand = tuple[int, ...]  # 27 numbers: how many copies of each tile I hold


@dataclass(frozen=True)
class Chance:
    """The estimated chance to win after one action, as shares from 0 to 1."""

    total: float  # by my own draw or by another player's discard
    self_draw: float  # the part of `total` won by my own draw
    trials: int = TRIALS  # how many random walls the numbers are based on

    def percent(self) -> tuple[int, int]:
        """Return both numbers as whole percentages."""
        return round(self.total * 100), round(self.self_draw * 100)


@lru_cache(maxsize=200_000)
def _distance(hand: _Hand, melds: int, missing: int | None) -> int:
    """`distance()` with a memory: the simulation asks about the same hands often."""
    return distance(hand, melds, missing)


class _Player:
    """The simple player of the simulation, with a memory of hands it has seen.

    One object serves one decision: the declared melds may differ between
    actions (a pung adds one), so they are part of every memory key.
    """

    def __init__(self, missing: int | None, unseen: list[int]) -> None:
        self.missing = missing
        self.unseen = unseen
        self._facts: dict[tuple[_Hand, int], tuple[int, frozenset[int]]] = {}
        self._kept: dict[tuple[_Hand, int], _Hand] = {}

    def facts(self, hand: _Hand, melds: int) -> tuple[int, frozenset[int]]:
        """Return the hand's distance from a win and the tiles that reduce it."""
        key = (hand, melds)
        if key not in self._facts:
            now = _distance(hand, melds, self.missing)
            useful = set()
            for tile in range(TILE_KINDS):
                if suit(tile) == self.missing or hand[tile] == 4:
                    continue
                more = hand[:tile] + (hand[tile] + 1,) + hand[tile + 1 :]
                if _distance(more, melds, self.missing) < now:
                    useful.add(tile)
            self._facts[key] = (now, frozenset(useful))
        return self._facts[key]

    def discard(self, hand: _Hand, melds: int) -> _Hand:
        """Return the hand after the best discard, by the L1 rule.

        Order of the reasons: the lowest distance; a tile of the missing suit
        before any other; the most unseen tiles that would then help; the
        lowest tile number, so that the result never depends on chance.
        """
        key = (hand, melds)
        if key not in self._kept:
            rests = [
                (tile, hand[:tile] + (hand[tile] - 1,) + hand[tile + 1 :])
                for tile in range(TILE_KINDS)
                if hand[tile]
            ]
            near = {tile: _distance(rest, melds, self.missing) for tile, rest in rests}
            lowest = min(near.values())
            best: tuple[tuple[int, int, int], _Hand] | None = None
            for tile, rest in rests:
                # Counting the useful tiles is the slow part, so it is done
                # only for the discards that keep the hand closest.
                if near[tile] != lowest:
                    continue
                live = sum(self.unseen[t] for t in self.facts(rest, melds)[1])
                rank = (0 if suit(tile) == self.missing else 1, -live, tile)
                if best is None or rank < best[0]:
                    best = (rank, rest)
            assert best is not None
            self._kept[key] = best[1]
        return self._kept[key]


def _play(
    player: _Player,
    hand: _Hand,
    melds: int,
    wall: list[int],
    gives: list[bool],
    first: int,
    period: int,
) -> str:
    """Play one wall and return how I won: "self", "discard", or "" for no win.

    My draws are the wall tiles at positions `first`, `first + period`, and so
    on. The other positions are draws of the other players; `gives[position]`
    says whether that player would discard a tile I wait for.
    """
    for position, tile in enumerate(wall):
        mine = position >= first and (position - first) % period == 0
        now, useful = player.facts(hand, melds)
        if now == 1 and tile in useful:
            # The hand is ready and this tile completes it.
            if mine:
                return "self"
            if gives[position]:
                return "discard"
        elif mine and (tile in useful or now <= FULL_RULE_WITHIN):
            # Take the tile and discard by the L1 rule. Near a win that may
            # also be a swap that keeps more useful tiles open. Far from a
            # win only a tile that brings the hand closer is taken: trying
            # every swap there costs seconds and changes the result little.
            if suit(tile) != player.missing:
                hand = player.discard(
                    hand[:tile] + (hand[tile] + 1,) + hand[tile + 1 :], melds
                )
    return ""


def _draw_order(state: SeatState, kind: str) -> list[int]:
    """Return the seats in the order they draw after an action, one full round.

    After my discard or pung the other players draw first and I draw last.
    After a kong I draw a replacement at once. After a pass the draws go on
    behind the player who discarded.
    """
    game = state.game
    assert game is not None and state.me is not None
    seats = len(game["players"])
    playing = set(active_opponents(state)) | {state.me}
    if kind == "pass":
        after = game["turn"]
    elif kind.startswith("kong"):
        after = state.me - 1
    else:
        after = state.me
    return [
        (after + step) % seats
        for step in range(1, seats + 1)
        if (after + step) % seats in playing
    ]


def _start(
    state: SeatState, action: Action, player: _Player
) -> tuple[_Hand, int] | None:
    """Return (hand, declared melds) after an action, before my next draw.

    None for an action the estimate does not cover (a win, the exchange, the
    choice of the missing suit).
    """
    me = my_player(state)
    counts = count_tiles(me["hand"])
    melds = len(me["melds"])
    tile = action.tile
    if action.kind == "pass":
        return tuple(counts), melds
    if tile is None:
        return None
    if action.kind == "discard":
        counts[tile] -= 1
        return tuple(counts), melds
    if action.kind == "pung":
        # Two tiles leave the hand, then I must discard one.
        counts[tile] -= 2
        return player.discard(tuple(counts), melds + 1), melds + 1
    if action.kind in ("kong.exposed", "kong.concealed"):
        counts[tile] -= 3 if action.kind == "kong.exposed" else 4
        return tuple(counts), melds + 1
    if action.kind == "kong.added":
        counts[tile] -= 1
        return tuple(counts), melds
    return None


@dataclass(frozen=True)
class ChanceJob:
    """Everything one simulation needs, copied out of the state.

    The simulation runs in a worker thread while the game goes on, so it must
    not read the live `SeatState`.
    """

    me: int
    missing: int | None  # my missing suit
    unseen: tuple[int, ...]  # unseen copies of each tile, from my view
    wall_size: int
    missing_of: tuple[int | None, ...]  # every seat's missing suit
    # For each action id: my hand, my declared melds, the seats in draw order.
    starts: dict[str, tuple[_Hand, int, tuple[int, ...]]]
    seed: int


def chance_job(
    state: SeatState, actions: list[Action], seed: int | None = None
) -> ChanceJob:
    """Prepare the simulation for some actions of the current decision.

    Actions the estimate does not cover are left out. `seed` fixes the random
    walls; by default it comes from the number of events so far, so the same
    snapshot gives the same walls.
    """
    game = state.game
    assert game is not None and state.me is not None
    me = my_player(state)
    unseen = tuple(max(n, 0) for n in state.unseen)
    player = _Player(me["missing"], list(unseen))
    starts = {}
    for action in actions:
        start = _start(state, action, player)
        if start is not None:
            starts[action.id] = (*start, tuple(_draw_order(state, action.kind)))
    return ChanceJob(
        me=state.me,
        missing=me["missing"],
        unseen=unseen,
        wall_size=min(game["remaining"], sum(unseen)),
        missing_of=tuple(other["missing"] for other in game["players"]),
        starts=starts,
        seed=len(state.events) if seed is None else seed,
    )


def simulate(
    job: ChanceJob, trials: int = TRIALS, time_limit_s: float = TIME_LIMIT_S
) -> dict[str, Chance]:
    """Run the trials and return the estimated chance for each action id.

    Stops early when `time_limit_s` is over, but never before `MIN_TRIALS`
    trials. Each `Chance` says how many trials it is based on.
    """
    if not job.starts:
        return {}
    started = time.monotonic()
    player = _Player(job.missing, list(job.unseen))
    pool = [tile for tile in range(TILE_KINDS) for _ in range(job.unseen[tile])]
    rng = random.Random(job.seed)
    wins = {name: {"self": 0, "discard": 0, "": 0} for name in job.starts}
    done = 0
    while done < trials:
        if done >= MIN_TRIALS and time.monotonic() - started > time_limit_s:
            break
        wall = rng.sample(pool, job.wall_size)
        luck = [rng.random() < RIVAL_DISCARDS for _ in wall]
        for name, (hand, melds, order) in job.starts.items():
            period = len(order)
            # A player always discards a tile of their own missing suit.
            gives = [
                luck[position] or suit(tile) == job.missing_of[order[position % period]]
                for position, tile in enumerate(wall)
            ]
            first = order.index(job.me)
            wins[name][_play(player, hand, melds, wall, gives, first, period)] += 1
        done += 1
    return {
        name: Chance((won["self"] + won["discard"]) / done, won["self"] / done, done)
        for name, won in wins.items()
    }


def win_chances(
    state: SeatState,
    actions: list[Action],
    trials: int = TRIALS,
    seed: int | None = None,
    time_limit_s: float = TIME_LIMIT_S,
) -> dict[str, Chance]:
    """Return the estimated chance to win after each action, by action `id`."""
    return simulate(chance_job(state, actions, seed), trials, time_limit_s)
