"""The adaptation evaluation: does the adaptive strength follow (D-45, H-AC31).

The report is tested on hands written by hand. Two short tests play real
hands between bots on the server's engine; nothing here costs money.
"""

from typing import Any

import pytest

from mahjong_harness.adaptation import (
    DEFAULT_PHASES,
    compare_places,
    play_runs,
    schedule,
    summarize,
)
from mahjong_harness.strength import LADDER


def hand(
    number: int, person: str, agents: str, rank: float = 2.5, run: int = 0
) -> dict[str, Any]:
    """One hand of a run with phases of four hands."""
    return {
        "run": run,
        "hand": number,
        "phase": number // 4,
        "person_tier": person,
        "agent_tier": agents,
        "rank": rank,
        "score": 0,
        "won": False,
    }


def test_the_default_schedule_changes_one_tier_at_a_time():
    places = [LADDER.index(tier) for tier in DEFAULT_PHASES]
    steps = [after - before for before, after in zip(places, places[1:], strict=False)]
    # Down twice, then up twice: every change between neighbours happens once.
    assert steps == [-1, -1, 1, 1]
    assert schedule(["top", "senior"], 3) == ["top"] * 3 + ["senior"] * 3


def test_a_schedule_refuses_what_makes_no_sense():
    with pytest.raises(ValueError):
        schedule(["top", "master"], 10)
    with pytest.raises(ValueError):
        schedule([], 10)
    with pytest.raises(ValueError):
        schedule(["top"], 0)


def test_h_ac31_the_report_counts_how_fast_the_agents_followed():
    hands = [
        # Phase 0: the agents start at senior and reach top in the third hand.
        hand(0, "top", "senior"),
        hand(1, "top", "senior"),
        hand(2, "top", "top"),
        hand(3, "top", "top"),
        # Phase 1: the stand-in drops to senior; the agents follow after two.
        hand(4, "senior", "top"),
        hand(5, "senior", "top"),
        hand(6, "senior", "senior"),
        hand(7, "senior", "senior"),
        # Phase 2: the stand-in drops to novice; the agents never follow.
        hand(8, "novice", "senior"),
        hand(9, "novice", "senior"),
        hand(10, "novice", "senior"),
        hand(11, "novice", "senior"),
    ]

    report = summarize(hands, settle=2)

    # The start is not a change of the stand-in. Two changes, one followed.
    assert report["changes"] == 2 and report["followed"] == 0.5
    assert report["follow_kinds"]["top->senior"]["delays"] == [2]
    assert report["follow_kinds"]["senior->novice"]["missed"] == 1
    assert report["follow_median"] == 2
    assert report["first_follow_median"] == 2
    assert report["verdicts"]["followed"] is False
    assert report["verdicts"]["follow_median"] is True


def test_the_agents_being_there_already_counts_as_followed_at_once():
    hands = [hand(index, "top", "senior") for index in range(4)]
    hands += [hand(index, "senior", "senior") for index in range(4, 8)]

    report = summarize(hands, settle=2)

    assert report["follow_kinds"]["top->senior"]["delays"] == [0]
    assert report["followed"] == 1.0


def test_the_place_is_taken_after_the_first_hands_of_a_phase():
    hands = []
    for run in range(2):
        # The first two hands of the phase are bad for the stand-in, the two
        # after them are even. Only the later two count.
        hands += [hand(0, "top", "senior", 4.0, run), hand(1, "top", "top", 4.0, run)]
        hands += [hand(2, "top", "top", 2.0, run), hand(3, "top", "top", 3.0, run)]

    report = summarize(hands, settle=2)

    (phase,) = report["phases"]
    assert phase["person_tier"] == "top" and phase["place"] == 2.5
    assert phase["by_run"] == [2.5, 2.5] and phase["matched"] == 1.0
    assert report["verdicts"]["even_place"] is True


def test_moves_away_from_the_stand_ins_tier_are_counted_apart():
    hands = [
        hand(0, "top", "senior"),
        hand(1, "top", "top"),  # a move toward the stand-in
        hand(2, "top", "senior"),  # a move away from it: luck
        hand(3, "top", "top"),  # and back
    ]

    report = summarize(hands, settle=2)

    assert report["moves_per_100"] == 75.0
    assert report["left_per_100"] == 25.0


def test_the_control_is_compared_by_the_distance_from_an_even_table():
    def runs(place: float) -> list[dict[str, Any]]:
        return [
            hand(index, "novice", "senior", place, run)
            for run in range(3)
            for index in range(4)
        ]

    # Adaptive: the stand-in's place is 2.6. Fixed tier: 3.1.
    rows = compare_places(summarize(runs(2.6), settle=2), summarize(runs(3.1), 2))

    (row,) = rows
    assert row["adaptive"] == pytest.approx(2.6) and row["control"] == pytest.approx(
        3.1
    )
    # 0.1 from an even table instead of 0.6: the adaptive agents are nearer.
    assert row["closer"] == pytest.approx(-0.5)


def test_h_ac31_a_real_run_is_the_same_every_time_and_the_control_never_moves():
    options = {"phases": ["top", "novice"], "phase_hands": 3, "seed": 5}

    first = play_runs([0], **options)
    again = play_runs([0], **options)
    control = play_runs([0], adaptive=False, **options)

    assert first == again
    assert [row["person_tier"] for row in first] == ["top"] * 3 + ["novice"] * 3
    assert [row["phase"] for row in first] == [0, 0, 0, 1, 1, 1]
    assert all(1.0 <= row["rank"] <= 4.0 for row in first)
    # Six hands are fewer than the ten the rule needs: nobody has moved yet.
    assert {row["agent_tier"] for row in first} == {"senior"}
    assert {row["agent_tier"] for row in control} == {"senior"}


def test_a_short_window_lets_the_agents_move_in_a_real_run():
    hands = play_runs([0], ["novice"], 12, seed=5, start="top", window=2)

    # With a window of two hands, twelve hands against a novice are enough
    # for the agents to leave the top tier at least once.
    assert {row["agent_tier"] for row in hands} != {"top"}
    assert hands[0]["agent_tier"] == "top"
