"""Tests for the internal estimates, the internal ranking, the validator and bots.

Covers H-AC8 and H-AC9 from docs/agent/agent-behavior.zh.md, section 14.
Tiles: 万 0–8, 条 9–17, 筒 18–26.
"""

import random
from typing import Any

import pytest

from mahjong_harness.actions import legal_actions
from mahjong_harness.analysis import (
    danger,
    rank_actions,
    ready_chance,
    release,
    value_weight,
    wait_factor,
)
from mahjong_harness.bots import L0Bot, L1Bot, make_bot
from mahjong_harness.state import OpponentNote, SeatState
from mahjong_harness.tools import kong_payment
from mahjong_harness.validator import (
    InvalidAnswer,
    parse_agent_answer,
    parse_lead_answer,
)
from tests.test_state_actions import READY, make_game, my_turn, state_for


def best(state: SeatState, **options: Any):
    """Return the first entry of the internal ranking."""
    return rank_actions(state, legal_actions(state), **options)[0]


# --- Internal estimates -----------------------------------------------------


def test_ready_chance_grows_with_discards_and_melds():
    game = make_game()
    game["players"][1]["river"] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]
    game["players"][1]["melds"] = [{"size": 3, "tile": 16, "from": 2}]
    state = state_for(game)
    assert ready_chance(state, 1) == pytest.approx(0.03 * 10 + 0.12)

    # Still discarding the missing suit (筒): probably not ready.
    game["players"][1]["river"][-1] = 20
    assert ready_chance(state_for(game), 1) == pytest.approx(0.42 * 0.3)

    # The score never passes 0.9.
    game["players"][2]["river"] = list(range(18)) * 2
    assert ready_chance(state_for(game), 2) == 0.9


def test_wait_factor_follows_the_table():
    game = make_game()
    game["players"][1]["river"] = [9, 9, 9, 10, 10]  # 条 thrown heavily
    state = state_for(game)

    assert wait_factor(state, 20, 1) == 0.0  # 筒 is this opponent's missing suit
    assert wait_factor(state, 0, 1) == 0.7  # a terminal
    assert wait_factor(state, 1, 1) == 0.85
    assert wait_factor(state, 4, 1) == 1.0
    assert wait_factor(state, 13, 1) == 0.5  # this opponent throws 条 heavily
    # All four 一条 are visible: three in the river and... only three, so no cut.
    assert state.seen[9] == 3

    state.notes = [OpponentNote(1, "flush", 0, "像在做万子清一色", 1, "observer")]
    assert wait_factor(state, 4, 1) == 2.0
    assert value_weight(state, 1) == 4.0
    assert release(state, 4) == 0.6  # an opponent keeps 万: hard to get
    assert release(state, 20) == 1.2  # every opponent has to throw 筒


def test_danger_adds_up_over_the_opponents_who_have_not_won():
    game = make_game()
    for seat in (1, 2, 3):
        game["players"][seat]["river"] = [0] * 10
    game["players"][3]["win"] = {"event": "self", "tile": 1, "hand": [1, 1]}
    state = state_for(game)

    # Two opponents count, each 0.3 ready × factor 1.0 × weight 1.
    assert danger(state, 13) == pytest.approx(0.6)
    assert danger(state, 20) == 0.0


def test_a_tile_that_was_passed_is_less_dangerous():
    state = state_for(make_game())
    state.gap = False
    state.events = [
        {"n": 1, "type": "discard", "seat": 1, "tile": 3, "afterKong": False},
        {"n": 2, "type": "discard", "seat": 2, "tile": 13, "afterKong": False},
    ]
    # Seat 1 saw 五条 go by after its own last discard and did not win.
    assert wait_factor(state, 13, 1) == pytest.approx(0.3)
    # Seat 2 threw it itself; that is not a pass by seat 2.
    assert wait_factor(state, 13, 2) == 1.0
    # After a missed snapshot the order is unknown, so the rule is not used.
    state.gap = True
    assert wait_factor(state, 13, 1) == 1.0


# --- Internal ranking -------------------------------------------------------


@pytest.mark.parametrize("opponents", [1, 2, 3])
def test_kong_credit_by_type(opponents):
    assert kong_payment("exposed", opponents) == 2
    assert kong_payment("concealed", opponents) == 2 * opponents
    assert kong_payment("added", opponents) == opponents


def test_a_win_is_always_first():
    state = state_for(my_turn(READY + [13], ["discard", "win"], drawn=13))
    assert best(state).action.kind == "win"

    claim = make_game(phase="claim", claim=13, claimKind="discard")
    claim["options"] = ["win", "pass"]
    assert best(state_for(claim)).action.kind == "win"


def test_h_ac8_a_dead_wait_is_given_up_for_a_live_one():
    # 123 456 789 万 and 五六七八九条. Throwing 五条 waits for 六条 or 九条;
    # throwing 九条 waits for 五条 or 八条.
    hand = [0, 1, 2, 3, 4, 5, 6, 7, 8, 13, 14, 15, 16, 17]
    game = my_turn(hand, ["discard"], drawn=17)
    # Every other 六条 and 九条 is already in a river: that wait is dead.
    game["players"][1]["river"] = [14, 14, 14]
    game["players"][2]["river"] = [17, 17, 17]
    state = state_for(game)

    top = best(state)

    assert top.action.tile == 17
    assert top.parts["shanten_after"] == 0 and top.parts["eff_total"] > 0
    ranked = rank_actions(state, legal_actions(state))
    dead = next(r for r in ranked if r.action.tile == 13)
    assert dead.parts["eff_total"] == 0


def test_h_ac9_near_the_end_of_the_wall_a_ready_hand_is_kept():
    hand = [1, 1, 5, 6, 7, 8, 8, 9, 12, 12, 12, 13, 14, 15]
    rivers = [
        [5, 13, 15, 6, 5, 1, 1, 10, 3],
        [7, 16, 8, 2, 14, 13, 11, 2, 11],
        [9, 17, 4, 13, 3, 6, 9, 11, 14],
    ]

    def position(remaining: int) -> SeatState:
        game = my_turn(hand, ["discard"], drawn=1, remaining=remaining)
        for seat, river in enumerate(rivers, start=1):
            game["players"][seat]["river"] = list(river)
        return state_for(game)

    # With a long wall, the ranking breaks the thin wait for a wider hand.
    assert best(position(50)).parts["shanten_after"] == 1
    # With 8 tiles left, staying ready avoids the end-of-wall payment.
    late = best(position(8))
    assert late.parts["shanten_after"] == 0
    assert late.parts["flow"] == 0


def test_near_the_end_a_missing_suit_tile_goes_first():
    # Ready except for one 筒, with the wall almost empty.
    game = my_turn(READY[:12] + [20, 13], ["discard"], drawn=13, remaining=5)
    top = best(state_for(game))

    assert top.action.tile == 20  # keeping it would mean 花猪


def test_claim_ranking_pungs_only_when_it_helps():
    game = make_game(phase="claim", claim=16, claimKind="discard")
    game["options"] = ["pung", "pass"]
    # 123 456 万, two pairs and loose tiles: a pung of 八条 brings the hand closer.
    game["players"][0]["hand"] = [0, 1, 2, 3, 4, 5, 16, 16, 10, 10, 7, 12, 14]
    assert best(state_for(game)).action.kind == "pung"

    # A ready hand of sequences: a pung would break it up.
    game["players"][0]["hand"] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 14, 15, 16, 16]
    assert best(state_for(game)).action.kind == "pass"


# --- Bots -------------------------------------------------------------------


def test_l0_never_wins_and_clears_the_missing_suit_first():
    rng = random.Random(1)
    bot = L0Bot()
    state = state_for(my_turn(READY + [13], ["discard", "win"], drawn=13))
    assert bot.choose(state, legal_actions(state), rng).kind == "discard"

    claim = make_game(phase="claim", claim=13, claimKind="discard")
    claim["options"] = ["win", "pass"]
    state = state_for(claim)
    assert bot.choose(state, legal_actions(state), rng).kind == "pass"

    state = state_for(my_turn(READY[:12] + [20, 21], ["discard"], drawn=21))
    for _ in range(10):
        assert bot.choose(state, legal_actions(state), rng).tile in (20, 21)


def test_l1_takes_the_lowest_shanten_then_the_most_useful_tiles():
    hand = [0, 1, 2, 3, 4, 5, 6, 7, 8, 13, 14, 15, 16, 17]
    state = state_for(my_turn(hand, ["discard"], drawn=17))
    action = L1Bot().choose(state, legal_actions(state), random.Random(1))

    # 五条 and 九条 both keep the hand ready with six tiles; the first one wins.
    assert action.tile == 13
    assert make_bot("L2").name == "L2"
    with pytest.raises(ValueError):
        make_bot("L9")


# --- Validator --------------------------------------------------------------

IDS = ["a0", "a1", "a2", "a3"]


def test_a_good_agent_answer_passes():
    text = (
        '{"agent": "attack", "ranking": ["a2", "a0", "a1"], '
        '"why": "进张最多", "confidence": "medium"}'
    )
    answer = parse_agent_answer(text, IDS)

    assert answer.ranking == ["a2", "a0", "a1"]
    assert answer.confidence == "medium"
    # With two candidates, the ranking has two entries.
    short = '{"ranking": ["a1", "a0"], "why": "先过", "confidence": "low"}'
    assert parse_agent_answer(short, ["a0", "a1"]).ranking == ["a1", "a0"]


@pytest.mark.parametrize(
    "text",
    [
        "弃九万",  # not JSON
        '["a0", "a1", "a2"]',  # not an object
        '{"ranking": ["a0", "a1"], "why": "x", "confidence": "low"}',  # too short
        '{"ranking": ["a0", "a0", "a1"], "why": "x", "confidence": "low"}',  # twice
        '{"ranking": ["a0", "a1", "a9"], "why": "x", "confidence": "low"}',  # unknown
        '{"ranking": "a0", "why": "x", "confidence": "low"}',
        '{"ranking": ["a0", "a1", "a2"], "confidence": "low"}',  # no why
        '{"ranking": ["a0", "a1", "a2"], "why": "x", "confidence": "sure"}',
    ],
)
def test_a_bad_agent_answer_is_refused(text):
    with pytest.raises(InvalidAnswer):
        parse_agent_answer(text, IDS)


def test_lead_answer_must_choose_one_of_its_candidates():
    good = '{"agent": "lead", "choice": "a3", "why": "先守", "confidence": "high"}'
    assert parse_lead_answer(good, ["a1", "a3"]).choice == "a3"

    with pytest.raises(InvalidAnswer):
        parse_lead_answer(good, ["a1", "a2"])


def test_a_reason_that_is_too_long_is_cut_not_refused():
    reason = "长" * 45
    text = f'{{"ranking": ["a0", "a1", "a2"], "why": "{reason}", "confidence": "low"}}'

    assert parse_agent_answer(text, IDS).why == "长" * 30
