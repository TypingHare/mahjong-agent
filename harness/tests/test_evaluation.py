"""Tests for the evaluation runner (milestone H5).

Covers H-AC18 (pass^3) and H-AC19 (decision time) from
docs/agent/agent-behavior.zh.md, section 14, and the match method of
docs/evaluation.zh.md, section 3.2: one wall, played from every seat.

The tests that play hands need Node.js and the server code; they are skipped
without them. No test calls a real LLM.
"""

import asyncio
import json
import math
import random
import re

import pytest

from mahjong_harness.agents import LLMDecider
from mahjong_harness.config import load_config
from mahjong_harness.evaluation import (
    Case,
    GameResult,
    Trial,
    bot_decider_factory,
    compare,
    estimate_pass_at_k,
    group_means,
    is_llm_config,
    latency_summary,
    llm_decider_factory,
    mean_interval,
    pass_at_k_rate,
    percentile,
    run_match,
    run_pass3,
    summarize_match,
    summarize_pass3,
    t_value,
    wall_seed,
)
from mahjong_harness.factory import llm_setup
from mahjong_harness.harness import BotDecider, Choice
from mahjong_harness.llm import ScriptedLLM
from mahjong_harness.local_engine import EngineBridge
from mahjong_harness.run_control import RunControl
from mahjong_harness.variants import FullAgentDecider
from tests.support import live_server_code_reason
from tests.test_agents import answer, candidate_ids
from tests.test_config import valid_env

NAMES = ["P0", "P1", "P2", "P3"]


def need_engine() -> None:
    reason = live_server_code_reason()
    if reason:
        pytest.skip(reason)


def game(config: str, group: int, seat: int, nominal: int, **more) -> GameResult:
    """Return a finished game with the given result, for the statistics tests."""
    return GameResult(config, group, seat, 0, wall_seed(1, group), nominal, **more)


def random_script(seed: int):
    """Return a scripted LLM answer function: a random valid answer every time."""
    picker = random.Random(seed)

    def script(system: str, user: str) -> str:
        if "观察员" in system:
            return '{"notes": []}'
        if "坚持原计划" in system:
            choice = re.findall(r"^- (p\d+) ", user, flags=re.M)[0]
            return json.dumps({"choice": choice, "text": "照旧"}, ensure_ascii=False)
        ids = candidate_ids(user)
        picker.shuffle(ids)
        if "玩家本人" in system:
            return json.dumps({"choice": ids[0], "why": "测试", "confidence": "low"})
        plan = {"target": "ordinary", "suit": None, "text": "尽快胡一个平胡"}
        return answer(ids[:3], plan=plan)

    return script


# --- The statistics ----------------------------------------------------------


def test_t_values_and_the_interval_of_a_mean():
    assert t_value(1) == 12.706
    assert t_value(24) == 2.064  # 25 groups, the smallest sample for an LLM run
    assert t_value(499) == pytest.approx(1.9647, abs=0.001)
    assert t_value(0) == math.inf

    mean, interval = mean_interval([1.0, 2.0, 3.0, 4.0])
    assert mean == 2.5
    # Standard deviation 1.291, four values, t(3) = 3.182.
    assert interval == pytest.approx(3.182 * 1.2910 / 2, abs=0.001)
    assert mean_interval([5.0]) == (5.0, math.inf)
    assert mean_interval([]) == (0.0, math.inf)


def test_percentile_uses_the_nearest_rank():
    values = [float(v) for v in range(1, 101)]
    assert percentile(values, 95) == 95
    assert percentile(values, 50) == 50
    assert percentile([7.0], 95) == 7
    assert percentile([], 95) is None


def test_h_ac19_limits_on_the_decision_time():
    fast = [1000.0] * 95 + [12000.0] * 5
    assert latency_summary(fast)["h_ac19"] is True
    # More than 5% above 10 seconds.
    assert latency_summary([1000.0] * 94 + [12000.0] * 6)["h_ac19"] is False
    # One decision above 15 seconds.
    assert latency_summary([1000.0] * 99 + [15001.0])["h_ac19"] is False
    # Nothing measured: no claim either way.
    assert latency_summary([])["h_ac19"] is None


def test_only_complete_groups_count():
    games = [game("X", 0, seat, points) for seat, points in enumerate([4, 0, -2, 2])]
    games += [game("X", 1, seat, 1) for seat in range(3)]  # one seating missing
    games += [game("X", 2, seat, 8) for seat in range(3)]
    games.append(GameResult("X", 2, 3, 0, wall_seed(1, 2), error="did not finish"))

    assert group_means(games) == {0: 1.0}
    summary = summarize_match(games)
    assert summary["groups"] == 1 and summary["mean"] == 1.0
    assert summary["games"] == 10 and summary["unfinished"] == 1
    assert summary["opponent_mean"] == pytest.approx(-1 / 3)


def test_two_configurations_are_compared_group_by_group():
    # In every group the first configuration is exactly one point better, so
    # the difference is certain even though the groups vary a lot.
    luck = [5, -7, 2, 9, -4]
    first = [game("X", g, s, luck[g] + 1) for g in range(5) for s in range(4)]
    second = [game("Y", g, s, luck[g]) for g in range(5) for s in range(4)]
    result = compare(first, second)
    assert result == {
        "groups": 5,
        "difference": 1.0,
        "interval": 0.0,
        "verdict": "better",
    }
    assert compare(second, first)["verdict"] == "worse"

    # A difference that is smaller than its interval proves nothing.
    noisy = [
        game("Z", g, s, luck[g] + (3 if g % 2 else -2))
        for g in range(5)
        for s in range(4)
    ]
    result = compare(noisy, second)
    assert result["verdict"] == "not shown"
    assert (
        result["difference"] - result["interval"]
        < 0
        < result["difference"] + result["interval"]
    )

    # Groups that were played on another wall are not compared.
    other_seed = [
        GameResult("W", g, s, 0, wall_seed(2, g), luck[g])
        for g in range(5)
        for s in range(4)
    ]
    assert compare(other_seed, second)["groups"] == 0


def test_wall_seeds_are_stable_and_differ():
    assert wall_seed(1, 0) == wall_seed(1, 0)
    assert len({wall_seed(1, n) for n in range(100)} | {wall_seed(2, 0)}) == 101


# --- The same wall -----------------------------------------------------------


def test_a_seed_gives_the_same_wall_and_hands_every_time():
    need_engine()
    with EngineBridge() as bridge:
        deals = [
            bridge.send({"cmd": "deal", "names": NAMES, "dealer": 2, "seed": seed})[
                "truth"
            ]
            for seed in (7, 7, 8)
        ]
        free = [
            bridge.send({"cmd": "deal", "names": NAMES, "dealer": 2})["truth"]
            for _ in range(2)
        ]
    assert deals[0]["hands"] == deals[1]["hands"]
    assert deals[0]["wall"] == deals[1]["wall"]
    assert deals[0]["hands"] != deals[2]["hands"]
    # Without a seed the engine shuffles with real random numbers again.
    assert free[0]["wall"] != free[1]["wall"] and free[0]["wall"] != deals[0]["wall"]
    # A full, valid wall: 108 tiles, four of each.
    tiles = deals[0]["wall"] + [t for hand in deals[0]["hands"] for t in hand]
    assert sorted(tiles) == sorted(list(range(27)) * 4)
    assert [len(hand) for hand in deals[0]["hands"]] == [13, 13, 14, 13]


def test_a_group_is_one_wall_played_from_every_seat():
    need_engine()
    games = run_match("L1", "L1", 3, seed=5)

    assert [(g.group, g.seat) for g in games] == [
        (n, s) for n in range(3) for s in range(4)
    ]
    for number in range(3):
        group = [g for g in games if g.group == number]
        assert len({g.wall_seed for g in group}) == 1
        assert len({g.dealer for g in group}) == 1
        # The tested player is the same bot as its opponents, so the four
        # games are the same game seen from four seats: its points add up to
        # the points of the whole table, which is zero.
        assert len({tuple(g.table) for g in group}) == 1
        assert [g.nominal for g in group] == group[0].table
        assert sum(g.nominal for g in group) == 0
    summary = summarize_match(games)
    assert summary["groups"] == 3
    assert summary["mean"] == 0 and summary["interval"] == 0
    assert summary["rejected"] == 0 and summary["unfinished"] == 0
    assert summary["sources"].keys() <= {"bot", "gate"}
    assert summary["win_rate"] == summary["opponent_win_rate"]

    # The same seed plays the same games again.
    again = run_match("L1", "L1", 3, seed=5)
    assert [(g.nominal, g.table, g.end) for g in again] == [
        (g.nominal, g.table, g.end) for g in games
    ]
    assert run_match("L1", "L1", 1, seed=6)[0].wall_seed != games[0].wall_seed


def test_configuration_c_plays_against_three_l1_bots():
    need_engine()
    tested = run_match("C", "L1", 2, seed=3, parallel=2)
    control = run_match("L1", "L1", 2, seed=3)

    summary = summarize_match(tested)
    assert summary["games"] == 8 and summary["groups"] == 2
    for one in tested:
        assert sum(one.table) == 0  # nominal points (D-16), not the displayed score
        assert one.nominal == one.table[one.seat]
        assert one.deal_in_points >= one.deal_ins >= 0
    assert summary["latency"]["decisions"] > 50
    assert summary["latency"]["h_ac19"] is True
    assert compare(tested, control)["groups"] == 2


def test_a_scripted_llm_seat_plays_a_group_in_configurations_a_and_b():
    need_engine()
    deciders: list[LLMDecider] = []

    def make_decider(name: str, rng: random.Random):
        if not is_llm_config(name):
            return bot_decider_factory(name, rng)
        kind = FullAgentDecider if name == "B" else LLMDecider
        deciders.append(kind(ScriptedLLM(random_script(len(deciders)))))
        return deciders[-1]

    for name in ("A", "B"):
        games = run_match(name, "L1", 1, seed=4, make_decider=make_decider)
        summary = summarize_match(games)
        assert summary["games"] == 4 and summary["rejected"] == 0
        assert summary["sources"]["llm"] > 20 and summary["backup"] == 0
        for one in games:
            assert sum(one.table) == 0
    # Every game starts with a fresh decider: nothing is carried over.
    assert len(deciders) == 8


# --- pass^3 ------------------------------------------------------------------


def test_h_ac18_h_ac19_baseline_bot_passes_every_case():
    need_engine()
    cases = run_pass3("L1", cases=24, seed=2)

    assert len(cases) == 24
    assert all(len(case.trials) == 3 for case in cases)
    summary = summarize_pass3(cases)
    assert summary["pass_rate"] == 1.0 and summary["illegal"] == 0
    assert summary["h_ac18"] is True and summary["latency"]["h_ac19"] is True
    assert summary["sources"] == {"bot": 72}
    # L1 has no random part: the same position gets the same answer.
    assert summary["same_action_cases"] == 24
    # The cases are spread over several hands and kinds of decision.
    assert len({case.hand for case in cases}) >= 4
    assert len(summary["situations"]) >= 3
    assert all(case.candidates >= 2 for case in cases)
    # The same seed gives the same test decisions.
    again = run_pass3("L2", cases=24, seed=2)
    assert [(c.hand, c.seat, c.step) for c in again] == [
        (c.hand, c.seat, c.step) for c in cases
    ]


def test_h_ac18_h_ac19_scripted_llm_agent():
    need_engine()
    made: list[LLMDecider] = []

    def make_decider(name: str, rng: random.Random):
        assert name == "A"
        made.append(
            LLMDecider(
                ScriptedLLM(random_script(len(made))), observer=False, planner=False
            )
        )
        return made[-1]

    cases = run_pass3("A", cases=20, seed=3, make_decider=make_decider)
    summary = summarize_pass3(cases)

    assert summary["cases"] == 20 and summary["trials"] == 60
    assert len(made) == 60  # a fresh agent for every answer
    assert summary["sources"] == {"llm": 60}  # no backup move, no gate
    assert summary["pass_rate"] == 1.0 and summary["illegal"] == 0
    assert summary["h_ac18"] is True and summary["latency"]["h_ac19"] is True
    # Random answers are not repeatable, and the summary shows it.
    assert summary["same_action_cases"] < 20
    # The observer is off. A plan review may start beside a decision (a red
    # light); it is waited for, so nothing is left running.
    assert all(one.observations == 0 and not one._tasks for one in made)


def test_a_backup_move_or_a_late_answer_fails_the_case():
    need_engine()

    class Flaky(BotDecider):
        """Fails on every fourth answer, so the harness plays the backup move."""

        asked = 0

        async def decide(self, state, legal) -> Choice:
            Flaky.asked += 1
            if Flaky.asked % 4 == 0:
                raise RuntimeError("no answer")
            return await super().decide(state, legal)

    def flaky(name: str, rng: random.Random):
        return Flaky(bot_decider_factory("L1", rng).bot, rng)

    cases = run_pass3("L1", cases=12, seed=4, make_decider=flaky)
    summary = summarize_pass3(cases)
    # 36 answers, every fourth failed, and never two in one case of three.
    assert summary["failures"] == {"backup": 9}
    assert summary["passed_cases"] == 3 and summary["pass_rate"] == 0.25
    assert summary["trial_pass_rate"] == 0.75
    assert summary["h_ac18"] is False
    assert summary["illegal"] == 0  # the backup move is still a legal move

    class Slow(BotDecider):
        async def decide(self, state, legal) -> Choice:
            await asyncio.sleep(0.05)
            return await super().decide(state, legal)

    def slow(name: str, rng: random.Random):
        return Slow(bot_decider_factory("L1", rng).bot, rng)

    cases = run_pass3("L1", cases=3, seed=4, limit_s=0.02, make_decider=slow)
    summary = summarize_pass3(cases)
    assert summary["failures"] == {"late": 9} and summary["pass_rate"] == 0.0


class Broken:
    """Stands for an LLM seat whose API cannot be reached: every decision fails."""

    source = "llm"
    name = "LLM"

    async def decide(self, state, legal) -> Choice:
        raise RuntimeError("no connection")


def test_a_run_ends_early_when_the_llm_cannot_be_reached():
    need_engine()
    control = RunControl(1.0, 1.0)

    def broken(name: str, rng: random.Random):
        return Broken() if name == "A" else bot_decider_factory(name, rng)

    games = run_match("A", "L1", 5, seed=1, make_decider=broken, control=control)
    # Every game starts with the LLM on again; after three games in a row in
    # which it was turned off, no further game is started.
    assert len(games) == 3 and control.stopped
    for one in games:
        assert not one.error and one.sources.get("llm", 0) == 0
        assert one.sources["backup"] >= 2

    control = RunControl(1.0, 1.0)
    cases = run_pass3("A", cases=50, seed=1, make_decider=broken, control=control)
    summary = summarize_pass3(cases)
    # Ten failed answers in a row end the run after the case they fall in.
    assert summary["cases"] == 4 and summary["trials"] == 12
    assert summary["failures"] == {"backup": 12} and summary["h_ac18"] is False


def test_one_failed_answer_does_not_turn_the_llm_off_for_the_next_one():
    need_engine()
    control = RunControl(1.0, 1.0)
    asked = [0]

    class Flaky(BotDecider):
        """An LLM seat that fails two answers in a row now and then."""

        source = "llm"

        async def decide(self, state, legal) -> Choice:
            asked[0] += 1
            if asked[0] % 7 in (0, 1):
                raise RuntimeError("no answer")
            return await super().decide(state, legal)

    def flaky(name: str, rng: random.Random):
        return Flaky(bot_decider_factory("L1", rng).bot, rng)

    cases = run_pass3("A", cases=14, seed=1, make_decider=flaky, control=control)
    summary = summarize_pass3(cases)
    # 42 answers, 12 of them failed. Without the reset, run control would have
    # turned the LLM off after the first two and failed everything after.
    assert summary["trials"] == 42 and summary["failures"] == {"backup": 12}
    assert summary["sources"]["llm"] == 30


def test_pass3_summary_counts_what_went_wrong():
    good = Trial(True, "", "llm", 900.0, {"action": "discard", "tile": 3})
    refused = Trial(False, "illegal", "llm", 800.0, {"action": "discard", "tile": 4})
    cases = [Case(0, 0, step, "discard", 5, [good, good, good]) for step in range(19)]
    cases.append(Case(0, 0, 19, "discard", 5, [good, good, refused]))

    summary = summarize_pass3(cases)
    assert summary["pass_rate"] == 0.95
    # 95% would be enough, but a refused message is never acceptable.
    assert summary["illegal"] == 1 and summary["h_ac18"] is False
    assert summary["same_action_cases"] == 19
    assert summarize_pass3([])["h_ac18"] is None


# --- LLM configurations and the spending limit -------------------------------


def test_llm_configurations_are_built_from_the_settings():
    setup = llm_setup(load_config(valid_env()))
    rng = random.Random(1)

    full = llm_decider_factory(setup)("A", rng)
    assert isinstance(full, LLMDecider) and full.planner and full.fixed_rules
    assert llm_decider_factory(setup)("A-observer", rng).observer is False
    assert llm_decider_factory(setup)("A-environment", rng).environment is False
    assert llm_decider_factory(setup)("A-fixed", rng).fixed_rules is False
    assert isinstance(llm_decider_factory(setup)("B", rng), FullAgentDecider)
    # pass^3 turns the background work off.
    single = llm_decider_factory(setup, background=False)("A", rng)
    assert single.observer is False and single.planner is False
    # Bots still come from the same factory, and cost nothing.
    assert llm_decider_factory(setup)("C", rng).name == "L2"
    assert is_llm_config("A") and is_llm_config("D") and not is_llm_config("C")
    # Every LLM seat is counted in the cost report.
    assert len(setup.deciders) == 6


def test_an_llm_run_needs_a_spending_limit(monkeypatch):
    from tools import evaluate

    def no_config():
        raise AssertionError("the settings must not be read without a budget")

    monkeypatch.setattr(evaluate, "load_config", no_config)
    with pytest.raises(SystemExit, match="--budget"):
        evaluate._setup(["A", "C"], None)
    # Bots need neither a budget nor the settings.
    factory, setup = evaluate._setup(["C", "L1"], None)
    assert factory is bot_decider_factory and setup is None

    # The limit of the run replaces the batch budget from the settings.
    monkeypatch.setattr(evaluate, "load_config", lambda: load_config(valid_env()))
    _, setup = evaluate._setup(["A"], 0.5)
    assert setup is not None and setup.control.batch_budget_usd == 0.5

    # Explicit model overrides replace MODEL/LEAD_MODEL without touching .env.
    _, overridden = evaluate._setup(
        ["A"], 0.5, model="gpt-5.4-mini", lead_model="gpt-6.1-terra"
    )
    assert overridden is not None
    assert overridden.config.model == "gpt-5.4-mini"
    assert overridden.config.lead_model == "gpt-6.1-terra"


def test_pass_at_k_and_quality_metrics():
    # Unbiased pass@k edge cases and exact combinatorial values.
    assert estimate_pass_at_k(5, 0, 1) == 0.0
    assert estimate_pass_at_k(5, 0, 5) == 0.0
    assert estimate_pass_at_k(5, 1, 5) == 1.0
    assert estimate_pass_at_k(5, 2, 1) == pytest.approx(0.4)
    # 1 - C(3, 2) / C(5, 2) = 1 - 3/10 = 0.7
    assert estimate_pass_at_k(5, 2, 2) == pytest.approx(0.7)
    assert estimate_pass_at_k(2, 1, 5) is None

    ref = {"action": "discard", "tile": 3}
    other = {"action": "discard", "tile": 4}
    # Case 1: 5/5 reliable, 2/5 match reference.
    c1 = Case(
        0,
        0,
        1,
        "discard",
        5,
        [
            Trial(True, "", "llm", 500.0, ref, True),
            Trial(True, "", "llm", 500.0, ref, True),
            Trial(True, "", "llm", 500.0, other, False),
            Trial(True, "", "llm", 500.0, other, False),
            Trial(True, "", "llm", 500.0, other, False),
        ],
        reference_action=ref,
    )
    # Case 2: 3/5 reliable, 0/5 match reference.
    c2 = Case(
        0,
        0,
        2,
        "discard",
        5,
        [
            Trial(True, "", "llm", 500.0, other, False),
            Trial(True, "", "llm", 500.0, other, False),
            Trial(True, "", "llm", 500.0, other, False),
            Trial(False, "late", "llm", 16000.0, other, False),
            Trial(False, "backup", "backup", 500.0, ref, False),
        ],
        reference_action=ref,
    )
    summary = summarize_pass3([c1, c2])
    assert summary["repeats"] == 5
    # Operational reliability: c1 = 1.0, c2 = 0.6 ->
    # pass@1 = 0.8; pass@5 = 1.0; pass^5 = 0.5
    assert summary["pass_at_1"] == pytest.approx(0.8)
    assert summary["pass_at_k"] == pytest.approx(1.0)
    assert summary["pass_pow_k"] == pytest.approx(0.5)
    # Strategic quality (L2-reference match): c1 = 0.4, c2 = 0.0 ->
    # pass@1 = 0.2; pass@5 = 0.5
    assert summary["quality_pass_at_1"] == pytest.approx(0.2)
    assert summary["quality_pass_at_k"] == pytest.approx(0.5)
    assert pass_at_k_rate([c1, c2], 3) == pytest.approx(1.0)
