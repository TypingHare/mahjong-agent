"""Offline tests. Every provider response is local and every ledger is temporary."""

import asyncio
import json
import os
import sqlite3
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from types import SimpleNamespace as Obj
from unittest.mock import AsyncMock, patch

import llm_budget as budget

HARNESS = budget.EVAL.parent / "harness"
sys.path.insert(0, str(HARNESS))
from mahjong_harness.llm import LLMError, OpenAIClient, Tool


class TestBudget(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / "budget.sqlite"
        self.rate = budget.checked_rate("gpt-5-mini", 0.25, 2)
        self.hold = self.rate.amount(self.rate.context, budget.OUTPUT_LIMIT)

    def rows(self):
        with closing(sqlite3.connect(self.path)) as conn:
            return conn.execute(
                "SELECT endpoint, held, charged FROM requests ORDER BY id"
            ).fetchall()

    def test_competing_connections_cannot_overreserve_and_crash_holds_survive(self):
        def attempt(_):
            ledger = budget.Ledger(self.path, self.hold * 3, "same")
            try:
                return ledger.reserve(self.rate, "chat")
            except budget.BudgetError:
                return None

        with ThreadPoolExecutor(max_workers=8) as pool:
            ids = [i for i in pool.map(attempt, range(12)) if i is not None]
        self.assertEqual(len(set(ids)), 3)
        self.assertEqual(sum(row[1] for row in self.rows()), 3 * self.hold)
        reopened = budget.Ledger(self.path, 3 * self.hold, "same")
        with self.assertRaisesRegex(budget.BudgetError, "another request"):
            reopened.reserve(self.rate, "responses")
        with self.assertRaisesRegex(budget.BudgetError, "different"):
            budget.Ledger(self.path, 4 * self.hold, "changed")
        with self.assertRaises(budget.BudgetError):
            budget.Ledger(self.path, 20 * budget.USD_UNIT + 1, "same")

    def test_real_harness_meters_chat_and_both_responses_requests(self):
        ledger = budget.Ledger(self.path, self.hold * 2, "same")
        guard = budget.Guard(ledger)
        chat = AsyncMock(
            return_value=Obj(
                usage=Obj(prompt_tokens=123, completion_tokens=20),
                choices=[Obj(message=Obj(content='{"choice":"a1"}'))],
            )
        )
        ask = Obj(type="function_call", call_id="123", arguments="{}")
        responses = AsyncMock(
            side_effect=[
                Obj(
                    id="r1", output=[ask], usage=Obj(input_tokens=70, output_tokens=20)
                ),
                Obj(
                    output=[],
                    output_text='{"choice":"a1"}',
                    usage=Obj(input_tokens=150, output_tokens=45),
                ),
            ]
        )
        fake = Obj(
            chat=Obj(completions=Obj(create=chat)), responses=Obj(create=responses)
        )
        client = OpenAIClient(
            "", self.rate.model, "low", sdk=guard.sdk(fake, self.rate)
        )
        asyncio.run(client.complete("sys", "json", 1))
        tool = Tool(
            "win_chance", "estimate", {"type": "object"}, AsyncMock(return_value="0.5")
        )
        reply = asyncio.run(client.complete("sys", "json", 1, tool))
        self.assertEqual(reply.requests, 2)
        self.assertEqual(
            chat.call_args.kwargs["max_completion_tokens"], budget.OUTPUT_LIMIT
        )
        for call in responses.call_args_list:
            self.assertEqual(call.kwargs["max_output_tokens"], budget.OUTPUT_LIMIT)
            self.assertEqual(call.kwargs["service_tier"], "default")
        self.assertEqual(responses.call_args.kwargs["previous_response_id"], "r1")
        self.assertEqual(
            self.rows(),
            [
                ("chat", self.hold, self.rate.amount(123, 20)),
                ("responses", self.hold, self.rate.amount(70, 20)),
                ("responses", self.hold, self.rate.amount(150, 45)),
            ],
        )

    def test_denied_call_stops_seat_without_a_provider_request(self):
        guard = budget.Guard(budget.Ledger(self.path, self.hold - 1, "small"))
        send = AsyncMock()
        with self.assertRaisesRegex(budget.BudgetError, "another request"):
            asyncio.run(guard.request("chat", send, self.rate, model=self.rate.model))
        send.assert_not_awaited()
        self.assertFalse(self.rows())
        with self.assertRaises(budget.BudgetError):
            guard.check()

    def test_cancellation_resolution_and_absent_usage_keep_entire_hold(self):
        ledger = budget.Ledger(self.path, 3 * self.hold, "same")
        for response in (
            AsyncMock(side_effect=asyncio.CancelledError),
            AsyncMock(return_value=Obj(usage=None)),
        ):
            guard = budget.Guard(ledger)
            with self.assertRaises((asyncio.CancelledError, budget.BudgetError)):
                asyncio.run(
                    guard.request(
                        "responses", response, self.rate, model=self.rate.model
                    )
                )
            with self.assertRaises(budget.BudgetError):
                guard.check()
        self.assertEqual(self.rows(), [("responses", self.hold, None)] * 2)

    def test_provider_auth_failure_survives_harness_wrapping(self):
        guard = budget.Guard(budget.Ledger(self.path, self.hold, "same"))
        fail = AsyncMock(side_effect=RuntimeError("sensitive provider error"))
        sdk = Obj(chat=Obj(completions=Obj(create=fail)), responses=Obj(create=fail))
        client = OpenAIClient("", self.rate.model, "low", sdk=guard.sdk(sdk, self.rate))
        with self.assertRaises(LLMError):
            asyncio.run(client.complete("sys", "json", 1))
        with self.assertRaisesRegex(
            budget.BudgetError, r"^Paid request failed \(RuntimeError\)$"
        ):
            guard.check()
        self.assertEqual(self.rows(), [("chat", self.hold, None)])

    def test_preflight_pins_models_and_expected_settings_and_hides_credentials(self):
        try:
            import dotenv
            import openai
        except ImportError:
            self.skipTest("Use harness/.venv to test harness dependency wiring")
        env_file = Path(self.tmp.name) / "private.env"
        template = (HARNESS / ".env.example").read_text(encoding="utf-8")
        key = "sk-" + os.urandom(24).hex()
        valid = template.replace("OPENAI_API_KEY=\n", "OPENAI_API_KEY=" + key + "\n")
        valid = valid.replace("\nMODEL=\n", "\nMODEL=gpt-5-mini\n")
        valid = valid.replace("\nLEAD_MODEL=\n", "\nLEAD_MODEL=gpt-5.4-mini\n")
        with patch.dict(
            os.environ, {"MAHJONG_HARNESS_ENV": str(env_file)}, clear=False
        ):
            env_file.write_text(valid, encoding="utf-8")
            config, _, _, profile = budget.checked_config(HARNESS)
            self.assertEqual(config.model, self.rate.model)
            self.assertNotIn(key, json.dumps(profile))
            self.assertNotIn("openai_api_key", profile["settings"])
            with patch.dict(os.environ, {"MAHJONG_LLM_EXPECTED_CONFIG": "old"}):
                with self.assertRaisesRegex(budget.BudgetError, "fingerprint"):
                    budget.create_paid_setup(HARNESS)
            with patch.dict(
                os.environ, {"MAHJONG_LLM_EXPECTED_CONFIG": profile["fingerprint"]}
            ):
                with patch.object(budget, "LEDGER", self.path):
                    setup = budget.create_paid_setup(HARNESS)
                    setup.check_budget()
                    self.assertEqual(setup.fingerprint, profile["fingerprint"])
                    self.assertFalse(self.rows())
            env_file.write_text(
                valid.replace(key, "sk-your-key-placeholder-1234567890"),
                encoding="utf-8",
            )
            with self.assertRaisesRegex(budget.BudgetError, "real OPENAI_API_KEY"):
                budget.checked_config(HARNESS)
            env_file.write_text(
                valid.replace(
                    "OUTPUT_PRICE_USD_PER_MTOK=2.00", "OUTPUT_PRICE_USD_PER_MTOK=0.01"
                ),
                encoding="utf-8",
            )
            with self.assertRaisesRegex(budget.BudgetError, "below standard"):
                budget.checked_config(HARNESS)


if __name__ == "__main__":
    unittest.main()
