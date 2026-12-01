"""Tile helpers.

A tile is the server's integer 0–26 (decision D-11):

- 0–8 are 万 (characters), 9–17 are 条 (bamboo), 18–26 are 筒 (circles).
- Inside one suit the tiles go from rank 1 to rank 9.

Example: 13 is 五条 (suit 1, rank 5).

Prompts for the LLM use the Chinese names. Messages to the server always use
the integers.
"""

from collections.abc import Iterable

# Number of different tile faces, and copies of each face in the wall.
TILE_KINDS = 27
COPIES = 4

SUIT_NAMES = ("万", "条", "筒")
RANK_NAMES = ("一", "二", "三", "四", "五", "六", "七", "八", "九")


def suit(tile: int) -> int:
    """Return the suit of a tile: 0 for 万, 1 for 条, 2 for 筒."""
    return tile // 9


def rank(tile: int) -> int:
    """Return the rank of a tile, from 1 to 9."""
    return tile % 9 + 1


def tile_name(tile: int) -> str:
    """Return the Chinese name of a tile, for example 13 -> "五条"."""
    return RANK_NAMES[tile % 9] + SUIT_NAMES[tile // 9]


def tiles_text(tiles: Iterable[int]) -> str:
    """Return the Chinese names of several tiles, in order, with spaces."""
    return " ".join(tile_name(tile) for tile in sorted(tiles))


def count_tiles(tiles: Iterable[int]) -> list[int]:
    """Return a list of 27 numbers: how many copies of each tile are present."""
    counts = [0] * TILE_KINDS
    for tile in tiles:
        counts[tile] += 1
    return counts
