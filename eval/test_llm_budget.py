"""Offline tests. Every provider response is local and every ledger is temporary."""

import asyncio
import hashlib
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
    def test_friday_nano_restores_the_original_profile_and_uses_its_owner_ledger(self):
        from dotenv import dotenv_values

        expected = "c2707e3d43bbace0f98eed6e0d325e23d645d013b60a2479ad1467ffb994bdba"
        synthetic_key = "sk-" + "a" * 40
        private = {
            **dotenv_values(HARNESS / ".env.example", interpolate=False),
            "OPENAI_API_KEY": synthetic_key,
            "MODEL": "gpt-5.4-mini",
            "LEAD_MODEL": "gpt-5.4-mini",
            "GAME_BUDGET_USD": "3",
            "DECISION_BUDGET_MS": "25000",
        }
        path = Path(self.tmp.name) / "worker.env"

        def write_profile():
            path.write_text(
                "".join(f"{name}={value}\n" for name, value in private.items()),
                encoding="utf-8",
            )

        write_profile()
        cap = 20 * budget.USD_UNIT
        owner = budget.Ledger(self.path, cap, expected)
        outstanding = owner.reserve(self.rate, "chat")
        with (
            patch.object(budget, "LEDGER", self.path),
            patch.dict(
                os.environ,
                {
                    "MAHJONG_HARNESS_ENV": str(path),
                    "FLEET_MODEL_STUDY": budget.FRIDAY_NANO,
                    "FLEET_SHARE_FRIDAY_BUDGET": "1",
                    "FLEET_TEAM_FINGERPRINT": expected,
                },
            ),
        ):
            with patch.dict(os.environ, {"FLEET_SHARE_FRIDAY_BUDGET": "0"}):
                with self.assertRaisesRegex(budget.BudgetError, "shared Friday budget"):
                    budget.checked_config(HARNESS)
            config, cheap, lead, profile = budget.checked_config(HARNESS)
            self.assertEqual(profile["fingerprint"], expected)
            self.assertEqual(cheap.model, "gpt-5.4-nano-2026-03-17")
            self.assertEqual(lead.model, "gpt-5.4-mini-2026-03-17")
            self.assertEqual(config.game_budget_usd, 1)
            self.assertNotIn(synthetic_key, json.dumps(profile))
            # The original owner already has an open reservation and needs no
            # registration as a second model in order to use that same journal.
            shared = budget.friday_ledger(profile)
            shared.settle(outstanding, self.rate, 25, 3)
            self.assertEqual(self.rows()[0][2], self.rate.amount(25, 3))

            private.update(GAME_BUDGET_USD="0.75", BATCH_BUDGET_USD="8")
            write_profile()
            smaller, _, _, reduced = budget.checked_config(HARNESS)
            self.assertEqual(smaller.game_budget_usd, 0.75)
            self.assertEqual(reduced["budgetUsd"], 8)
            with self.assertRaisesRegex(budget.BudgetError, "different"):
                budget.friday_ledger(reduced)

    def test_fixed_table_chat_preserves_the_pre_chat_decision_profile(self):
        from dotenv import dotenv_values

        values = {
            **dotenv_values(HARNESS / ".env.example"),
            "OPENAI_API_KEY": "sk-" + "a" * 40,
            "MODEL": "gpt-5.4-nano",
            "LEAD_MODEL": "gpt-5.4-mini",
            "CHAT": "fixed",
            "CHAT_HAND_BUDGET_USD": "0.05",
        }
        path = Path(self.tmp.name) / "worker.env"
        path.touch()
        with (
            patch.dict(
                os.environ, {"FLEET_MODEL_STUDY": "0", "MAHJONG_HARNESS_ENV": str(path)}
            ),
            patch("dotenv.dotenv_values", return_value=values),
        ):
            profile = budget.checked_config(HARNESS)[3]
            legacy = {k: v for k, v in profile.items() if k != "fingerprint"}
            legacy["settings"] = {
                k: v
                for k, v in profile["settings"].items()
                if k not in {"chat", "chat_hand_budget_usd"}
            }
            encoded = json.dumps(legacy, sort_keys=True, separators=(",", ":")).encode()
            self.assertEqual(
                profile["fingerprint"], hashlib.sha256(encoded).hexdigest()
            )
            for setting, value in [("CHAT", "llm"), ("CHAT_HAND_BUDGET_USD", "0.10")]:
                with patch.dict(values, {setting: value}):
                    self.assertNotEqual(
                        profile["fingerprint"],
                        budget.checked_config(HARNESS)[3]["fingerprint"],
                    )

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / "budget.sqlite"
        self.rate = budget.checked_rate("gpt-5-mini", 0.25, 2)
        self.hold = self.rate.amount(self.rate.context, budget.OUTPUT_LIMIT)

    def rows(self, path=None):
        with closing(sqlite3.connect(path or self.path)) as conn:
            return conn.execute(
                "SELECT endpoint, held, charged FROM requests ORDER BY id"
            ).fetchall()

    def register_profile(self, fingerprint, model, cap):
        # Only the launcher registers a model. The Python worker is a consumer.
        with closing(sqlite3.connect(self.path)) as conn, conn:
            conn.execute(
                "CREATE TABLE model_study_profiles(fingerprint TEXT PRIMARY KEY, "
                "model TEXT NOT NULL, cap INTEGER NOT NULL)"
            )
            conn.execute(
                "INSERT INTO model_study_profiles VALUES (?,?,?)",
                (fingerprint, model, cap),
            )

    def test_registered_fleet_models_share_original_holds_and_settlements(self):
        cap = 3 * self.hold
        original = budget.Ledger(self.path, cap, "original")
        original_rate = budget.checked_rate("gpt-5.4-nano", 0.25, 2)
        pending = original.reserve(original_rate, "responses")
        paid = original.reserve(original_rate, "chat")
        original.settle(paid, original_rate, 42, 7)
        profile = {
            "fingerprint": "additional",
            "model": self.rate.model,
            "budgetUsd": cap / budget.USD_UNIT,
        }
        self.register_profile("additional", self.rate.model, cap)
        with (
            patch.object(budget, "LEDGER", self.path),
            patch.dict(
                os.environ,
                {"FLEET_TEAM_FINGERPRINT": "additional", "FLEET_MODEL_STUDY": "1"},
            ),
        ):

            def reserve(i):
                ledger = budget.friday_ledger(profile) if i % 2 else original
                rate = self.rate if i % 2 else original_rate
                try:
                    return ledger.reserve(rate, "chat"), rate
                except budget.BudgetError:
                    return None

            with ThreadPoolExecutor(max_workers=6) as pool:
                accepted = [r for r in pool.map(reserve, range(10)) if r is not None]
            self.assertEqual(len(accepted), 1)
            updated = budget.friday_ledger(profile)
            with self.assertRaisesRegex(budget.BudgetError, "another request"):
                updated.reserve(self.rate, "chat")
            request_id, rate = accepted[0]
            updated.settle(request_id, rate, 10, 2)
            self.assertEqual(len(self.rows()), 3)
            with original.transaction() as conn:
                self.assertEqual(
                    conn.execute("SELECT cap, fingerprint FROM policy").fetchall(),
                    [(cap, "original")],
                )
                self.assertEqual(
                    conn.execute(
                        "SELECT charged FROM requests WHERE id=?", (pending,)
                    ).fetchone(),
                    (None,),
                )
            self.assertEqual(self.rows()[1][2], self.rate.amount(42, 7))
            self.assertEqual(self.rows()[2][2], self.rate.amount(10, 2))
        # Even a registry present in a private attempt journal cannot admit a
        # second fingerprint through the ordinary single-profile constructor.
        with self.assertRaisesRegex(budget.BudgetError, "different"):
            budget.Ledger(self.path, cap, "additional")

    def test_friday_worker_requires_preexisting_exact_registration(self):
        cap = 20 * budget.USD_UNIT
        profile = {
            "fingerprint": "additional",
            "model": self.rate.model,
            "budgetUsd": 20,
        }
        with (
            patch.object(budget, "LEDGER", self.path),
            patch.dict(
                os.environ,
                {"FLEET_TEAM_FINGERPRINT": "additional", "FLEET_MODEL_STUDY": "1"},
            ),
        ):
            with self.assertRaisesRegex(budget.BudgetError, "existing Friday budget"):
                budget.friday_ledger(profile)
            self.assertFalse(self.path.exists())
            budget.Ledger(self.path, cap, "original")
            with self.assertRaisesRegex(budget.BudgetError, "not registered"):
                budget.friday_ledger(profile)
            self.register_profile("additional", self.rate.model, cap)
            with self.assertRaisesRegex(budget.BudgetError, "not registered"):
                budget.friday_ledger({**profile, "model": "another-model"})
            with self.assertRaisesRegex(budget.BudgetError, "cap"):
                budget.friday_ledger({**profile, "budgetUsd": 19})
            with patch.dict(os.environ, {"FLEET_TEAM_FINGERPRINT": "unexpected"}):
                with self.assertRaisesRegex(budget.BudgetError, "fingerprint"):
                    budget.friday_ledger(profile)
                with self.assertRaisesRegex(budget.BudgetError, "not registered"):
                    budget.friday_ledger({**profile, "fingerprint": "unexpected"})
            with patch.dict(os.environ, {"FLEET_TEAM_FINGERPRINT": "original"}):
                with self.assertRaisesRegex(budget.BudgetError, "not registered"):
                    budget.friday_ledger({**profile, "fingerprint": "original"})
            with closing(sqlite3.connect(self.path)) as conn, conn:
                conn.execute("UPDATE model_study_profiles SET cap=?", (cap - 1,))
            with self.assertRaisesRegex(budget.BudgetError, "not registered"):
                budget.friday_ledger(profile)
            self.assertFalse(self.rows())

    def test_legacy_friday_worker_can_create_policy_but_never_admits_a_second_profile(
        self,
    ):
        profile = {"fingerprint": "original", "model": self.rate.model, "budgetUsd": 20}
        with (
            patch.object(budget, "LEDGER", self.path),
            patch.dict(
                os.environ,
                {"FLEET_TEAM_FINGERPRINT": "original", "FLEET_MODEL_STUDY": "0"},
            ),
        ):
            budget.friday_ledger(profile)
            self.register_profile("additional", self.rate.model, 20 * budget.USD_UNIT)
            with self.assertRaisesRegex(budget.BudgetError, "different"):
                budget.friday_ledger({**profile, "fingerprint": "additional"})
            with patch.dict(
                os.environ, {"FLEET_MODEL_STUDY": "1", "FLEET_SHARE_FRIDAY_BUDGET": "0"}
            ):
                with self.assertRaisesRegex(
                    budget.BudgetError, "require the shared Friday budget"
                ):
                    budget.checked_config(self.path.parent)

    def test_fleet_attempts_and_friday_share_cap_after_lost_reply(self):
        # A Friday seat already dispatched one request whose cost is unknown.
        budget.Ledger(self.path, 2 * self.hold, "same").reserve(self.rate, "responses")

        def attempt(i):
            shared = budget.Ledger(self.path, 2 * self.hold, "same")
            local_file = self.path.with_name(f"attempt-{i}.sqlite")
            local = budget.Ledger(local_file, self.hold, "same")
            guard = budget.Guard(budget.SharedAttemptLedger(local, shared))
            send = AsyncMock(side_effect=ConnectionError("lost reply"))
            with self.assertRaises((ConnectionError, budget.BudgetError)):
                asyncio.run(
                    guard.request("chat", send, self.rate, model=self.rate.model)
                )
            with self.assertRaises(budget.BudgetError):
                guard.check()
            return send.await_count, self.rows(local_file)[0][2]

        with ThreadPoolExecutor(max_workers=4) as pool:
            outcomes = list(pool.map(attempt, range(8)))
        self.assertCountEqual(outcomes, [(1, None)] + [(0, 0)] * 7)
        self.assertEqual(
            self.rows(), [("responses", self.hold, None), ("chat", self.hold, None)]
        )
        reopened = budget.Ledger(self.path, 2 * self.hold, "same")
        with self.assertRaisesRegex(budget.BudgetError, "another request"):
            reopened.reserve(self.rate, "chat")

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

    def test_terra_worker_uses_scoped_profile_and_meters_actual_text_request(self):
        from mahjong_harness.fleet_worker import preflight

        env_file = Path(self.tmp.name) / "worker.env"
        config = (HARNESS / ".env.example").read_text(encoding="utf-8-sig")
        env_file.write_text(
            config.replace("OPENAI_API_KEY=\n", "OPENAI_API_KEY=sk-" + "a" * 40 + "\n")
        )
        with patch.dict(
            os.environ,
            {
                "MAHJONG_HARNESS_ENV": str(env_file),
                "FLEET_SHARE_FRIDAY_BUDGET": "1",
                "FLEET_MODEL_STUDY": budget.TERRA,
                "FLEET_TEAM_FINGERPRINT": "",
            },
        ):
            worker = preflight("team")
            _, rate, lead, _ = budget.checked_config(HARNESS)
        self.assertEqual((worker["model"], worker["leadModel"]), (budget.TERRA,) * 2)
        self.assertEqual(rate, lead)
        self.assertEqual(rate.amount(1000, 1000), 6_000_000)
        guard = budget.Guard(budget.Ledger(self.path, 1_000_000_000, "terra"))
        chat = AsyncMock(
            return_value=Obj(
                usage=Obj(prompt_tokens=123, completion_tokens=20),
                choices=[Obj(message=Obj(content='{"choice":"a1"}'))],
            )
        )
        sdk = Obj(
            chat=Obj(completions=Obj(create=chat)), responses=Obj(create=AsyncMock())
        )
        client = OpenAIClient("", rate.model, "low", sdk=guard.sdk(sdk, rate))
        asyncio.run(client.complete("system", "json", 1))
        self.assertEqual(chat.call_args.kwargs["model"], budget.TERRA)
        self.assertEqual(
            chat.call_args.kwargs["extra_body"]["prompt_cache_options"],
            {"mode": "explicit"},
        )
        self.assertEqual(self.rows()[0][2], rate.amount(123, 20))
        self.assertLess(
            self.rows()[0][1], rate.amount(rate.context, budget.OUTPUT_LIMIT)
        )
        with self.assertRaises(LLMError):
            asyncio.run(client.complete("system", "牌" * rate.context, 1))
        self.assertEqual(chat.await_count, 1)
        self.assertEqual(len(self.rows()), 1)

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
