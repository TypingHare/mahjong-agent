"""Tests for the OpenAI client's tool round, with a stand-in for the API.

These check what the client sends and how it reads the answer. They cannot
show that the real API accepts the requests; one real call does that
(`uv run python -m mahjong_harness --call`).
"""

import asyncio
from types import SimpleNamespace
from typing import Any

import pytest

from mahjong_harness.llm import LLMError, OpenAIClient, ScriptedLLM, Tool


class FakeResponses:
    """Stands in for `client.responses`: replays answers, keeps the requests."""

    def __init__(self, answers: list[Any]) -> None:
        self.answers = answers
        self.requests: list[dict[str, Any]] = []

    async def create(self, **request: Any) -> Any:
        self.requests.append(request)
        return self.answers[len(self.requests) - 1]


def response(ident: str, text: str = "", call: str | None = None) -> Any:
    output = []
    if call is not None:
        output.append(
            SimpleNamespace(type="function_call", call_id="call_1", arguments=call)
        )
    return SimpleNamespace(
        id=ident,
        output=output,
        output_text=text,
        usage=SimpleNamespace(input_tokens=1000, output_tokens=200),
    )


def make_tool(seen: list[dict]) -> Tool:
    async def run(arguments: dict) -> str:
        seen.append(arguments)
        return "【工具结果】42%"

    schema = {"type": "object", "properties": {}, "additionalProperties": False}
    return Tool("win_chance", "估算胡牌概率", schema, run)


def client_with(answers: list[Any]) -> tuple[OpenAIClient, FakeResponses]:
    client = OpenAIClient("sk-not-a-real-key", "test-model", "low")
    fake = FakeResponses(answers)
    client._client = SimpleNamespace(responses=fake)
    return client, fake


def test_a_tool_call_takes_two_requests_and_adds_up_the_tokens():
    client, fake = client_with(
        [
            response("r1", call='{"ids": ["a3"]}'),
            response("r2", text='{"choice": "a3"}'),
        ]
    )
    seen: list[dict] = []

    reply = asyncio.run(client.complete("系统 JSON", "用户", 5.0, make_tool(seen)))

    assert reply.text == '{"choice": "a3"}'
    assert (reply.requests, reply.input_tokens, reply.output_tokens) == (2, 2000, 400)
    assert seen == [{"ids": ["a3"]}]
    assert reply.tool_calls[0].result == "【工具结果】42%"
    first, second = fake.requests
    assert first["input"][0] == {"role": "system", "content": "系统 JSON"}
    assert first["tools"][0]["name"] == "win_chance"
    assert first["reasoning"] == {"effort": "low"}
    assert first["text"] == {"format": {"type": "json_object"}}
    # The second request carries the result and may not call the tool again.
    assert second["previous_response_id"] == "r1"
    assert second["tool_choice"] == "none"
    assert second["input"] == [
        {
            "type": "function_call_output",
            "call_id": "call_1",
            "output": "【工具结果】42%",
        }
    ]


def test_an_answer_without_a_tool_call_takes_one_request():
    client, fake = client_with([response("r1", text='{"choice": "a1"}')])
    seen: list[dict] = []

    reply = asyncio.run(client.complete("系统 JSON", "用户", 5.0, make_tool(seen)))

    assert reply.text == '{"choice": "a1"}'
    assert reply.requests == 1 and reply.tool_calls == () and seen == []
    assert len(fake.requests) == 1


def test_unreadable_arguments_reach_the_tool_as_no_arguments():
    client, _ = client_with(
        [response("r1", call="不是 JSON"), response("r2", text="{}")]
    )
    seen: list[dict] = []

    asyncio.run(client.complete("系统 JSON", "用户", 5.0, make_tool(seen)))

    assert seen == [{}]


def slow_tool(seconds: float) -> Tool:
    async def run(arguments: dict) -> str:
        await asyncio.sleep(seconds)
        return "【工具结果】42%"

    schema = {"type": "object", "properties": {}, "additionalProperties": False}
    return Tool("win_chance", "估算胡牌概率", schema, run)


def test_the_two_requests_share_one_deadline():
    client, fake = client_with(
        [response("r1", call="{}"), response("r2", text='{"choice": "a1"}')]
    )

    # One request may take 5 s, both together 1 s; the tool uses 0.2 s of it.
    reply = asyncio.run(client.complete("系统", "用户", 5.0, slow_tool(0.2), 1.0))

    assert reply.requests == 2
    first, second = (request["timeout"] for request in fake.requests)
    assert 0.9 < first <= 1.0
    assert 0.5 < second <= 0.8


def test_without_a_total_limit_each_request_keeps_its_own_limit():
    client, fake = client_with(
        [response("r1", call="{}"), response("r2", text='{"choice": "a1"}')]
    )

    asyncio.run(client.complete("系统", "用户", 5.0, slow_tool(0.0)))

    assert [request["timeout"] for request in fake.requests] == [5.0, 5.0]


def test_no_second_request_when_the_time_is_used_up():
    client, fake = client_with(
        [response("r1", call="{}"), response("r2", text='{"choice": "a1"}')]
    )

    with pytest.raises(LLMError, match="no time left"):
        asyncio.run(client.complete("系统", "用户", 5.0, slow_tool(0.3), 0.2))

    assert len(fake.requests) == 1


def test_the_scripted_llm_follows_the_same_deadline():
    llm = ScriptedLLM(lambda system, user: {} if "【工具结果】" not in user else "好")

    reply = asyncio.run(llm.complete("系统", "用户", 5.0, slow_tool(0.0), 1.0))
    assert reply.requests == 2 and reply.text == "好"

    with pytest.raises(LLMError, match="no time left"):
        asyncio.run(llm.complete("系统", "用户", 5.0, slow_tool(0.3), 0.2))
