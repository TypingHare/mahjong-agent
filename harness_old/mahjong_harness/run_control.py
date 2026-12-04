"""Run control: money limits, and stopping the LLM when it keeps failing.

See docs/agent/agent-behavior.zh.md, section 8.3.

- Each game has a budget (`GAME_BUDGET_USD`). When it is used up, the LLM is
  not called again in that game and decisions use the backup move.
- Each batch of games has a budget (`BATCH_BUDGET_USD`). When it is used up,
  the batch must stop.
- When two decisions in a row fail (they fell back to the backup move), the
  LLM is turned off and the operator is told. It stays off until `resume()`.

"The LLM is turned off" never means "the seat stops playing": the server does
not pause, so the harness keeps answering with the backup move.

`MeteredClient` wraps a real LLM client and knows the prices of its model.
Every call goes through one, so the observer and the plan review are counted
and limited too. Several clients (a cheap model and a stronger one) can share
one `RunControl`.
"""

from __future__ import annotations

import sys

from mahjong_harness.llm import LLMClient, LLMError, LLMReply, Tool

# Tokens set aside for a call before its real size is known. Larger than any
# prompt the harness writes, so a call cannot start that the budget cannot pay.
RESERVED_INPUT_TOKENS = 3000
RESERVED_OUTPUT_TOKENS = 1000
# This many failed decisions in a row turn the LLM off.
FAILURES_TO_STOP = 2


class RunControl:
    """Tracks the spending and the failures of a game and of a batch."""

    def __init__(self, game_budget_usd: float, batch_budget_usd: float) -> None:
        self.game_budget_usd = game_budget_usd
        self.batch_budget_usd = batch_budget_usd
        self.game_spent = 0.0
        self.batch_spent = 0.0
        self._reserved = 0.0
        # The largest amount any client sets aside for one call. A new
        # decision is allowed only while the budgets can still pay it.
        self.one_call = 0.0
        self.failures_in_a_row = 0
        # Why the LLM was turned off, or "" while it is on.
        self.stopped = ""
        self.calls = 0
        self.input_tokens = 0
        self.output_tokens = 0

    @property
    def batch_exhausted(self) -> bool:
        """True when the batch budget cannot pay one more call: the batch must stop."""
        return self.batch_spent + self.one_call > self.batch_budget_usd

    @property
    def llm_allowed(self) -> bool:
        """True while the LLM may be called for a new decision."""
        return (
            not self.stopped
            and not self.batch_exhausted
            and self.game_spent + self.one_call <= self.game_budget_usd
        )

    def start_game(self) -> None:
        """Begin a new game: its budget starts again from zero."""
        self.game_spent = 0.0

    def reserve(self, amount: float) -> None:
        """Set money aside for one call, or raise `LLMError` if none is left."""
        if self.stopped:
            raise LLMError(f"the LLM is turned off: {self.stopped}")
        if self.game_spent + self._reserved + amount > self.game_budget_usd:
            raise LLMError("the budget of this game is used up")
        if self.batch_spent + self._reserved + amount > self.batch_budget_usd:
            raise LLMError("the budget of this batch is used up")
        self._reserved += amount

    def settle(
        self, reserved: float, spent: float, input_tokens: int, output_tokens: int
    ) -> None:
        """Replace a reservation by the real cost of the call.

        A call that failed or was cancelled is settled with zero here. The API
        may still have charged for it, so the true bill can be a little higher
        than this record.
        """
        self._reserved = max(0.0, self._reserved - reserved)
        self.game_spent += spent
        self.batch_spent += spent
        self.calls += 1
        self.input_tokens += input_tokens
        self.output_tokens += output_tokens

    def decision_done(self, source: str, reason: str = "") -> None:
        """Record how a decision was made, and stop the LLM after repeated failures.

        `source` is the decision log's value: "llm", "backup", "gate" or "bot".
        A backup move that was used because the LLM was already off, or because
        the money ran out, is not a new failure.
        """
        if source == "llm":
            self.failures_in_a_row = 0
        elif source == "backup" and self.llm_allowed:
            self.failures_in_a_row += 1
            if self.failures_in_a_row >= FAILURES_TO_STOP:
                self.stop(f"{FAILURES_TO_STOP} decisions in a row failed: {reason}")

    def stop(self, reason: str) -> None:
        """Turn the LLM off and tell the operator."""
        self.stopped = reason
        print(
            f"[run control] the LLM is turned off: {reason}. "
            "The seat keeps playing with backup moves.",
            file=sys.stderr,
        )

    def resume(self) -> None:
        """The operator turns the LLM on again."""
        self.stopped = ""
        self.failures_in_a_row = 0


class MeteredClient:
    """An `LLMClient` that counts the cost of every call and obeys the limits.

    The prices are those of this client's model, in US dollars for one million
    tokens.
    """

    def __init__(
        self,
        client: LLMClient,
        control: RunControl,
        input_price: float,
        output_price: float,
    ) -> None:
        self.client = client
        self.control = control
        self.input_price = input_price
        self.output_price = output_price
        self.calls = 0
        self.spent = 0.0
        self._one_call = self.cost(RESERVED_INPUT_TOKENS, RESERVED_OUTPUT_TOKENS)
        control.one_call = max(control.one_call, self._one_call)

    def cost(self, input_tokens: int, output_tokens: int) -> float:
        """Return the price of a call in US dollars."""
        return (
            input_tokens * self.input_price + output_tokens * self.output_price
        ) / 1_000_000

    async def complete(
        self,
        system: str,
        user: str,
        timeout_s: float,
        tool: Tool | None = None,
        total_s: float | None = None,
    ) -> LLMReply:
        # A call that may use a tool can take two requests: set aside twice
        # the money.
        requests = 2 if tool is not None else 1
        reserved = self._one_call * requests
        self.control.reserve(reserved)
        used = (0, 0)
        try:
            if tool is None:
                reply = await self.client.complete(system, user, timeout_s)
            else:
                reply = await self.client.complete(
                    system, user, timeout_s, tool, total_s
                )
            used = (reply.input_tokens, reply.output_tokens)
            requests = reply.requests
            return reply
        finally:
            # Also runs when the call fails or is cancelled.
            spent = self.cost(*used)
            self.calls += requests
            self.spent += spent
            self.control.settle(reserved, spent, *used)
