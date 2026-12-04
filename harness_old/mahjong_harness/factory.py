"""Build the LLM agents from the settings in `.env`.

Both ways to play (the local match and the real server) need the same wiring:
two metered clients that share one budget, and a decider that uses them.
"""

from __future__ import annotations

import random
from dataclasses import dataclass, field
from typing import Any

from mahjong_harness.agents import LLMDecider
from mahjong_harness.config import Config
from mahjong_harness.harness import Decider
from mahjong_harness.llm import OpenAIClient
from mahjong_harness.run_control import MeteredClient, RunControl
from mahjong_harness.strength import with_strength


@dataclass
class LLMSetup:
    """The shared parts behind every LLM seat of one run."""

    config: Config
    control: RunControl
    # The model for the small agents, and the stronger one for the lead agent,
    # the win-or-wait decision, pungs and kongs, and the plan.
    cheap: MeteredClient
    strong: MeteredClient
    deciders: list[LLMDecider] = field(default_factory=list)

    def make_decider(
        self,
        kind: type[LLMDecider] = LLMDecider,
        strength: str | None = None,
        rng: random.Random | None = None,
        **changes: Any,
    ) -> Decider:
        """Return a new decider for one seat. All seats share the budget.

        The evaluation compares variants of the agent: `kind` is the decider
        class of the variant, and `changes` replace settings from `.env`, for
        example `observer=False` (see `mahjong_harness/variants.py`).

        `strength` is the tier ("top", "senior" or "novice"); without it the
        tier of `.env` is used. Below the top tier the decider is wrapped in
        the strength switch, which plays a share of the steps itself; `rng`
        is the switch's random source (see `mahjong_harness/strength.py`).
        """
        config = self.config
        options: dict[str, Any] = {
            "call_timeout_s": config.call_timeout_ms / 1000,
            "decision_budget_s": config.decision_budget_ms / 1000,
            "environment": config.environment,
            "observer": config.observer,
            "strong_client": self.strong,
            "strong_timeout_s": config.lead_call_timeout_ms / 1000,
            "lead_tool": config.lead_tool,
        }
        decider = kind(self.cheap, **{**options, **changes})
        # The report reads the LLM decider itself, with or without the switch.
        self.deciders.append(decider)
        return with_strength(
            decider, strength or config.strength, rng, config.strength_own_error
        )

    def report(self) -> list[str]:
        """Return lines that sum up the calls, the tokens and the cost."""
        control = self.control
        lines = []
        if self.deciders:
            calls = sum(decider.calls for decider in self.deciders)
            watched = sum(decider.observations for decider in self.deciders)
            reviews = sum(decider.reviews for decider in self.deciders)
            lines.append(
                f"LLM calls: {calls} (observer {watched}, plan reviews {reviews})"
            )
        lines.append(
            f"tokens: {control.input_tokens:,} in, {control.output_tokens:,} out; "
            f"cost about ${control.batch_spent:.4f} at the prices in .env"
        )
        for role, model, meter in (
            ("small agents", self.config.model, self.cheap),
            ("lead agent", self.config.lead_model, self.strong),
        ):
            lines.append(
                f"  {role}, {model}: {meter.calls} calls, about ${meter.spent:.4f}"
            )
        if control.stopped:
            lines.append(f"the LLM was turned off: {control.stopped}")
        if control.batch_exhausted:
            lines.append("the batch budget was used up")
        return lines


def llm_setup(config: Config, *, client_factory=OpenAIClient) -> LLMSetup:
    """Create the budget and one metered client for each of the two roles."""
    control = RunControl(config.game_budget_usd, config.batch_budget_usd)
    cheap = MeteredClient(
        client_factory(config.openai_api_key, config.model, config.reasoning_effort),
        control,
        config.input_price,
        config.output_price,
    )
    strong = MeteredClient(
        client_factory(
            config.openai_api_key, config.lead_model, config.lead_reasoning_effort
        ),
        control,
        config.lead_input_price,
        config.lead_output_price,
    )
    return LLMSetup(config, control, cheap, strong)
