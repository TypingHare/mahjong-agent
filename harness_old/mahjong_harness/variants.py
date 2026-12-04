"""Variants of the LLM agent that the evaluation compares with each other.

See docs/evaluation.zh.md, section 7. Each variant is a decider for one seat:

    A              the full harness: role agents in parallel, then the lead agent
    B              one "full" agent answers each decision with one call
    D              two full agents answer at the same time; ranks are added up
    A-observer     A without the observer agent (the two-line checklist instead)
    A-environment  A without the 【环境】 section in the prompts
    A-lead         A with the lead agent replaced by adding up the ranks
    A-fixed        A with the fixed rule (clear the missing suit) given to the LLM
    A-defense      A without the defense agent: the attack (or claim) agent
                   decides alone, so the lead agent is never asked either

Configuration C (no LLM) is the baseline bot L2 and needs no class here.

What stays the same in every variant, so that only the way of deciding
differs: the gate, the fixed rule, the validator, the backup move, the
observer, the plan and its reviews, the models and the time limits.

The full agent of B and D has no role. It is shown, for every candidate, the
facts the attack (or claim) agent sees and the facts the defense agent sees.
Its prompt is put together here from the two existing prompts, so
`prompts.py` did not have to change for an experiment. If B or D is kept after
the evaluation, the full agent should become a normal role in `prompts.py`.
"""

from __future__ import annotations

import asyncio
import time
from typing import Any

from mahjong_harness.actions import LegalActions
from mahjong_harness.agents import (
    AgentResult,
    DeciderError,
    LLMDecider,
    _live_after,
    _steps_after,
    pick_roles,
    rank_sum,
)
from mahjong_harness.harness import Choice
from mahjong_harness.prompts import (
    PROMPT_VERSION,
    ROLES,
    Prompt,
    agent_system_prompt,
    build_agent_prompt,
    others_section,
)
from mahjong_harness.state import SeatState

# The role name of the full agent in the decision log.
FULL_ROLE = "full"
FULL_TITLE = "牌手"
# The one question of the full agent, on my turn and on another player's tile.
FULL_QUESTIONS = {
    "attack": "这一步怎么打？既要让我尽快胡牌或胡得大，也要不容易放炮。",
    "claim": "应该碰、杠，还是过？既要让我的牌更好，也要不容易放炮。",
}
_CANDIDATES = "【候选】"
_QUESTION = "【问题】"


def build_full_prompt(
    state: SeatState,
    legal: LegalActions,
    plan_steps: int | None = None,
    environment: bool = True,
) -> Prompt:
    """Build the prompt of the full agent for a discard or a claim.

    It starts from the attack agent's prompt (the claim agent's on another
    player's tile) and adds what only the defense agent is shown: the section
    【其他玩家】, and the safety facts under every candidate. All candidates are
    shown; the full agent is not limited to the discards that keep the hand as
    close to ready, as the defense agent is.
    """
    assert state.game is not None and state.me is not None
    first = "claim" if state.game["phase"] == "claim" else "attack"
    main = build_agent_prompt(state, legal, first, plan_steps, environment)
    guard = build_agent_prompt(state, legal, "defense", plan_steps, environment)

    # The prompt is a list of sections with a blank line between them. Find
    # the candidates and the question, which are replaced below.
    sections = main.user.split("\n\n")
    at = next(i for i, text in enumerate(sections) if text.startswith(_CANDIDATES))
    if not sections[-1].startswith(_QUESTION):
        raise ValueError("the agent prompt does not end with its question")
    title = sections[at].split("\n", 1)[0]
    lines = {
        action.id: f"{main.lines[action.id]}\n  放炮的风险：{guard.lines[action.id]}"
        for action in legal.actions
    }
    candidates = (
        title + "\n" + "\n".join(f"- {a.id} {lines[a.id]}" for a in legal.actions)
    )
    question = FULL_QUESTIONS[first]
    sections[at : at + 1] = [others_section(state), candidates]
    sections[-1] = _QUESTION + question + "选出最好的 3 个，从好到坏。"

    # The same rules and answer format as a role agent, under another title.
    role_title, role_question = ROLES[first]
    system = (
        agent_system_prompt(first, state.me)
        .replace(role_title, FULL_TITLE)
        .replace(role_question, question)
        .replace(f'"agent": "{first}"', f'"agent": "{FULL_ROLE}"')
    )
    return Prompt(
        role=FULL_ROLE,
        system=system,
        user="\n\n".join(sections),
        ids=[action.id for action in legal.actions],
        lines=lines,
        question=question,
    )


class FullAgentDecider(LLMDecider):
    """Configuration B: one agent with all the facts answers each decision.

    `copies` is how many full agents are asked at the same time. With two
    (configuration D), a different first choice is settled by adding up the
    ranks. There is no lead agent.
    """

    name = "B"
    copies = 1

    async def decide(self, state: SeatState, legal: LegalActions) -> Choice:
        started = time.monotonic()
        roles = pick_roles(state, legal)
        steps = self._plan_steps(state)
        if roles[0] in ("attack", "claim"):
            prompt = build_full_prompt(state, legal, steps, self.environment)
        else:
            # The exchange, the missing suit and a possible win are already
            # one question for one agent in configuration A.
            prompt = build_agent_prompt(state, legal, roles[0], steps, self.environment)
        results: list[AgentResult] = await asyncio.gather(
            *(self._ask_agent(prompt, started) for _ in range(self.copies))
        )
        # The same fields as configuration A writes (see `LLMDecider.decide`),
        # so that the diagnosis reads these logs too.
        detail: dict[str, Any] = {
            "prompt_version": PROMPT_VERSION,
            "variant": self.name,
            "agents": [result.log() for result in results],
            "steps": _steps_after(state, legal),
            "plan": None
            if state.plan is None
            else {
                "text": state.plan.text,
                "target": state.plan.target,
                "suit": state.plan.suit,
                "reviews": state.plan.reviews,
            },
            "live": _live_after(state, legal),
        }
        valid = [result for result in results if result.answer]
        if not valid:
            errors = "; ".join(f"{r.prompt.role}: {r.error}" for r in results)
            raise DeciderError(f"no agent gave a valid answer ({errors})", detail)

        rankings = [result.answer.ranking for result in valid if result.answer]
        if len(rankings) == 1:
            detail["decided_by"] = "single"
            choice = rankings[0][0]
        elif rankings[0][0] == rankings[1][0]:
            detail["decided_by"] = "agree"
            choice = rankings[0][0]
        else:
            detail["decided_by"] = "rank_sum"
            order = [action.id for action in legal.actions]
            choice = rank_sum(rankings[0], rankings[1], order)

        if roles == ["missing"]:
            self._write_first_plan(state, valid[0].raw)
        return Choice(choice, detail)


class TwoFullAgentsDecider(FullAgentDecider):
    """Configuration D: two full agents without roles; ranks are added up."""

    name = "D"
    copies = 2


class RankSumDecider(LLMDecider):
    """Configuration A without the lead agent: the ranks are added up instead."""

    name = "A-lead"

    async def _ask_lead(
        self,
        state: SeatState,
        legal: LegalActions,
        valid: list[AgentResult],
        steps: int | None,
        started: float,
        detail: dict[str, Any],
    ) -> str:
        first, second = (result.answer.ranking for result in valid if result.answer)
        detail.update(decided_by="rank_sum", lead={"error": "the lead agent is off"})
        return rank_sum(first, second, [action.id for action in legal.actions])


class NoDefenseDecider(LLMDecider):
    """Configuration A without the defense agent.

    Under a threat, configuration A asks the defense agent next to the attack
    (or claim) agent, and the lead agent when their first choices differ. Here
    the defense agent is left out, so every decision has one small agent and
    the lead agent has nothing to settle.
    """

    name = "A-defense"

    def _roles(self, state: SeatState, legal: LegalActions) -> list[str]:
        return [role for role in pick_roles(state, legal) if role != "defense"]


# Variant name -> (decider class, settings that differ from `.env`).
VARIANTS: dict[str, tuple[type[LLMDecider], dict[str, Any]]] = {
    "A": (LLMDecider, {}),
    "B": (FullAgentDecider, {}),
    "D": (TwoFullAgentsDecider, {}),
    "A-observer": (LLMDecider, {"observer": False}),
    "A-environment": (LLMDecider, {"environment": False}),
    "A-lead": (RankSumDecider, {}),
    "A-fixed": (LLMDecider, {"fixed_rules": False}),
    "A-defense": (NoDefenseDecider, {}),
}
