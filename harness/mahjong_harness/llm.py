"""The connection to the LLM.

The agents talk to an `LLMClient`: they give it a system prompt and a user
prompt, and get the answer text back. Two clients exist:

- `OpenAIClient` calls the OpenAI API. The key and the model name come from
  the configuration (`.env`). The key is never logged and never put into a
  prompt.
- `ScriptedLLM` answers from a function. The tests use it, so they need no
  key and cost nothing.

A call may offer the model one tool (`Tool`). The model then either answers
at once, or asks for the tool; the client runs it and asks again with the
result. That second request sends the whole prompt again, so a call that uses
the tool costs about twice as much (decision D-30).

`OpenAIClient` was written against version 3.60 of the `openai` library. Calls
without a tool use the Chat Completions API. Calls with a tool use the
Responses API, because OpenAI's reasoning models accept tools only there.
"""

from __future__ import annotations

import asyncio
import json
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any, Protocol


class LLMError(Exception):
    """The LLM gave no usable answer: a timeout, a network error, an API error."""


@dataclass(frozen=True)
class Tool:
    """One function the model may call before it answers."""

    name: str
    description: str  # tells the model what the tool does and when to use it
    parameters: dict[str, Any]  # JSON schema of the arguments
    # Runs the tool: arguments in, the text shown to the model out.
    run: Callable[[dict[str, Any]], Awaitable[str]]


@dataclass(frozen=True)
class ToolCall:
    """One use of the tool: what the model asked for and what it was told."""

    arguments: dict[str, Any]
    result: str


@dataclass(frozen=True)
class LLMReply:
    """One answer from the LLM."""

    text: str
    ms: float  # how long the call took, all requests together
    input_tokens: int = 0
    output_tokens: int = 0
    # Filled only when a tool was offered: how the model used it, and how
    # many requests the answer took (2 when the tool was used).
    tool_calls: tuple[ToolCall, ...] = ()
    requests: int = 1


class LLMClient(Protocol):
    """Anything that can answer a prompt."""

    async def complete(
        self,
        system: str,
        user: str,
        timeout_s: float,
        tool: Tool | None = None,
        total_s: float | None = None,
    ) -> LLMReply:
        """Return the answer. Raise `LLMError` on a timeout or an API failure.

        `timeout_s` is the limit for one request. With a tool there can be
        two requests; `total_s` is then the limit for both together, and for
        running the tool. Without `total_s` that limit is twice `timeout_s`.
        """
        ...


def _next_limit(deadline: float, timeout_s: float) -> float:
    """Return the time limit for the next request of a call with a tool.

    `deadline` is a `time.perf_counter()` value: the moment the whole call
    must be over. Raises `LLMError` when that moment has passed.
    """
    left = deadline - time.perf_counter()
    if left <= 0:
        raise LLMError("no time left for the next request of a call with a tool")
    return min(timeout_s, left)


def _arguments(text: str) -> dict[str, Any]:
    """Read the arguments of a tool call; anything unreadable is no arguments."""
    try:
        data = json.loads(text)
    except (TypeError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


class OpenAIClient:
    """Calls an OpenAI chat model and asks for a JSON object."""

    def __init__(
        self, api_key: str, model: str, reasoning_effort: str = "", *, sdk: Any = None
    ) -> None:
        # Imported here so the rest of the harness works without the library.
        self.model = model
        # Extra settings for the call. An empty reasoning effort is not sent,
        # because models without the setting reject it.
        self._extra = {"reasoning_effort": reasoning_effort} if reasoning_effort else {}
        # No automatic retries: the harness has its own repair and backup
        # steps, and a hidden retry would break the time limits.
        if sdk is None:
            from openai import AsyncOpenAI

            sdk = AsyncOpenAI(api_key=api_key, max_retries=0)
        self._client = sdk

    async def _request(self, call: Awaitable[Any], timeout_s: float) -> Any:
        """Wait for one API request and turn every failure into `LLMError`."""
        try:
            return await asyncio.wait_for(call, timeout=timeout_s)
        except TimeoutError as error:
            raise LLMError(f"no answer within {timeout_s:.1f} s") from error
        except Exception as error:  # noqa: BLE001 - every API failure is one case
            # The type says what went wrong (wrong key, unknown model, a
            # setting the model rejects). The start of the API's own message
            # helps to fix it; it never contains the key.
            detail = str(getattr(error, "message", "") or "")[:200]
            raise LLMError(
                f"API call failed: {type(error).__name__} {detail}".strip()
            ) from error

    async def complete(
        self,
        system: str,
        user: str,
        timeout_s: float,
        tool: Tool | None = None,
        total_s: float | None = None,
    ) -> LLMReply:
        if tool is not None:
            return await self._complete_with_tool(
                system, user, timeout_s, tool, total_s
            )
        started = time.perf_counter()
        response = await self._request(
            self._client.chat.completions.create(
                model=self.model,
                messages=[
                    {"role": "system", "content": system},
                    {"role": "user", "content": user},
                ],
                response_format={"type": "json_object"},
                timeout=timeout_s,
                **self._extra,
            ),
            timeout_s,
        )
        usage = response.usage
        return LLMReply(
            text=response.choices[0].message.content or "",
            ms=(time.perf_counter() - started) * 1000,
            input_tokens=usage.prompt_tokens if usage else 0,
            output_tokens=usage.completion_tokens if usage else 0,
        )

    async def _complete_with_tool(
        self,
        system: str,
        user: str,
        timeout_s: float,
        tool: Tool,
        total_s: float | None = None,
    ) -> LLMReply:
        """Answer with one tool on offer, through the Responses API.

        First request: the prompt and the tool. If the model asks for the
        tool, it is run and a second request carries the result; the model
        must then answer. OpenAI keeps the first response for the second
        request (`previous_response_id`), and bills the whole prompt again.

        Both requests share one deadline (`total_s` from the start): the
        second request gets what the first one and the tool left over, and
        never more than `timeout_s`.
        """
        started = time.perf_counter()
        deadline = started + (2 * timeout_s if total_s is None else total_s)
        settings: dict[str, Any] = {
            "model": self.model,
            "tools": [
                {
                    "type": "function",
                    "name": tool.name,
                    "description": tool.description,
                    "parameters": tool.parameters,
                    "strict": True,
                }
            ],
            "text": {"format": {"type": "json_object"}},
        }
        if self._extra:
            settings["reasoning"] = {"effort": self._extra["reasoning_effort"]}

        limit = _next_limit(deadline, timeout_s)
        first = await self._request(
            self._client.responses.create(
                input=[
                    {"role": "system", "content": system},
                    {"role": "user", "content": user},
                ],
                timeout=limit,
                **settings,
            ),
            limit,
        )
        tokens = [0, 0]

        def count(response: Any) -> None:
            if response.usage:
                tokens[0] += response.usage.input_tokens
                tokens[1] += response.usage.output_tokens

        count(first)
        asked = [item for item in first.output if item.type == "function_call"]
        calls = []
        final = first
        if asked:
            results = []
            for item in asked:
                arguments = _arguments(item.arguments)
                result = await tool.run(arguments)
                calls.append(ToolCall(arguments, result))
                results.append(
                    {
                        "type": "function_call_output",
                        "call_id": item.call_id,
                        "output": result,
                    }
                )
            limit = _next_limit(deadline, timeout_s)
            final = await self._request(
                self._client.responses.create(
                    previous_response_id=first.id,
                    input=results,
                    tool_choice="none",
                    timeout=limit,
                    **settings,
                ),
                limit,
            )
            count(final)
        return LLMReply(
            text=final.output_text or "",
            ms=(time.perf_counter() - started) * 1000,
            input_tokens=tokens[0],
            output_tokens=tokens[1],
            tool_calls=tuple(calls),
            requests=2 if asked else 1,
        )


# A test function: (system prompt, user prompt) -> answer text. When a tool is
# on offer, it may return a dict instead: the arguments of a tool call.
Script = Callable[[str, str], str | dict[str, Any] | Awaitable[str]]


class ScriptedLLM:
    """An `LLMClient` for tests: a function writes every answer.

    `calls` keeps every prompt it was given, so a test can check what the
    agents were shown. After a tool call the function is asked again; the
    tool's result is then at the end of the user prompt.
    """

    def __init__(self, script: Script) -> None:
        self.script = script
        self.calls: list[tuple[str, str]] = []

    async def _ask(self, system: str, user: str, timeout_s: float) -> Any:
        self.calls.append((system, user))

        async def answer() -> Any:
            result = self.script(system, user)
            return await result if asyncio.iscoroutine(result) else result

        try:
            return await asyncio.wait_for(answer(), timeout=timeout_s)
        except TimeoutError as error:
            raise LLMError(f"no answer within {timeout_s:.1f} s") from error

    async def complete(
        self,
        system: str,
        user: str,
        timeout_s: float,
        tool: Tool | None = None,
        total_s: float | None = None,
    ) -> LLMReply:
        started = time.perf_counter()
        if tool is None:
            text = await self._ask(system, user, timeout_s)
            return LLMReply(text=text, ms=(time.perf_counter() - started) * 1000)
        # The same shared deadline as in `OpenAIClient._complete_with_tool`.
        deadline = started + (2 * timeout_s if total_s is None else total_s)
        text = await self._ask(system, user, _next_limit(deadline, timeout_s))
        calls = []
        if isinstance(text, dict):
            result = await tool.run(text)
            calls.append(ToolCall(text, result))
            text = await self._ask(
                system, user + "\n\n" + result, _next_limit(deadline, timeout_s)
            )
        return LLMReply(
            text=text,
            ms=(time.perf_counter() - started) * 1000,
            tool_calls=tuple(calls),
            requests=1 + len(calls),
        )
