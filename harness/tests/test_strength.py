"""Tests for the strength switch (decisions D-35 to D-37, H-AC28).

The switch plays a share of the decisions badly, as the benchmark bot of a
tier does, and leaves the rest to the decider it wraps. See
`mahjong_harness/strength.py`.
"""

import asyncio
import random

import pytest

from mahjong_harness.actions import legal_actions
from mahjong_harness.analysis import rank_actions
from mahjong_harness.bots import make_bot
from mahjong_harness.config import STRENGTH_TIERS, ConfigError, load_config
from mahjong_harness.decision_log import DecisionLog
from mahjong_harness.evaluation import (
    bot_decider_factory,
    is_llm_config,
    known_config,
    llm_decider_factory,
    run_match,
    summarize_match,
)
from mahjong_harness.factory import llm_setup
from mahjong_harness.harness import BotDecider, Harness
from mahjong_harness.strength import (
    SOURCE,
    TIERS,
    StrengthDecider,
    benchmark_mistake,
    forced_rate,
    split_tier,
    with_strength,
)
from mahjong_harness.tiles import suit
from tests.support import live_server_code_reason
from tests.test_config import valid_env
from tests.test_harness import WIN_TURN, FakeDecider, run
from tests.test_state_actions import READY, make_game, my_turn, state_for

# A hand that is ready after discarding 八条 or 九条; every other discard
# sets it back. L1 discards one of those two.
TURN = my_turn(READY[:12] + [16, 17], ["discard"], drawn=17)


def l1_best(state):
    legal = legal_actions(state)
    return rank_actions(state, legal, efficiency_only=True)[0].action


def always(decider: StrengthDecider) -> StrengthDecider:
    """Make the switch play every decision, to test what it plays."""
    decider.rate = 1.0
    return decider


def decide(decider, state):
    return asyncio.run(decider.decide(state, legal_actions(state)))


# --- The tiers ---------------------------------------------------------------


def test_the_tiers_are_the_ones_the_settings_know():
    assert tuple(TIERS) == STRENGTH_TIERS
    assert TIERS == {"top": 0.0, "senior": 0.23, "novice": 0.45}


def test_the_share_the_switch_plays_takes_off_the_agents_own_mistakes():
    assert forced_rate("top") == 0.0
    assert forced_rate("senior") == 0.23
    # 13% of its own plus 11.5% of the rest: 0.115 + 0.885 * 0.13 = 0.23.
    forced = forced_rate("senior", 0.13)
    assert forced == pytest.approx((0.23 - 0.13) / 0.87)
    assert forced + (1 - forced) * 0.13 == pytest.approx(0.23)
    # An agent that is already worse than the tier is left alone.
    assert forced_rate("senior", 0.4) == 0.0
    with pytest.raises(ValueError):
        forced_rate("senior", 1.0)
    with pytest.raises(KeyError):
        forced_rate("master")


def test_the_top_tier_is_the_decider_itself():
    inner = FakeDecider()

    assert with_strength(inner, "top") is inner
    assert isinstance(with_strength(inner, "novice"), StrengthDecider)
    # Nothing left to add for an agent with that many mistakes of its own.
    assert with_strength(inner, "senior", own_error=0.3) is inner
    with pytest.raises(ValueError):
        with_strength(inner, "master")


# --- What a forced step plays ------------------------------------------------


def test_a_forced_step_never_plays_the_benchmarks_best_move():
    state = state_for(TURN)
    best = l1_best(state)
    legal_ids = {action.id for action in legal_actions(state).actions}
    inner = FakeDecider()
    decider = always(StrengthDecider(inner, "novice", random.Random(7)))

    for _ in range(50):
        choice = decide(decider, state)
        assert choice.action_id in legal_ids and choice.action_id != best.id
        assert choice.source == SOURCE
        assert choice.detail["strength"] == {
            "tier": "novice",
            "rate": 1.0,
            "forced": True,
            "benchmark_best": best.id,
        }
    # The code played these steps: the decider (the LLM) was never asked.
    assert inner.calls == 0 and decider.forced == 50


def test_a_possible_win_is_never_changed():
    state = state_for(WIN_TURN)
    assert benchmark_mistake(state, legal_actions(state), random.Random(1)) is None
    win = next(a for a in legal_actions(state).actions if a.kind == "win")
    inner = FakeDecider(pick=lambda legal: win.id)
    decider = always(StrengthDecider(inner, "novice", random.Random(1)))

    choice = decide(decider, state)

    assert choice.action_id == win.id and choice.source is None
    assert choice.detail["strength"] == {"tier": "novice", "forced": False}
    assert inner.calls == 1


def test_a_forced_step_still_throws_the_missing_suit_first():
    # Missing suit 筒 (tiles 18 to 26), two of them in the hand.
    game = my_turn(READY[:12] + [19, 24], ["discard"], drawn=24)
    state = state_for(game)
    best = l1_best(state)
    assert suit(best.tile) == 2

    for seed in range(20):
        played, _ = benchmark_mistake(state, legal_actions(state), random.Random(seed))
        assert suit(played.tile) == 2 and played.id != best.id


def test_without_another_choice_the_step_is_left_alone():
    # One missing-suit tile: L1 throws it, and there is no other such tile.
    state = state_for(my_turn(READY + [19], ["discard"], drawn=19))

    assert benchmark_mistake(state, legal_actions(state), random.Random(1)) is None


def test_every_kind_of_choice_can_be_forced():
    # The exchange and a pung offer are changed too (the owner, 2026-11-30).
    exchange = make_game(phase="exchange", key="hand-1/0", options=["exchange"])
    exchange["players"][0]["hand"] = [0, 1, 2, 6, 8, 10, 10, 13, 14, 16, 20, 21, 26]
    exchange["players"][0]["missing"] = None
    claim = make_game(phase="claim", claim=13, claimKind="discard")
    claim["options"] = ["pung", "pass"]
    claim["players"][0]["hand"] = READY[:11] + [13, 13]

    for game in (exchange, claim):
        state = state_for(game)
        played, best = benchmark_mistake(state, legal_actions(state), random.Random(2))
        assert played.id != best.id
        assert played.id in {action.id for action in legal_actions(state).actions}


# --- How often, and the same every time --------------------------------------


def test_the_share_of_forced_steps_is_the_tiers_share():
    state = state_for(TURN)
    decider = StrengthDecider(FakeDecider(), "senior", random.Random(11))

    for _ in range(4000):
        decide(decider, state)

    assert decider.forced / 4000 == pytest.approx(0.23, abs=0.02)


def test_the_same_seed_gives_the_same_steps():
    state = state_for(TURN)

    def played(seed: int) -> list[str]:
        decider = StrengthDecider(FakeDecider(), "novice", random.Random(seed))
        return [decide(decider, state).action_id for _ in range(40)]

    assert played(5) == played(5)
    assert played(5) != played(6)


# --- Through the harness -----------------------------------------------------


def test_the_log_says_which_steps_the_switch_played(tmp_path):
    inner = FakeDecider()
    decider = always(StrengthDecider(inner, "novice", random.Random(3)))
    log = DecisionLog(tmp_path)
    harness = Harness(decider, log=log)

    out = run(harness, TURN)

    record = log.hand["decisions"][-1]
    assert record["source"] == SOURCE and harness.counts[SOURCE] == 1
    assert record["detail"]["strength"]["forced"] is True
    assert out["action"] == "discard" and out["tile"] in TURN["legalDiscards"]
    # The switch reports as the kind of player it wraps.
    assert decider.source == "llm" and decider.name.endswith("@novice")


def test_other_steps_keep_the_deciders_own_source(tmp_path):
    inner = FakeDecider()
    decider = StrengthDecider(inner, "novice", random.Random(3))
    decider.rate = 0.0
    log = DecisionLog(tmp_path)

    run(Harness(decider, log=log), TURN)

    record = log.hand["decisions"][-1]
    assert record["source"] == "llm" and inner.calls == 1
    assert record["detail"]["strength"] == {"tier": "novice", "forced": False}


def test_the_switch_passes_everything_else_on_to_the_decider():
    setup = llm_setup(load_config(valid_env()))
    decider = setup.make_decider(strength="novice", rng=random.Random(1))

    assert isinstance(decider, StrengthDecider)
    # The fixed rule, the snapshots and the counters are the LLM decider's.
    assert decider.fixed_action == decider.inner.fixed_action
    assert decider.on_snapshot == decider.inner.on_snapshot
    assert decider.calls == 0
    # The report still reads the LLM decider.
    assert setup.deciders == [decider.inner]


# --- Settings and configuration names ----------------------------------------


def test_the_tier_comes_from_the_settings():
    assert load_config(valid_env()).strength == "top"
    assert load_config(valid_env()).strength_own_error == 0.0
    env = {**valid_env(), "STRENGTH": "senior", "STRENGTH_OWN_ERROR": "0.13"}
    config = load_config(env)
    assert (config.strength, config.strength_own_error) == ("senior", 0.13)

    decider = llm_setup(config).make_decider()
    assert isinstance(decider, StrengthDecider)
    assert decider.rate == pytest.approx(forced_rate("senior", 0.13))


@pytest.mark.parametrize(
    ("key", "value"),
    [
        ("STRENGTH", "master"),
        ("STRENGTH_OWN_ERROR", "1"),
        ("STRENGTH_OWN_ERROR", "-0.1"),
        ("STRENGTH_OWN_ERROR", "some"),
        ("STRENGTH_OWN_ERROR", "nan"),
    ],
)
def test_a_wrong_strength_setting_is_an_error(key, value):
    with pytest.raises(ConfigError, match=key):
        load_config({**valid_env(), key: value})


def test_a_configuration_name_may_carry_a_tier():
    assert split_tier("A@senior") == ("A", "senior")
    assert split_tier("L1") == ("L1", "top")
    assert known_config("A@senior") and known_config("L1@novice")
    assert not known_config("A@master") and not known_config("X@senior")
    assert known_config("L1@senior", bots_only=True)
    assert not known_config("A@senior", bots_only=True)
    # A tier does not change whether a configuration costs money.
    assert is_llm_config("A@novice") and not is_llm_config("L1@novice")

    rng = random.Random(1)
    assert isinstance(bot_decider_factory("L1", rng), BotDecider)
    benchmark = bot_decider_factory("L1@senior", rng)
    assert isinstance(benchmark, StrengthDecider) and benchmark.rate == 0.23
    assert benchmark.rng is rng

    setup = llm_setup(load_config({**valid_env(), "STRENGTH": "novice"}))
    # In the evaluation the tier is in the name; `.env` does not change "A".
    assert not isinstance(llm_decider_factory(setup)("A", rng), StrengthDecider)
    assert llm_decider_factory(setup)("A@senior", rng).tier == "senior"


# --- On the server's real engine ---------------------------------------------


def test_h_ac28_the_benchmark_tiers_play_whole_games_and_are_in_order():
    reason = live_server_code_reason()
    if reason:
        pytest.skip(reason)

    means = {}
    for name in ("L1@senior", "L1@novice"):
        games = run_match(name, "L1", groups=12, seed=4)
        summary = summarize_match(games)
        assert summary["unfinished"] == 0 and summary["rejected"] == 0
        assert summary["sources"][SOURCE] > 0
        means[name] = summary["mean"]

    # L1 in the same seats scores exactly 0. The seeds are fixed, so this is
    # the same every time.
    assert means["L1@novice"] < means["L1@senior"] < 0


def test_the_benchmark_bot_is_l1_plus_the_switch():
    state = state_for(TURN)
    bot = bot_decider_factory("L1@novice", random.Random(1))
    bot.rate = 0.0

    assert decide(bot, state).action_id == l1_best(state).id
    assert make_bot("L1").name == bot.inner.name
