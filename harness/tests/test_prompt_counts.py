"""Tests for how the prompts word the count of useful tiles (decision D-38).

The attack agent used to read "共 N 张没出现" as "N tiles short" and picked the
discard with the smallest number. The prompt now says which way it counts.
"""

from mahjong_harness.actions import legal_actions
from mahjong_harness.prompts import (
    ATTACK_HINTS,
    LEAD_COUNT_NOTE,
    PROMPT_VERSION,
    build_agent_prompt,
    build_lead_prompt,
)
from tests.test_agents import threat_turn
from tests.test_state_actions import READY, make_game, state_for


def attack_prompt(game):
    state = state_for(game)
    return build_agent_prompt(state, legal_actions(state), "attack")


def test_the_prompt_version_changed_with_the_wording():
    assert PROMPT_VERSION == "h3.8"


def test_a_candidate_names_the_useful_tiles_and_never_says_needed():
    prompt = attack_prompt(threat_turn())

    one_step = [line for line in prompt.lines.values() if "还差 1 步听牌" in line]
    assert one_step
    for line in one_step:
        # "有用的牌：…，共 N 张没出现" or "有用的牌 K 种，共 N 张没出现".
        assert "有用的牌" in line and "张没出现" in line
        assert "需要" not in line and "能让我近一步" not in line


def test_the_attack_agent_is_told_that_more_unseen_tiles_is_better():
    prompt = attack_prompt(threat_turn())

    assert ATTACK_HINTS in prompt.user
    assert "这个张数越多越好" in prompt.user
    assert "张数少不是“差得少”，而是机会少" in prompt.user
    # The reminder stands between the candidates and the question.
    assert (
        prompt.user.index("【候选】")
        < prompt.user.index("【常识提醒】")
        < prompt.user.index("【问题】")
    )
    # It keeps the choice open: a bigger pattern may be worth fewer tiles.
    assert "可以不选张数最多的" in prompt.user


def test_other_agents_do_not_get_the_reminder():
    state = state_for(threat_turn())
    legal = legal_actions(state)

    assert ATTACK_HINTS not in build_agent_prompt(state, legal, "defense").user


def test_the_lead_agent_is_told_how_to_read_the_count():
    state = state_for(threat_turn())
    legal = legal_actions(state)
    attack = build_agent_prompt(state, legal, "attack")
    defense = build_agent_prompt(state, legal, "defense")
    advisors = [(attack, ["a12", "a0"], "听九条"), (defense, ["a13", "a12"], "更安全")]

    prompt = build_lead_prompt(state, legal, advisors)

    assert LEAD_COUNT_NOTE in prompt.user
    assert prompt.user.index(LEAD_COUNT_NOTE) < prompt.user.index("【问题】")


def test_the_lead_agent_gets_no_note_for_a_pung():
    claim = make_game(phase="claim", claim=13, claimKind="discard")
    claim["options"] = ["pung", "pass"]
    claim["players"][0]["hand"] = READY[:11] + [13, 13]
    claim["players"][2]["melds"] = [{"size": 3, "tile": 3, "from": 1}]
    state = state_for(claim)
    legal = legal_actions(state)
    first = build_agent_prompt(state, legal, "claim")
    second = build_agent_prompt(state, legal, "defense")
    ids = [action.id for action in legal.actions]

    prompt = build_lead_prompt(
        state, legal, [(first, ids, "碰"), (second, ids[::-1], "过")]
    )

    assert LEAD_COUNT_NOTE not in prompt.user
