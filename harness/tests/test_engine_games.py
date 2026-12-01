"""Whole hands against the server's rules engine: T2, T3, T4, T6, T7, T8, T11, T12, T13.

Two sources of games:

- Live: the real engine from the team repository plays new random hands, and
  every listed action is offered to it. Needs Node.js and the server code (see
  `tests/support.py`); skipped without them.
- Recorded: engine replies saved in `tests/data/games.jsonl.gz`. Always runs.
  Rebuild the file with `tools/make_fixtures.py` when the server changes.
"""

import gzip
import json
import random
import time
from collections import Counter

import pytest

from mahjong_harness.actions import legal_actions
from mahjong_harness.state import SeatState
from mahjong_harness.tools import discard_report
from tests.simulate import NAMES, EngineBridge, check_reply, play_hand
from tests.support import DATA_DIR, live_server_code_reason

LIVE_HANDS = 25
RECORDED_FILE = DATA_DIR / "games.jsonl.gz"


def recorded_hands() -> list[list[dict]]:
    """Return the recorded engine replies, one list for each hand."""
    hands: dict[int, list[dict]] = {}
    with gzip.open(RECORDED_FILE, "rt", encoding="utf-8") as file:
        for line in file:
            row = json.loads(line)
            hands.setdefault(row["hand"], []).append(row["reply"])
    return list(hands.values())


def test_live_hands_against_the_real_engine():
    reason = live_server_code_reason()
    if reason:
        pytest.skip(reason)
    rng = random.Random(20261128)
    stats: Counter = Counter()

    with EngineBridge() as bridge:
        for _ in range(LIVE_HANDS):
            play_hand(bridge, rng, stats)

    # The hands must have exercised the interesting cases.
    assert stats["probed"] > 5000
    assert stats["action.win"] > 10
    assert stats["action.pung"] > 10
    assert stats["event.payment"] > 20


def test_recorded_hands_pass_the_snapshot_checks():
    hands = recorded_hands()
    assert len(hands) >= 3
    stats: Counter = Counter()

    for replies in hands:
        states = [SeatState() for _ in NAMES]
        for reply in replies:
            check_reply(states, reply, stats)
        assert replies[-1]["finished"]
        for state in states:
            assert state.events[-1]["type"] == "finished"
            assert not state.gap

    assert stats["event.discard"] > 100
    assert stats["event.win"] > 0


def test_t8_tools_are_fast_enough():
    """`legal_actions()` plus `discard_report()` on every discard turn."""
    times = []
    for replies in recorded_hands():
        states = [SeatState() for _ in NAMES]
        for reply in replies:
            for seat, state in enumerate(states):
                state.update(reply["messages"][seat])
                if state.game is None or "discard" not in state.game["options"]:
                    continue
                start = time.perf_counter()
                legal_actions(state)
                discard_report(state)
                times.append(time.perf_counter() - start)

    assert len(times) > 100
    times.sort()
    p95 = times[int(len(times) * 0.95)]
    # The design target is 50 ms (docs/agent-tools.zh.md, T8).
    assert p95 < 0.050, f"p95 is {p95 * 1000:.1f} ms"


# Events that every seat sees in the same way. (A concealed kong is public
# too, but only its owner knows the tile.)
PUBLIC_EVENTS = ("discard", "pung", "kong", "addedKong", "concealedKong", "win")


def public_sequence(state: SeatState) -> list[tuple]:
    """Return what happened at the table, in order, as this seat rebuilt it."""
    sequence = []
    for event in state.events:
        if event["type"] in PUBLIC_EVENTS:
            tile = event.get("tile") if event["type"] == "discard" else None
            sequence.append((event["type"], event.get("seat"), tile))
    return sequence


def test_t12_every_seat_rebuilds_the_same_order_of_events():
    """T12 on the recorded hands: four separate views give one story.

    Each seat rebuilds the events from its own snapshots only. If the
    rebuilding were wrong, the four lists would not agree. The live test
    (`play_hand`) also compares the discards with the actions that the engine
    accepted, in order.
    """
    compared = 0
    for replies in recorded_hands():
        states = [SeatState() for _ in NAMES]
        for reply in replies:
            for seat, state in enumerate(states):
                state.update(reply["messages"][seat])
        sequences = [public_sequence(state) for state in states]
        assert all(sequence == sequences[0] for sequence in sequences[1:])
        compared += len(sequences[0])
    assert compared > 100


def test_t13_missed_snapshots_set_gap_and_keep_the_tile_counts_right():
    """T13 / H-AC13: a seat that misses snapshots (a dropped connection)."""
    rng = random.Random(13)
    jumps = 0
    for replies in recorded_hands():
        for seat in range(len(NAMES)):
            full, holed = SeatState(), SeatState()
            last_step: int | None = None
            for number, reply in enumerate(replies):
                message = reply["messages"][seat]
                full.update(message)
                game = message["room"]["game"]
                # Keep the first snapshot and the last; drop a third between.
                keep = number == 0 or game is None or rng.random() > 0.33
                if not keep:
                    continue
                holed.update(message)
                if game is None:
                    continue
                step = int(game["key"].rsplit("/", 1)[1])
                if last_step is not None and step - last_step > 1:
                    jumps += 1
                    assert holed.gap
                last_step = step
                # What can be read from the snapshot alone is still right.
                assert holed.seen == full.seen and holed.unseen == full.unseen
                assert legal_actions(holed).key == game["key"]
            assert holed.game is None and holed.events[-1]["type"] == "finished"
    assert jumps > 50
