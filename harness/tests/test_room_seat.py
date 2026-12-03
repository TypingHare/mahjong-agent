"""Tests for an AI seat in a room with people (decisions D-40 and D-45, H-AC29).

The adaptive strength, the daily money limit shared by all room agents, and
the seat's use of the room's `ai` field.
"""

import random
from pathlib import Path
from typing import Any

import pytest

from mahjong_harness.harness import Choice
from mahjong_harness.room_seat import (
    DAILY_BUDGET_REASON,
    DailyBudget,
    RoomSeat,
    people_ranks,
)
from mahjong_harness.run_control import RunControl
from mahjong_harness.strength import (
    ADAPTIVE_WINDOW,
    LADDER,
    RANK_BANDS,
    RANK_EVEN,
    AdaptiveStrength,
    StrengthDecider,
    forced_rate,
    hand_ranks,
)
from mahjong_harness.table_talk import TableTalk


class FakeDecider:
    source = "llm"
    name = "fake"

    async def decide(self, state: Any, legal: Any) -> Choice:
        return Choice(legal.actions[0].id, {})


def feed(adaptive: AdaptiveStrength, places: list[float]) -> str:
    """Give the controller hands of one person, one place each."""
    for place in places:
        adaptive.after_hand([place])
    return adaptive.tier


def test_h_ac29_the_tier_moves_after_ten_hands_in_which_the_person_placed_badly():
    adaptive = AdaptiveStrength()
    assert adaptive.tier == "senior" and ADAPTIVE_WINDOW == 10
    # Nine hands in the last place: nothing yet. The tenth: one tier weaker.
    assert feed(adaptive, [4.0] * 9) == "senior"
    assert adaptive.after_hand([4.0]) == "novice"
    # The count starts again after a change, and the ladder has an end.
    assert feed(adaptive, [4.0] * 9) == "novice"
    assert adaptive.after_hand([4.0]) == "novice"
    # Ten hands in the first place: one tier stronger, and ten more: again.
    assert feed(adaptive, [1.0] * 9) == "novice"
    assert adaptive.after_hand([1.0]) == "senior"
    assert feed(adaptive, [1.0] * 10) == "top"
    assert feed(adaptive, [1.0] * 10) == "top"


def test_the_lines_for_one_person_are_a_mean_place_of_2_and_of_3():
    # A mean of exactly 3.0 is on the line: weaker.
    assert feed(AdaptiveStrength(), [3.0] * 10) == "novice"
    # 2.9 is inside: no change.
    assert feed(AdaptiveStrength(), [3.0] * 9 + [2.0]) == "senior"
    # The same on the other side: 2.0 moves, 2.1 does not.
    assert feed(AdaptiveStrength(), [2.0] * 10) == "top"
    assert feed(AdaptiveStrength(), [2.0] * 9 + [3.0]) == "senior"


def test_a_person_who_wins_some_and_loses_some_leaves_the_tier_alone():
    adaptive = AdaptiveStrength()
    assert feed(adaptive, [1.0, 4.0, 2.0, 3.0] * 10) == "senior"


def test_the_rule_looks_at_the_last_ten_hands_only():
    adaptive = AdaptiveStrength()
    assert feed(adaptive, [2.5] * 10) == "senior"
    # Three bad hands make the mean of the last ten 2.95: not yet.
    assert feed(adaptive, [4.0] * 3) == "senior"
    # The fourth makes it 3.1.
    assert adaptive.after_hand([4.0]) == "novice"


def test_several_people_count_by_their_mean_and_a_smaller_band():
    assert set(RANK_BANDS) == {1, 2, 3} and RANK_EVEN == 2.5
    # Two people in the places 3 and 2.6: a mean of 2.8, over their line.
    two = AdaptiveStrength()
    for _ in range(10):
        two.after_hand([3.0, 2.6])
    assert two.tier == "novice"
    # One person with a mean of 2.8 is inside the lines of one person.
    assert feed(AdaptiveStrength(), [2.8] * 10) == "senior"
    # Three people in the places 2, 3 and 3: the one agent was first every
    # time. Its own mean place is 1.0, so it plays weaker.
    three = AdaptiveStrength()
    for _ in range(10):
        three.after_hand([2.0, 3.0, 3.0])
    assert three.tier == "novice"
    # Three people who leave the agent a mean place of 2.5: no change.
    even = AdaptiveStrength()
    for _ in range(10):
        even.after_hand([2.5, 2.5, 2.5])
    assert even.tier == "senior"


def test_a_new_number_of_people_starts_the_count_again():
    adaptive = AdaptiveStrength()
    feed(adaptive, [4.0] * 9)
    # A second person sits down: the nine hands no longer count.
    assert adaptive.after_hand([4.0, 3.0]) == "senior"
    for _ in range(8):
        adaptive.after_hand([4.0, 3.0])
    assert adaptive.tier == "senior"
    assert adaptive.after_hand([4.0, 3.0]) == "novice"


def test_no_person_at_the_table_changes_nothing():
    adaptive = AdaptiveStrength()
    feed(adaptive, [4.0] * 9)
    # A hand without people (or without an AI seat) is not counted at all.
    assert adaptive.after_hand([]) == "senior"
    assert adaptive.after_hand([1.0, 2.0, 3.0, 4.0]) == "senior"
    assert adaptive.after_hand([4.0]) == "novice"


def test_the_controller_refuses_settings_that_make_no_sense():
    with pytest.raises(ValueError):
        AdaptiveStrength(start="master")
    with pytest.raises(ValueError):
        AdaptiveStrength(window=0)
    with pytest.raises(ValueError):
        AdaptiveStrength(bands={1: 0.0})


def test_places_in_a_hand_and_shared_places():
    assert hand_ranks([5, -3, -6, 4]) == [1.0, 3.0, 4.0, 2.0]
    # Two seats with the same score share the places 2 and 3.
    assert hand_ranks([0, 0, 3, -3]) == [2.5, 2.5, 1.0, 4.0]
    assert sum(hand_ranks([0, 0, 0, 0])) == 10.0


def test_a_new_tier_changes_the_share_of_forced_steps():
    switch = StrengthDecider(FakeDecider(), "top", random.Random(1), own_error=0.13)
    assert switch.rate == 0.0 and switch.name == "fake@top"
    switch.set_tier("novice")
    assert switch.rate == pytest.approx(forced_rate("novice", 0.13))
    assert switch.name == "fake@novice"
    with pytest.raises(ValueError):
        switch.set_tier("master")
    assert LADDER == ("novice", "senior", "top")


def test_people_ranks_leave_out_the_ai_seats():
    last = {"players": ["amy", "Ebony-1", "Agent-1", "bo"], "scores": [5, -3, -6, 4]}
    # The places are among all four seats: amy was first and bo second.
    assert people_ranks(last, {"Ebony-1", "Agent-1"}) == [1.0, 2.0]
    assert people_ranks(last, set()) == [1.0, 3.0, 4.0, 2.0]
    assert people_ranks(None, {"Ebony-1"}) == []
    # A record that is not complete is not used.
    assert people_ranks({"players": ["amy"], "scores": []}, set()) == []


def test_the_daily_budget_adds_up_every_process_and_starts_again_each_day(
    tmp_path: Path,
):
    day = ["2026-12-02"]
    first = DailyBudget(tmp_path, 1.0, "Agent-1-100", today=lambda: day[0])
    second = DailyBudget(tmp_path, 1.0, "Agent-2-200", today=lambda: day[0])
    first.record(0.4)
    second.record(0.3)
    assert first.total() == pytest.approx(0.7) and not second.used_up
    # A process reports its own total again and again: it replaces its part.
    first.record(0.8)
    assert second.total() == pytest.approx(1.1) and second.used_up
    # The next day counts from zero, also for a process that kept running.
    day[0] = "2026-12-03"
    assert first.total() == 0.0 and not first.used_up
    first.record(0.9)
    assert first.total() == pytest.approx(0.1)
    with pytest.raises(ValueError):
        DailyBudget(tmp_path, -1.0, "x")


class _NoHarness:
    counts: dict[str, int] = {}


def room_with(last: dict[str, Any] | None, ai: dict[str, str]) -> dict[str, Any]:
    return {"type": "state", "room": {"id": 1234, "ai": ai, "last": last, "game": None}}


def test_h_ac29_a_room_seat_adapts_between_hands_and_spares_its_peers(tmp_path: Path):
    switch = StrengthDecider(FakeDecider(), "senior", random.Random(1))
    lines: list[str] = []
    seat = RoomSeat(
        _NoHarness(),  # type: ignore[arg-type]
        "Agent-1",
        room_id=1234,
        seat=1,
        report=lines.append,
        talk=TableTalk("Agent-1"),
        switch=switch,
        adaptive=AdaptiveStrength(),
    )
    assert not seat.done  # a room seat has no number of hands to play
    ai = {"Agent-1": "agent", "Ebony-1": "ebony", "Ebony-2": "ebony"}
    lost = {
        "players": ["amy", "Agent-1", "Ebony-1", "Ebony-2"],
        "scores": [-6, 4, 2, 0],
    }
    for hand in range(ADAPTIVE_WINDOW):
        assert switch.tier == "senior", hand
        state = room_with(lost, ai)
        seat.before_state(state)
        seat.after_hand(state["room"])
    # The person was last in ten hands: the agent plays one tier weaker.
    assert switch.tier == "novice"
    assert lines == ["Agent-1: strength senior -> novice"]
    # The other AI players are peers: the agent does not answer their lines.
    assert seat.talk is not None and seat.talk.peers == {"Ebony-1", "Ebony-2"}


def test_the_llm_goes_off_when_the_day_is_spent_and_on_again_the_next_day(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
):
    day = ["2026-12-02"]
    control = RunControl(1.0, 20.0)
    budget = DailyBudget(tmp_path, 0.5, "Agent-1-100", today=lambda: day[0])
    # Another seat's process already spent most of the day's money.
    DailyBudget(tmp_path, 0.5, "Agent-2-200", today=lambda: day[0]).record(0.45)
    seat = RoomSeat(
        _NoHarness(),  # type: ignore[arg-type]
        "Agent-1",
        room_id=1234,
        control=control,
        budget=budget,
    )
    assert control.llm_allowed
    control.batch_spent = 0.06
    seat.after_hand(None)
    assert control.stopped == DAILY_BUDGET_REASON and not control.llm_allowed
    assert "turned off" in capsys.readouterr().err
    # Still the same day: it stays off.
    seat.after_hand(None)
    assert control.stopped == DAILY_BUDGET_REASON
    # A new day: on again.
    day[0] = "2026-12-03"
    seat.after_hand(None)
    assert control.stopped == "" and control.llm_allowed


def test_a_stop_for_another_reason_is_not_undone_by_the_budget(tmp_path: Path):
    control = RunControl(1.0, 20.0)
    control.stop("2 decisions in a row failed: timeout")
    seat = RoomSeat(
        _NoHarness(),  # type: ignore[arg-type]
        "Agent-1",
        room_id=1234,
        control=control,
        budget=DailyBudget(tmp_path, 5.0, "Agent-1-100"),
    )
    seat.after_hand(None)
    assert control.stopped.startswith("2 decisions")
