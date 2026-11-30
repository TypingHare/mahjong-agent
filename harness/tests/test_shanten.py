"""Tests for the distance to a winning hand (includes T5)."""

import random

import pytest

from mahjong_harness.scoring import _standard
from mahjong_harness.shanten import (
    distance,
    pairs_distance,
    shanten,
    standard_distance,
    triplets_distance,
)
from mahjong_harness.tiles import count_tiles, suit

# Tiles: 万 0–8, 条 9–17, 筒 18–26.
WAN, TIAO, TONG = 0, 1, 2


def random_hand(rng: random.Random, size: int, missing: int | None) -> list[int]:
    """Return a random hand with at most four copies of each tile.

    Most tiles come from the two live suits, so the hands are not hopeless.
    """
    wall = [tile for tile in range(27) for _ in range(4)]
    live = [tile for tile in wall if suit(tile) != missing]
    rng.shuffle(wall)
    rng.shuffle(live)
    dead = rng.choice([0, 0, 0, 1, 2])
    hand = live[: size - dead]
    pool = (
        [tile for tile in wall if suit(tile) == missing] if missing is not None else []
    )
    hand += pool[:dead]
    return (hand + live[size:])[:size]


def near_win_hand(rng: random.Random, sets: int) -> list[int]:
    """Return `sets` sets and a pair in 万 and 条, with zero to two tiles changed."""
    while True:
        hand: list[int] = []
        for _ in range(sets):
            base = 9 * rng.choice([WAN, TIAO])
            if rng.random() < 0.4:
                hand += [base + rng.randrange(9)] * 3
            else:
                start = rng.randrange(7)
                hand += [base + start, base + start + 1, base + start + 2]
        hand += [9 * rng.choice([WAN, TIAO]) + rng.randrange(9)] * 2
        for _ in range(rng.choice([0, 1, 2])):
            hand[rng.randrange(len(hand))] = rng.randrange(27)
        if max(count_tiles(hand)) <= 4:
            return hand


def test_known_hands():
    # 123 456 789 万, 234 条, 55 条: complete.
    complete = [0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 12, 13, 13]
    assert shanten(count_tiles(complete), 0, TONG) == -1
    # Remove one 五条: ready, waiting for 五条.
    assert shanten(count_tiles(complete[:-1]), 0, TONG) == 0
    # Seven pairs.
    pairs = [0, 0, 2, 2, 4, 4, 6, 6, 9, 9, 11, 11, 13, 13]
    assert pairs_distance(count_tiles(pairs), 0, TONG) == 0
    assert pairs_distance(count_tiles(pairs[:-1]), 0, TONG) == 1
    # Four of a kind is two pairs for seven pairs.
    dragon = [0, 0, 0, 0, 4, 4, 6, 6, 9, 9, 11, 11, 13, 13]
    assert pairs_distance(count_tiles(dragon), 0, TONG) == 0
    # Seven pairs is impossible after a meld.
    assert pairs_distance(count_tiles(pairs[:11]), 1, TONG) is None


def test_missing_suit_tile_cannot_be_the_pair():
    # Four sets and one 筒 while missing 筒. The usual formula calls this
    # "ready", but the 筒 can never become the pair. The player has to draw a
    # tile, discard the 筒, and only then waits. So it is one step from ready.
    hand = [0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 12, 20]
    assert shanten(count_tiles(hand), 0, TONG) == 1
    # The same shape with a live loose tile is ready.
    hand[-1] = 16
    assert shanten(count_tiles(hand), 0, TONG) == 0


def test_melds_reduce_the_sets_needed():
    # Two declared sets. Concealed: 123 万, 456 条, 9 万 9 万: complete.
    hand = [0, 1, 2, 12, 13, 14, 8, 8]
    assert shanten(count_tiles(hand), 2, TONG) == -1
    assert shanten(count_tiles(hand[:-1]), 2, TONG) == 0


def test_triplets_distance():
    # 111 333 555 万, 77 条, 99 条: needs one more 七条 or 九条.
    hand = [0, 0, 0, 2, 2, 2, 4, 4, 4, 15, 15, 17, 17]
    assert triplets_distance(count_tiles(hand), 0, TONG) == 1
    # A sequence hand is far from all triplets.
    sequences = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 13]
    assert triplets_distance(count_tiles(sequences), 0, TONG) == 9


def test_one_suit_distance():
    # Nine 万 tiles in three sequences, and four 条 tiles.
    hand = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 13]
    counts = count_tiles(hand)
    assert standard_distance(counts, 0, TONG) == 1
    # For a pure 万 hand the four 条 tiles are useless: one set from nothing (3
    # draws) and a pair from nothing (2 draws).
    assert standard_distance(counts, 0, TONG, only_suit=WAN) == 5
    # A pure hand in the missing suit is as far as a hand can be.
    assert standard_distance(counts, 0, TONG, only_suit=TONG) == 14


def test_t5_same_hand_gives_the_same_number():
    rng = random.Random(5)
    for _ in range(300):
        missing = rng.randrange(3)
        hand = random_hand(rng, rng.choice([13, 14]), missing)
        counts = count_tiles(hand)
        first = shanten(counts, 0, missing)
        shuffled = hand[:]
        rng.shuffle(shuffled)
        assert shanten(count_tiles(shuffled), 0, missing) == first


def test_t5_missing_suit_tiles_never_count():
    rng = random.Random(55)
    for _ in range(300):
        missing = rng.randrange(3)
        hand = random_hand(rng, 13, missing)
        without = [tile for tile in hand if suit(tile) != missing]
        assert distance(count_tiles(hand), 0, missing) == distance(
            count_tiles(without), 0, missing
        )


def test_complete_means_the_server_shape_check_agrees():
    rng = random.Random(7)
    complete = 0
    for _ in range(2000):
        sets = rng.choice([4, 3, 2, 1])
        hand = near_win_hand(rng, sets)
        counts = count_tiles(hand)
        melds = 4 - sets
        has_dead_tile = any(suit(tile) == TONG for tile in hand)
        expected = not has_dead_tile and _standard(counts)
        assert (standard_distance(counts, melds, TONG) == 0) == expected
        complete += expected
    assert complete > 50


@pytest.mark.parametrize("sets", [4, 3, 2])
def test_one_draw_changes_the_distance_by_at_most_one(sets):
    rng = random.Random(11 + sets)
    melds = 4 - sets
    for _ in range(150):
        hand = near_win_hand(rng, sets)[:-1]  # the size before a draw
        missing = TONG
        for measure in (standard_distance, pairs_distance, triplets_distance):
            now = measure(count_tiles(hand), melds, missing)
            if now is None:
                continue
            after = [
                measure(count_tiles(hand + [tile]), melds, missing)
                for tile in range(18)
            ]
            # No draw helps by more than one step, and none makes it worse.
            assert all(now - 1 <= value <= now for value in after)
            # Unless the hand is complete, some draw helps.
            if now > 0:
                assert min(after) == now - 1
            # Removing a tile never brings the hand closer.
            for index in range(len(hand)):
                smaller = hand[:index] + hand[index + 1 :]
                value = measure(count_tiles(smaller), melds, missing)
                assert now <= value <= now + 1


def test_small_distances_match_a_brute_force_search():
    """Check distances 1 and 2 by trying every tile with the server's shape test."""
    rng = random.Random(13)
    live = list(range(18))
    seen = {1: 0, 2: 0}
    for _ in range(120):
        hand = near_win_hand(rng, 4)[:-1]
        hand = [tile for tile in hand if suit(tile) != TONG]
        while len(hand) < 13:
            hand.append(rng.randrange(18))
        counts = count_tiles(hand)

        one = any(_standard(count_tiles(hand + [a])) for a in live)
        two = one or any(
            _standard(count_tiles(hand[:i] + hand[i + 1 :] + [a, b]))
            for i in range(len(hand))
            for a in live
            for b in live[a:]
        )
        got = standard_distance(counts, 0, TONG)
        expected = 1 if one else 2 if two else None
        if expected is None:
            assert got >= 3
        else:
            assert got == expected
            seen[expected] += 1
    assert seen[1] > 5 and seen[2] > 5
