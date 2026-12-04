"""Tests for an AI seat in a room with people (decision D-40, H-AC29).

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
    people_scores,
)
from mahjong_harness.run_control import RunControl
from mahjong_harness.strength import (
    LADDER,
    AdaptiveStrength,
    StrengthDecider,
    forced_rate,
)
from mahjong_harness.table_talk import TableTalk


class FakeDecider:
    source = "llm"
    name = "fake"

    async def decide(self, state: Any, legal: Any) -> Choice:
        return Choice(legal.actions[0].id, {})


def test_h_ac29_the_tier_moves_one_place_after_two_hands_the_same_way():
    adaptive = AdaptiveStrength()
    assert adaptive.tier == "senior"
    # The people lose once: nothing yet. Twice in a row: one tier weaker.
    assert adaptive.after_hand([-4.0]) == "senior"
    assert adaptive.after_hand([-1.0]) == "novice"
    # The count starts again after a change, and the ladder has an end.
    assert adaptive.after_hand([-2.0]) == "novice"
    assert adaptive.after_hand([-2.0]) == "novice"
    # The people win twice in a row: one tier stronger, and again.
    assert adaptive.after_hand([3.0]) == "novice"
    assert adaptive.after_hand([1.0]) == "senior"
    assert adaptive.after_hand([5.0]) == "senior"
    assert adaptive.after_hand([5.0]) == "top"
    assert adaptive.after_hand([5.0]) == "top"
    assert adaptive.after_hand([5.0]) == "top"


def test_a_hand_the_other_way_or_a_draw_breaks_the_run():
    adaptive = AdaptiveStrength()
    adaptive.after_hand([-3.0])
    adaptive.after_hand([2.0])
    # Lost, then won: one hand each way, no change.
    assert adaptive.after_hand([-1.0]) == "senior"
    assert adaptive.after_hand([0.0]) == "senior"
    # The zero in between means two losses were not in a row.
    assert adaptive.after_hand([-1.0]) == "senior"
    # No person at the table: nothing to go by.
    assert adaptive.after_hand([]) == "senior"
    assert adaptive.after_hand([-1.0]) == "senior"
    assert adaptive.after_hand([-1.0]) == "novice"


def test_several_people_count_by_their_mean():
    adaptive = AdaptiveStrength(streak=1)
    # One person won 6 and one lost 2: together the people are ahead.
    assert adaptive.after_hand([6.0, -2.0]) == "top"
    assert adaptive.after_hand([-6.0, 2.0]) == "senior"


def test_the_controller_refuses_settings_that_make_no_sense():
    with pytest.raises(ValueError):
        AdaptiveStrength(start="master")
    with pytest.raises(ValueError):
        AdaptiveStrength(streak=0)


def test_a_new_tier_changes_the_share_of_forced_steps():
    switch = StrengthDecider(FakeDecider(), "top", random.Random(1), own_error=0.13)
    assert switch.rate == 0.0 and switch.name == "fake@top"
    switch.set_tier("novice")
    assert switch.rate == pytest.approx(forced_rate("novice", 0.13))
    assert switch.name == "fake@novice"
    with pytest.raises(ValueError):
        switch.set_tier("master")
    assert LADDER == ("novice", "senior", "top")


def test_people_scores_leave_out_the_ai_seats():
    last = {"players": ["amy", "Ebony-1", "Agent-1", "bo"], "scores": [5, -3, -6, 4]}
    assert people_scores(last, {"Ebony-1", "Agent-1"}) == [5.0, 4.0]
    assert people_scores(last, set()) == [5.0, -3.0, -6.0, 4.0]
    assert people_scores(None, {"Ebony-1"}) == []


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
    ai = {"Agent-1": "agent", "Ebony-1": "ebony"}
    lost = {"players": ["amy", "Agent-1", "Ebony-1"], "scores": [-6, 4, 2]}
    for _ in range(2):
        state = room_with(lost, ai)
        seat.before_state(state)
        seat.after_hand(state["room"])
    # The person lost twice: the agent plays one tier weaker from now on.
    assert switch.tier == "novice"
    assert lines == ["Agent-1: strength senior -> novice"]
    # The other AI player is a peer: the agent does not answer its lines.
    assert seat.talk is not None and seat.talk.peers == {"Ebony-1"}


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
