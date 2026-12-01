"""Check the setup from the command line.

    uv run python -m mahjong_harness          # check the values in `.env`
    uv run python -m mahjong_harness --call   # also make one small real LLM call

The real call costs a fraction of a cent. It shows at once whether the key,
the model name and the reasoning setting work, and how fast the model answers.
With `LEAD_TOOL=1` it also makes one call with a tool to the lead model, to
show that the API accepts tool calls with this model and reasoning setting.
"""

import asyncio
import sys

from mahjong_harness.config import Config, ConfigError, load_config
from mahjong_harness.llm import LLMError, OpenAIClient, Tool

TEST_SYSTEM = "你是一个测试程序。只返回 JSON。"
TEST_USER = '请原样返回这个 JSON：{"ok": true}'
TOOL_SYSTEM = "你是一个测试程序。先调用工具 lucky_number，再只返回 JSON。"
TOOL_USER = '调用工具 lucky_number 得到一个数，然后返回 JSON：{"number": 这个数}'


def test_tool_call(config: Config) -> int:
    """Make one call with a tool to the lead model and report what came back."""

    async def run(arguments: dict) -> str:
        return "幸运数是 27"

    schema = {"type": "object", "properties": {}, "additionalProperties": False}
    tool = Tool("lucky_number", "返回今天的幸运数。", schema, run)
    client = OpenAIClient(
        config.openai_api_key, config.lead_model, config.lead_reasoning_effort
    )
    timeout_s = config.lead_call_timeout_ms / 1000
    try:
        reply = asyncio.run(client.complete(TOOL_SYSTEM, TOOL_USER, timeout_s, tool))
    except LLMError as error:
        print(f"{config.lead_model}: the tool call failed: {error}", file=sys.stderr)
        return 1
    used = "used the tool" if reply.tool_calls else "did NOT use the tool"
    print(
        f"{config.lead_model}: the call with a tool worked in {reply.ms:.0f} ms, "
        f"{reply.requests} request(s), {used}; {reply.input_tokens} tokens in, "
        f"{reply.output_tokens} tokens out. Answer: {reply.text}"
    )
    return 0


def test_call(config: Config) -> int:
    """Make one small call to each model and report what came back."""
    models = [
        (config.model, config.reasoning_effort, config.call_timeout_ms),
        (config.lead_model, config.lead_reasoning_effort, config.lead_call_timeout_ms),
    ]
    failed = 0
    for model, effort, timeout_ms in models:
        client = OpenAIClient(config.openai_api_key, model, effort)
        try:
            reply = asyncio.run(
                client.complete(TEST_SYSTEM, TEST_USER, timeout_ms / 1000)
            )
        except LLMError as error:
            print(f"{model}: the test call failed: {error}", file=sys.stderr)
            failed = 1
            continue
        print(
            f"{model}: the test call worked in {reply.ms:.0f} ms "
            f"(limit {timeout_ms} ms); {reply.input_tokens} tokens in, "
            f"{reply.output_tokens} tokens out. Answer: {reply.text}"
        )
    if config.lead_tool:
        failed = test_tool_call(config) or failed
    return failed


def main() -> int:
    """Return 0 when everything asked for works, and 1 when it does not."""
    try:
        config = load_config()
    except ConfigError as error:
        print(error, file=sys.stderr)
        return 1
    print("Configuration OK.")
    print(config)
    if "--call" in sys.argv[1:]:
        return test_call(config)
    return 0


if __name__ == "__main__":
    sys.exit(main())
