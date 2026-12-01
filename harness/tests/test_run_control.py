"""Tests for run control: budgets, and stopping the LLM after repeated failures.

Covers H-AC16 (no LLM call after the budget is used up).
"""

import asyncio

import pytest

from mahjong_harness.agents import LLMDecider
from mahjong_harness.harness import Harness
from mahjong_harness.llm import LLMError, LLMReply, ScriptedLLM, Tool
from mahjong_harness.run_control import MeteredClient, RunControl
from tests.test_agents import answer, candidate_ids
from tests.test_state_actions import READY, frame, my_turn


class CountingLLM:
    """Answers every prompt with a valid ranking and reports fixed token counts."""

    def __init__(self) -> None:
        self.calls = 0

    async def complete(self, system: str, user: str, timeout_s: float) -> LLMReply:
        self.calls += 1
        text = answer(candidate_ids(user)[:3])
        return LLMReply(text=text, ms=1.0, input_tokens=1000, output_tokens=100)


def turn(step: int) -> dict:
    """Return my discard turn with a new decision key."""
    return frame(my_turn(READY + [16], ["discard"], drawn=16, key=f"hand-1/{step}"))


def test_cost_is_computed_from_the_prices_of_each_model():
    control = RunControl(1.0, 20.0)
    cheap = MeteredClient(CountingLLM(), control, 0.25, 2.0)
    strong = MeteredClient(CountingLLM(), control, 0.75, 4.5)

    # 1,000,000 tokens in and 500,000 out.
    assert cheap.cost(1_000_000, 500_000) == pytest.approx(1.25)
    assert strong.cost(1_000_000, 500_000) == pytest.approx(3.0)
    # One budget covers both models.
    asyncio.run(cheap.complete("s", "- a0 x", 3.0))
    asyncio.run(strong.complete("s", "- a0 x", 3.0))
    assert control.calls == 2
    assert control.batch_spent == pytest.approx(cheap.spent + strong.spent)


def test_every_call_is_counted():
    control = RunControl(1.0, 20.0)
    client = MeteredClient(CountingLLM(), control, 1.0, 10.0)

    asyncio.run(client.complete("s", "- a0 x", 3.0))

    # 1000 tokens in at $1 and 100 out at $10, for one million each.
    assert control.game_spent == pytest.approx(0.002)
    assert control.batch_spent == pytest.approx(0.002)
    assert (control.calls, control.input_tokens, control.output_tokens) == (
        1,
        1000,
        100,
    )


def test_h_ac16_no_call_after_the_game_budget_is_used_up():
    llm = CountingLLM()
    # Each call costs $0.002, and $0.013 is set aside before a call. After one
    # call the budget cannot cover the set-aside amount for another one.
    control = RunControl(0.014, 20.0)
    harness = Harness(
        LLMDecider(
            MeteredClient(llm, control, 1.0, 10.0), observer=False, planner=False
        ),
        control=control,
    )

    first = asyncio.run(harness.on_state(turn(10)))
    used = llm.calls
    second = asyncio.run(harness.on_state(turn(11)))

    assert first is not None and second is not None  # the seat keeps playing
    assert used == 1
    assert llm.calls == used  # the second decision made no call
    assert harness.counts == {"llm": 1, "backup": 1}
    # Running out of money is not a failure of the LLM.
    assert control.failures_in_a_row == 0 and not control.stopped

    # A new game has its own budget.
    control.start_game()
    assert control.llm_allowed


def test_the_batch_budget_stops_everything():
    control = RunControl(1.0, 0.001)
    client = MeteredClient(CountingLLM(), control, 1.0, 10.0)

    with pytest.raises(LLMError, match="batch"):
        asyncio.run(client.complete("s", "- a0 x", 3.0))
    assert control.batch_exhausted and not control.llm_allowed


def test_two_failed_decisions_in_a_row_turn_the_llm_off(capsys):
    llm = ScriptedLLM(lambda system, user: "不是 JSON")
    control = RunControl(1.0, 20.0)
    harness = Harness(
        LLMDecider(
            MeteredClient(llm, control, 1.0, 10.0), observer=False, planner=False
        ),
        control=control,
    )

    asyncio.run(harness.on_state(turn(10)))
    assert not control.stopped
    asyncio.run(harness.on_state(turn(11)))

    assert "2 decisions in a row failed" in control.stopped
    assert "the LLM is turned off" in capsys.readouterr().err
    calls = len(llm.calls)
    # From now on the seat plays backup moves and makes no call.
    message = asyncio.run(harness.on_state(turn(12)))
    assert message is not None and len(llm.calls) == calls

    control.resume()
    assert control.llm_allowed


def test_a_good_decision_clears_the_failure_count():
    control = RunControl(1.0, 20.0)
    control.decision_done("backup", "timeout")
    control.decision_done("llm")
    control.decision_done("backup", "timeout")

    assert control.failures_in_a_row == 1 and not control.stopped


def test_a_failed_call_releases_its_reservation():
    control = RunControl(1.0, 20.0)

    class Broken:
        async def complete(self, system: str, user: str, timeout_s: float) -> LLMReply:
            raise LLMError("no answer")

    with pytest.raises(LLMError):
        asyncio.run(MeteredClient(Broken(), control, 1.0, 10.0).complete("s", "u", 3.0))

    assert control._reserved == 0 and control.game_spent == 0
    assert control.calls == 1


def test_run_control_does_not_limit_a_bot_seat():
    import random

    from mahjong_harness.bots import make_bot
    from mahjong_harness.harness import BotDecider

    control = RunControl(1.0, 20.0)
    control.stop("test")
    harness = Harness(BotDecider(make_bot("L1"), random.Random(1)), control=control)

    asyncio.run(harness.on_state(turn(10)))

    # The LLM is off for the LLM seats, but a bot still decides for itself.
    assert harness.counts == {"bot": 1}


def test_a_call_with_a_tool_counts_both_requests():
    async def run(arguments: dict) -> str:
        return "【工具结果】42"

    tool = Tool("win_chance", "测试", {"type": "object"}, run)
    replies = iter([{"ids": []}, "好"])
    control = RunControl(1.0, 20.0)
    client = MeteredClient(ScriptedLLM(lambda s, u: next(replies)), control, 1.0, 10.0)

    reply = asyncio.run(client.complete("s", "u", 3.0, tool))

    assert reply.text == "好" and reply.requests == 2
    assert [call.result for call in reply.tool_calls] == ["【工具结果】42"]
    assert client.calls == 2


def test_a_call_with_a_tool_needs_money_for_two_requests():
    async def run(arguments: dict) -> str:
        return ""

    tool = Tool("win_chance", "测试", {"type": "object"}, run)
    control = RunControl(1.0, 20.0)
    client = MeteredClient(ScriptedLLM(lambda s, u: "好"), control, 1.0, 10.0)
    # Money for one request is left, not for two.
    control.game_spent = 1.0 - 1.5 * client.cost(3000, 1000)

    asyncio.run(client.complete("s", "u", 3.0))
    with pytest.raises(LLMError):
        asyncio.run(client.complete("s", "u", 3.0, tool))
