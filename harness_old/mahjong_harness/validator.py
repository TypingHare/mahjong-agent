"""The validator: check an agent's answer for format and legality only.

See docs/agent/agent-behavior.zh.md, sections 6.4, 7.3 and 8.1. The validator
never changes a choice for a strategy reason (owner decision, 2026-11-28). An
answer that passes is used as it is, even when it looks like a bad move.

The answer formats:

    small agent: {"agent": "...", "ranking": ["a2", "a0", "a1"],
                  "why": "...", "confidence": "low" | "medium" | "high"}
    lead agent:  {"agent": "lead", "choice": "a5", "why": "...", "confidence": "..."}
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any

# How many candidates a small agent ranks at most (decision D-15, point 5).
RANKING_SIZE = 3
# Longest `why`, in characters.
WHY_LENGTH = 30
CONFIDENCE_LEVELS = ("low", "medium", "high")


class InvalidAnswer(ValueError):
    """An agent's answer cannot be used. The message says why."""


@dataclass(frozen=True)
class AgentAnswer:
    """A small agent's checked answer."""

    ranking: list[str]  # the best candidates, best first
    why: str
    confidence: str


@dataclass(frozen=True)
class LeadAnswer:
    """The lead agent's checked answer."""

    choice: str
    why: str
    confidence: str


def _parse_object(text: str) -> dict[str, Any]:
    """Parse the answer text as one JSON object."""
    try:
        data = json.loads(text)
    except (TypeError, ValueError) as error:
        raise InvalidAnswer(f"the answer is not JSON: {error}") from error
    if not isinstance(data, dict):
        raise InvalidAnswer("the answer is not a JSON object")
    return data


def _common_fields(data: dict[str, Any]) -> tuple[str, str]:
    """Check and return `why` and `confidence`."""
    why = data.get("why")
    if not isinstance(why, str) or not why.strip():
        raise InvalidAnswer("`why` is missing")
    # A reason that is too long is cut, not refused. It is only read by people
    # and by the lead agent, and refusing it cost a second call about one time
    # in five (decision D-22).
    why = why.strip()[:WHY_LENGTH]
    confidence = data.get("confidence")
    if confidence not in CONFIDENCE_LEVELS:
        raise InvalidAnswer("`confidence` must be low, medium or high")
    return why, confidence


def parse_agent_answer(text: str, candidate_ids: list[str]) -> AgentAnswer:
    """Check a small agent's answer against the candidates it was given.

    The ranking must hold the best three candidates (all of them when there
    are fewer), each one a real candidate `id`, none of them twice.
    """
    data = _parse_object(text)
    ranking = data.get("ranking")
    if not isinstance(ranking, list) or not all(isinstance(i, str) for i in ranking):
        raise InvalidAnswer("`ranking` must be a list of ids")
    expected = min(RANKING_SIZE, len(candidate_ids))
    if len(ranking) != expected:
        raise InvalidAnswer(f"`ranking` must have {expected} ids, got {len(ranking)}")
    if len(set(ranking)) != len(ranking):
        raise InvalidAnswer("`ranking` names the same id twice")
    unknown = [i for i in ranking if i not in candidate_ids]
    if unknown:
        raise InvalidAnswer(f"`ranking` has ids that are not candidates: {unknown}")
    why, confidence = _common_fields(data)
    return AgentAnswer(ranking=ranking, why=why, confidence=confidence)


def parse_lead_answer(text: str, candidate_ids: list[str]) -> LeadAnswer:
    """Check the lead agent's answer. Its choice must be one of its candidates."""
    data = _parse_object(text)
    choice = data.get("choice")
    if not isinstance(choice, str) or choice not in candidate_ids:
        raise InvalidAnswer("`choice` is not one of the candidates")
    why, confidence = _common_fields(data)
    return LeadAnswer(choice=choice, why=why, confidence=confidence)
