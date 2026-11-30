"""The gate: does this decision have a choice at all?

See docs/agent/agent-behavior.zh.md, section 4. The gate never makes a choice
for the LLM. It only catches the cases where there is nothing to choose.

Whether I may pung, kong or win is decided by the server and arrives as the
snapshot's `options`. The harness does not check the hand for that.
"""

from __future__ import annotations

from mahjong_harness.actions import LegalActions

# The four results of the gate.
NOTHING = "nothing"  # no action is possible: send nothing
SINGLE = "single"  # exactly one legal action: the code plays it
BACKUP = "backup"  # the LLM may not be called: use the backup move
DECIDE = "decide"  # two or more legal actions: ask the decider


def gate(legal: LegalActions, llm_allowed: bool = True) -> str:
    """Return what to do with one decision.

    `llm_allowed` is False when the budget is used up or run control has
    turned the LLM off (section 8.3).
    """
    if not legal.actions:
        return NOTHING
    if len(legal.actions) == 1:
        return SINGLE
    if not llm_allowed:
        return BACKUP
    return DECIDE
