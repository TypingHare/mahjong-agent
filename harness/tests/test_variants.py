"""Tests for the agent variants the evaluation compares (configurations B, D
and A without the lead agent; docs/evaluation.zh.md, section 7).

A scripted LLM stands in for the real one.
"""

import asyncio

from mahjong_harness.actions import legal_actions
from mahjong_harness.agents import LLMDecider
from mahjong_harness.llm import ScriptedLLM
from mahjong_harness.prompts import build_agent_prompt
from mahjong_harness.variants import (
    FULL_TITLE,
    VARIANTS,
    FullAgentDecider,
    NoDefenseDecider,
    RankSumDecider,
    TwoFullAgentsDecider,
    build_full_prompt,
)
from tests.test_agents import FORBIDDEN, answer, candidate_ids, role_script, threat_turn
from tests.test_state_actions import READY, make_game, my_turn, state_for


def decide(decider: LLMDecider, state):
    return asyncio.run(decider.decide(state, legal_actions(state)))


def pung_offer():
    """Return a state where I may pung another player's discard."""
    claim = make_game(phase="claim", claim=13, claimKind="discard")
    claim["options"] = ["pung", "pass"]
    claim["players"][0]["hand"] = READY[:11] + [13, 13]
    return state_for(claim)


def test_full_prompt_compares_concealed_kong_with_preserving_dragon_pairs():
    # Four 8 circles and three other pairs. Keep the fourth tile concealed
    # to count it as two pairs, or declare it for six points.
    hand = [1, 6, 7, 7, 8, 18, 18, 19, 24, 24, 25, 25, 25, 25]
    game = my_turn(hand, ["discard", "kong"], drawn=25)
    game["players"][0]["missing"] = 1
    state = state_for(game)
    legal = legal_actions(state)
    prompt = build_full_prompt(state, legal)
    section = prompt.user.split("【杠与不杠】")[1].split("\n\n")[0]
    assert "龙七对（保留手中四张）还差 1 步听牌" in section
    assert "暗杠 八筒：还差 2 步听牌" in section
    assert "本步杠收入 6，若流局未听共退 6 分" in section
    assert candidate_ids(prompt.user) == prompt.ids
    assert state.game["players"][0]["hand"] == hand
    assert not state.game["players"][0]["melds"]


def test_the_full_agent_sees_what_both_advisors_see():
    state = state_for(threat_turn())
    legal = legal_actions(state)
    attack = build_agent_prompt(state, legal, "attack")
    defense = build_agent_prompt(state, legal, "defense")

    prompt = build_full_prompt(state, legal)

    assert prompt.role == "full"
    # Every legal action is a candidate, in the order of the legal list.
    assert prompt.ids == [action.id for action in legal.actions]
    assert candidate_ids(prompt.user) == prompt.ids
    for action in legal.actions:
        assert attack.lines[action.id] in prompt.user
        assert "放炮的风险：" + defense.lines[action.id] in prompt.user
    # The section only the defense agent is shown.
    assert "【其他玩家】" in prompt.user
    assert prompt.user.index("【其他玩家】") < prompt.user.index("【候选】")
    # One question at the end, and no role of configuration A.
    assert prompt.user.count("【问题】") == 1
    assert prompt.user.rstrip().endswith("选出最好的 3 个，从好到坏。")
    assert FULL_TITLE in prompt.system
    assert "进攻顾问" not in prompt.system and "防守顾问" not in prompt.system
    assert '"agent": "full"' in prompt.system
    # Facts only: none of the code's own judgement.
    assert not any(word in prompt.system + prompt.user for word in FORBIDDEN)


def test_the_full_agent_prompt_for_a_pung():
    state = pung_offer()
    legal = legal_actions(state)

    prompt = build_full_prompt(state, legal)

    assert "碰杠顾问" not in prompt.system and "应该碰、杠，还是过" in prompt.system
    assert "【刚发生】" in prompt.user and "【常识提醒】" in prompt.user
    for action in legal.actions:
        assert "放炮的风险：" in prompt.lines[action.id]
    assert prompt.user.count("【问题】") == 1


def test_configuration_b_asks_one_agent_once():
    llm = ScriptedLLM(lambda system, user: answer(["a13", "a12", "a0"]))
    state = state_for(threat_turn())

    choice = decide(FullAgentDecider(llm), state)

    # Configuration A asks the attack and the defense agent here.
    assert len(llm.calls) == 1
    assert FULL_TITLE in llm.calls[0][0]
    assert choice.action_id == "a13"
    assert choice.detail["decided_by"] == "single"
    assert choice.detail["variant"] == "B"
    assert [agent["role"] for agent in choice.detail["agents"]] == ["full"]


def test_configuration_b_keeps_the_single_questions_of_configuration_a():
    asked: list[str] = []

    def script(system: str, user: str) -> str:
        asked.append(system)
        plan = {"target": "ordinary", "suit": None, "text": "尽快胡一个平胡"}
        return answer(candidate_ids(user)[:3], plan=plan)

    state = state_for(make_game(phase="missing", key="hand-1/4", options=["missing"]))
    decide(FullAgentDecider(ScriptedLLM(script)), state)

    # The missing suit is already one question for the planning agent.
    assert len(asked) == 1 and "规划顾问" in asked[0]
    assert state.plan is not None and state.plan.target == "ordinary"


def test_configuration_d_adds_up_the_ranks_of_two_full_agents():
    rankings = iter([["a12", "a13", "a0"], ["a13", "a12", "a0"]])
    llm = ScriptedLLM(lambda system, user: answer(next(rankings)))
    state = state_for(threat_turn())

    choice = decide(TwoFullAgentsDecider(llm), state)

    # Two calls, the same prompt, and no lead agent.
    assert len(llm.calls) == 2 and llm.calls[0] == llm.calls[1]
    assert all("玩家本人" not in system for system, _ in llm.calls)
    assert choice.detail["decided_by"] == "rank_sum"
    # Both totals are 3; the first agent's first choice wins the tie.
    assert choice.action_id == "a12"

    agree = ScriptedLLM(lambda system, user: answer(["a13", "a12", "a0"]))
    choice = decide(TwoFullAgentsDecider(agree), state)
    assert choice.detail["decided_by"] == "agree" and choice.action_id == "a13"


def test_configuration_d_uses_the_answer_of_the_agent_that_did_answer():
    calls = iter(range(10))

    def script(system: str, user: str) -> str:
        # The first agent fails, and its one repair fails too.
        if next(calls) == 0 or "【修复】" in user:
            return "not json"
        return answer(["a13", "a12", "a0"])

    llm = ScriptedLLM(script)

    choice = decide(TwoFullAgentsDecider(llm), state_for(threat_turn()))

    assert len(llm.calls) == 3
    assert choice.action_id == "a13" and choice.detail["decided_by"] == "single"
    assert [agent["ok"] for agent in choice.detail["agents"]] == [False, True]


def test_without_the_lead_agent_the_ranks_are_added_up():
    llm = ScriptedLLM(
        role_script(
            attack=answer(["a12", "a0", "a1"]),
            defense=answer(["a13", "a12"]),
            lead=lambda user: 1 / 0,  # must never be asked
        )
    )

    choice = decide(RankSumDecider(llm), state_for(threat_turn()))

    assert len(llm.calls) == 2
    assert choice.detail["decided_by"] == "rank_sum"
    # a12: first and second place (3). a13: not ranked and first (5).
    assert choice.action_id == "a12"


def test_without_the_defense_agent_the_attack_agent_decides_alone():
    llm = ScriptedLLM(
        role_script(
            attack=answer(["a12", "a0", "a1"]),
            defense=lambda user: 1 / 0,  # must never be asked
            lead=lambda user: 1 / 0,  # nothing to settle
        )
    )

    # Configuration A asks the attack and the defense agent here.
    choice = decide(NoDefenseDecider(llm), state_for(threat_turn()))

    assert len(llm.calls) == 1
    assert choice.action_id == "a12"
    assert choice.detail["decided_by"] == "single"
    assert [agent["role"] for agent in choice.detail["agents"]] == ["attack"]


def test_without_the_defense_agent_a_pung_is_one_question():
    llm = ScriptedLLM(lambda system, user: answer(["a0", "a1"]))
    state = pung_offer()
    ids = [action.id for action in legal_actions(state).actions]

    choice = decide(NoDefenseDecider(llm), state)

    assert len(llm.calls) == 1
    assert choice.action_id in ids
    assert [agent["role"] for agent in choice.detail["agents"]] == ["claim"]


def test_the_variant_list_matches_the_evaluation_plan():
    assert set(VARIANTS) >= {"A", "B", "D", "A-observer", "A-environment", "A-lead"}
    assert VARIANTS["A-defense"] == (NoDefenseDecider, {})
    assert VARIANTS["A"] == (LLMDecider, {})
