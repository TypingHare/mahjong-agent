"""Win check and scoring: a Python port of the server's `game/lib/scoring.js`.

The server is the source of truth (decision D-12). This file must give the same
answer as the server's `evaluate()` for every hand. The differential test T14
(`tests/test_scoring_differential.py`) compares the two on random hands. Run it
again after every change here or in the server's `game/lib/`.

Ported from the team repository at commit 9340dfa (2026-11-28). The code keeps
the server's structure and names on purpose, so the two files can be read side
by side.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any

from mahjong_harness.tiles import TILE_KINDS, count_tiles, suit

# Win events that add one doubling ("extra") to the score.
EXTRA_EVENTS = ("replacement", "afterKong", "rob")


def _is_terminal(tile: int) -> bool:
    """Return True for rank 1 and rank 9 tiles."""
    return tile % 9 in (0, 8)


def _sets(counts: list[int], terminals: bool) -> bool:
    """Return True if the tiles in `counts` split fully into triplets and sequences.

    With `terminals` set, every set must contain a rank 1 or rank 9 tile: a
    triplet of terminals, or the sequence 1-2-3 or 7-8-9.
    """
    tile = next((i for i, n in enumerate(counts) if n > 0), -1)
    if tile < 0:
        return True
    if counts[tile] >= 3 and (not terminals or _is_terminal(tile)):
        counts[tile] -= 3
        ok = _sets(counts, terminals)
        counts[tile] += 3
        if ok:
            return True
    if (
        tile % 9 < 7
        and counts[tile + 1]
        and counts[tile + 2]
        and (not terminals or tile % 9 in (0, 6))
    ):
        rest = counts[:]
        for i in range(tile, tile + 3):
            rest[i] -= 1
        return _sets(rest, terminals)
    return False


def _standard(counts: list[int], terminals: bool = False) -> bool:
    """Return True if the tiles form one pair plus sets (the standard shape)."""
    for tile in range(TILE_KINDS):
        if counts[tile] < 2 or (terminals and not _is_terminal(tile)):
            continue
        rest = counts[:]
        rest[tile] -= 2
        if _sets(rest, terminals):
            return True
    return False


def evaluate(
    player: Mapping[str, Any], hand: Sequence[int], event: str | None = None
) -> dict[str, Any] | None:
    """Score a complete hand. Return None when the hand is not a legal win.

    `player` needs two fields, spelled as in the server's snapshot:

    - `melds`: the declared sets, each with `size` (3 or 4) and `tile`.
    - `missing`: the missing suit (0, 1, 2) or None.

    `hand` is the concealed hand including the winning tile. `event` is the
    server's win event name (`self`, `discard`, `replacement`, `afterKong`,
    `rob`, `heaven`, `earth`), or None to score the structure alone.

    The result has the server's fields: `pattern`, `base`, `roots`, `event`,
    `extra`, and `amount`, where `amount = base * 2 ** (roots + extra)`.
    """
    melds = player["melds"]
    missing = player["missing"]
    if len(hand) != 14 - 3 * len(melds):
        return None
    full = list(hand)
    for meld in melds:
        full.extend([meld["tile"]] * meld["size"])
    if any(suit(tile) == missing for tile in full):
        return None
    totals = count_tiles(full)
    if any(n > 4 for n in totals):
        return None
    counts = count_tiles(hand)
    pairs = len(hand) == 14 and all(n % 2 == 0 for n in counts)
    if not pairs and not _standard(counts):
        return None

    pure = all(suit(tile) == suit(full[0]) for tile in full)
    roots = sum(1 for n in totals if n == 4)
    triplets = sum(1 for n in counts if n == 2) == 1 and all(
        n in (0, 2, 3) for n in counts
    )
    ends = all(_is_terminal(meld["tile"]) for meld in melds) and _standard(counts, True)

    # The patterns are alternatives. Each entry is (pattern, base, roots).
    candidates: list[tuple[str, int, int]] = []

    def add(ok: Any, pattern: str, base: int, deduct: int = 0) -> None:
        if ok:
            candidates.append((pattern, base, roots - deduct))

    add(True, "ordinary", 1)
    add(triplets, "triplets", 2)
    add(pure, "pure", 4)
    add(ends, "terminals", 4)
    add(pairs, "pairs", 4)
    add(pure and triplets, "pureTriplets", 8)
    add(triplets and all(tile % 9 in (1, 4, 7) for tile in full), "258", 8)
    add(pairs and roots, "dragon", 16, 1)
    add(pure and pairs, "purePairs", 16)
    add(pure and ends, "pureTerminals", 16)
    add(pure and pairs and roots, "pureDragon", 32, 1)
    add(event in ("heaven", "earth"), str(event), 32)

    # Highest base first, then most roots. On a tie the earlier entry wins,
    # which is what the server's stable sort does. `max` returns the first
    # largest item, so the order of the `add` calls above matters.
    pattern, base, best_roots = max(candidates, key=lambda c: (c[1], c[2]))
    extra = 1 if event in EXTRA_EVENTS else 0
    return {
        "pattern": pattern,
        "base": base,
        "roots": best_roots,
        "event": event,
        "extra": extra,
        "amount": base * 2 ** (best_roots + extra),
    }
