"""How far a hand is from winning.

The basic number here is the **distance**: the smallest number of tiles the
player still has to draw before the hand is complete. A complete hand has
distance 0. A hand that waits for one tile (听牌) has distance 1.

The usual mahjong number, 向听数 (shanten), is `distance - 1`:

- -1: the hand is complete.
- 0: the hand is ready (听牌).
- 1: one useful draw away from ready. And so on.

Rules that matter here:

- Tiles of the missing suit can never be part of a winning hand, so they are
  ignored. A hand full of missing-suit tiles is far from winning, because every
  one of them has to be replaced.
- Declared melds (pungs and kongs) are finished sets. A hand with `melds`
  declared sets needs `4 - melds` more sets and one pair.
- The distance does not look at how many copies of a tile are still available.
  A hand can be "ready" on a tile whose four copies are all visible. The tools
  that report needed tiles add the unseen counts next to them.
"""

from __future__ import annotations

from collections.abc import Sequence
from functools import cache

from mahjong_harness.tiles import suit

# A way to group the tiles of one suit: (complete sets, pairs, other two-tile
# partial sets such as 4-5 or 4-6). Tiles outside the groups are "loose".
_Blocks = tuple[int, int, int]


def _keep_best(options: set[_Blocks]) -> frozenset[_Blocks]:
    """Drop every grouping that another grouping beats or equals in all three parts."""
    return frozenset(
        a
        for a in options
        if not any(
            b != a and b[0] >= a[0] and b[1] >= a[1] and b[2] >= a[2] for b in options
        )
    )


@cache
def _suit_blocks(counts: tuple[int, ...]) -> frozenset[_Blocks]:
    """Return the useful ways to group the tiles of one suit.

    `counts` has nine numbers: how many tiles of rank 1 to 9. The function
    looks at the lowest tile and tries everything it can be part of: a loose
    tile, a triplet, a pair, a sequence, or a two-tile partial sequence.
    The cache makes repeated hands cheap.
    """
    first = next((i for i, n in enumerate(counts) if n > 0), -1)
    if first < 0:
        return frozenset({(0, 0, 0)})
    found: set[_Blocks] = set()

    def take(used: dict[int, int], sets: int, pairs: int, partials: int) -> None:
        """Remove the tiles in `used`, group the rest, and record the totals."""
        rest = list(counts)
        for index, amount in used.items():
            rest[index] -= amount
        for s, p, d in _suit_blocks(tuple(rest)):
            found.add((s + sets, p + pairs, d + partials))

    take({first: 1}, 0, 0, 0)  # leave it loose
    if counts[first] >= 3:
        take({first: 3}, 1, 0, 0)  # triplet
    if counts[first] >= 2:
        take({first: 2}, 0, 1, 0)  # pair
    if first <= 6 and counts[first + 1] and counts[first + 2]:
        take({first: 1, first + 1: 1, first + 2: 1}, 1, 0, 0)  # sequence
    if first <= 7 and counts[first + 1]:
        take({first: 1, first + 1: 1}, 0, 0, 1)  # two neighbours, such as 4-5
    if first <= 6 and counts[first + 2]:
        take({first: 1, first + 2: 1}, 0, 0, 1)  # a gap, such as 4-6
    return _keep_best(found)


def _cost(sets: int, pairs: int, partials: int, loose: int, need: int) -> int:
    """Return the draws needed for `need` sets and one pair, given one grouping.

    Prices, in draws: a finished set 0, a two-tile partial set 1, a set grown
    from one loose tile 2, a set from nothing 3. The pair: an existing pair 0,
    from one loose tile 1, from nothing 2.
    """
    best = 99
    for use_pair in (False, True) if pairs else (False,):
        used_sets = min(sets, need)
        spare = loose + 3 * (sets - used_sets)
        open_slots = need - used_sets
        two_tile = pairs - use_pair + partials
        used_two_tile = min(two_tile, open_slots)
        # Partial sets that did not fit are just loose tiles again.
        spare += 2 * (two_tile - used_two_tile)
        open_slots -= used_two_tile
        seeded = min(open_slots, spare)
        cost = used_two_tile + 2 * seeded + 3 * (open_slots - seeded)
        spare -= seeded
        if not use_pair:
            cost += 1 if spare > 0 else 2
        best = min(best, cost)
    return best


def _live_suits(missing: int | None, only_suit: int | None) -> list[int]:
    """Return the suits whose tiles may be used."""
    if only_suit is not None:
        return [] if only_suit == missing else [only_suit]
    return [s for s in range(3) if s != missing]


def standard_distance(
    counts: Sequence[int],
    melds: int,
    missing: int | None,
    only_suit: int | None = None,
) -> int:
    """Return the draws needed to reach four sets and a pair.

    `counts` is the 27-number count of the concealed hand. `melds` is the
    number of declared sets. With `only_suit`, tiles of the other suits are
    ignored too, which gives the distance to a one-suit hand.
    """
    parts = []
    for live in _live_suits(missing, only_suit):
        suit_counts = tuple(counts[9 * live : 9 * live + 9])
        parts.append((_suit_blocks(suit_counts), sum(suit_counts)))
    return _cheapest(tuple(parts), 4 - melds)


@cache
def _cheapest(parts: tuple[tuple[frozenset[_Blocks], int], ...], need: int) -> int:
    """Return the fewest draws for `need` sets and a pair over several suits.

    Each part is one suit: its useful groupings and its number of tiles. Many
    different hands share the same parts, so the cache answers most calls;
    the win-chance simulation asks hundreds of thousands of times.
    """
    # Each entry: (sets, pairs, partials, loose tiles) over the suits so far.
    combined: set[tuple[int, int, int, int]] = {(0, 0, 0, 0)}
    for blocks, total in parts:
        merged = set()
        for s, p, d in blocks:
            loose = total - 3 * s - 2 * p - 2 * d
            for cs, cp, cd, cl in combined:
                merged.add((cs + s, cp + p, cd + d, cl + loose))
        combined = merged
    return min(_cost(s, p, d, loose, need) for s, p, d, loose in combined)


def pairs_distance(
    counts: Sequence[int],
    melds: int,
    missing: int | None,
    only_suit: int | None = None,
) -> int | None:
    """Return the draws needed to reach seven pairs, or None with declared melds.

    Four of a kind counts as two pairs, as in the server's `evaluate()`.
    """
    if melds:
        return None
    pairs = singles = 0
    for live in _live_suits(missing, only_suit):
        for n in counts[9 * live : 9 * live + 9]:
            pairs += n // 2
            singles += n % 2
    need = 7 - min(pairs, 7)
    # Each missing pair costs one draw if a single tile is there to be paired,
    # and two draws otherwise.
    return need + max(0, need - singles)


def triplets_distance(counts: Sequence[int], melds: int, missing: int | None) -> int:
    """Return the draws needed to reach all triplets and one pair (对对胡)."""
    need = 4 - melds
    live = sorted(
        (min(n, 3) for tile, n in enumerate(counts) if n > 0 and suit(tile) != missing),
        reverse=True,
    )

    def triplet_cost(kinds: list[int]) -> int:
        """Cost of `need` triplets from the best of `kinds`."""
        top = kinds[:need]
        return sum(3 - n for n in top) + 3 * (need - len(top))

    # The pair comes from nothing, or from one of the tile kinds in the hand.
    best = 2 + triplet_cost(live)
    for index, n in enumerate(live):
        others = live[:index] + live[index + 1 :]
        best = min(best, 2 - min(n, 2) + triplet_cost(others))
    return best


def distance(counts: Sequence[int], melds: int, missing: int | None) -> int:
    """Return the draws needed to win by the nearer of the two basic shapes."""
    best = standard_distance(counts, melds, missing)
    seven = pairs_distance(counts, melds, missing)
    return best if seven is None else min(best, seven)


def shanten(counts: Sequence[int], melds: int, missing: int | None) -> int:
    """Return the 向听数: -1 complete, 0 ready, 1 one step from ready, and so on."""
    return distance(counts, melds, missing) - 1
