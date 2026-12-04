"""Shared, fail-closed spending limit for the Friday benchmark's two paid runs."""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import os
import re
import sqlite3
import sys
from contextlib import closing, contextmanager
from dataclasses import dataclass, fields, replace
from decimal import ROUND_CEILING, Decimal
from functools import partial
from pathlib import Path
from types import SimpleNamespace

EVAL = Path(__file__).resolve().parent
LEDGER = EVAL / "runs" / "friday-demo" / "paid-budget.sqlite"
USD_UNIT = 1_000_000_000
MAX_USD = 20
OUTPUT_LIMIT = 2048

# Standard text pricing and context windows from the OpenAI model pages.
# https://developers.openai.com/api/docs/models/ (select the exact model).
# Reserve a full context even for a tool follow-up referencing a prior response.
# No provider-hosted tools are used. The arena's win_chance runs locally.
MODELS = {
    "gpt-5-mini": ("2025-08-07", 400_000, 0.25, 2.00),
    "gpt-5-nano": ("2025-08-07", 400_000, 0.05, 0.40),
    "gpt-5.4-mini": ("2026-03-17", 400_000, 0.75, 4.50),
    "gpt-5.4-nano": ("2026-03-17", 400_000, 0.20, 1.25),
    "gpt-4.1-mini": ("2025-04-14", 1_047_576, 0.40, 1.60),
    "gpt-4o-mini": ("2024-07-18", 128_000, 0.15, 0.60),
}


class BudgetError(RuntimeError):
    pass


@dataclass(frozen=True)
class Rate:
    model: str
    context: int
    input_price: Decimal
    output_price: Decimal

    def amount(self, input_tokens, output_tokens):
        # One USD per million tokens is 1000 nano-USD per token.
        value = (
            input_tokens * self.input_price + output_tokens * self.output_price
        ) * 1000
        return int(value.to_integral_value(rounding=ROUND_CEILING))


def checked_rate(model, input_price, output_price):
    for alias, (date, context, min_input, min_output) in MODELS.items():
        snapshot = f"{alias}-{date}"
        if model in (alias, snapshot):
            if input_price < min_input or output_price < min_output:
                raise BudgetError(
                    f"Configured prices are below standard text prices for {snapshot}"
                )
            return Rate(
                snapshot, context, Decimal(str(input_price)), Decimal(str(output_price))
            )
    raise BudgetError(
        "MODEL and LEAD_MODEL must have verified pricing and context limits in eval/llm_budget.py"
    )


def checked_config(harness_path):
    harness_path = Path(harness_path).resolve()
    env_path = Path(os.environ.get("MAHJONG_HARNESS_ENV") or harness_path / ".env")
    if not env_path.is_file() or env_path.name.endswith(".example"):
        raise BudgetError(
            "Set up harness/.env or point MAHJONG_HARNESS_ENV at a private harness config"
        )
    sys.path.insert(0, str(harness_path))
    from dotenv import dotenv_values
    from mahjong_harness.config import load_config

    env = dotenv_values(env_path, interpolate=False, encoding="utf-8-sig")
    key = env.get("OPENAI_API_KEY") or ""
    if not re.fullmatch(r"sk-[A-Za-z0-9_-]{20,}", key) or re.search(
        r"placeholder|example|replace|changeme|not.?real|your.?key|dummy|xxxxx",
        key,
        re.I,
    ):
        raise BudgetError("The private harness config needs a real OPENAI_API_KEY")
    config = load_config({k: v for k, v in env.items() if v is not None})
    cheap = checked_rate(config.model, config.input_price, config.output_price)
    lead = checked_rate(
        config.lead_model, config.lead_input_price, config.lead_output_price
    )
    config = replace(
        config,
        model=cheap.model,
        lead_model=lead.model,
        batch_budget_usd=min(config.batch_budget_usd, MAX_USD),
    )
    # Only the typed public settings from the harness schema are published.
    settings = {
        f.name: getattr(config, f.name)
        for f in fields(config)
        if f.name != "openai_api_key"
    }
    profile = {
        "model": cheap.model,
        "leadModel": lead.model,
        "settings": settings,
        "budgetUsd": config.batch_budget_usd,
        "maxOutputTokens": OUTPUT_LIMIT,
        "inputLimits": [cheap.context, lead.context],
        "serviceTier": "default",
    }
    encoded = json.dumps(profile, sort_keys=True, separators=(",", ":")).encode()
    profile["fingerprint"] = hashlib.sha256(encoded).hexdigest()
    return config, cheap, lead, profile


class Ledger:
    """All processes reserve before contacting the provider; only confirmed usage releases funds."""

    def __init__(self, path, cap, fingerprint):
        self.path = Path(path)
        self.cap = cap
        if not 0 < cap <= MAX_USD * USD_UNIT:
            raise BudgetError("Shared budget must be above zero and at most $20")
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.transaction() as db:
            db.execute(
                "CREATE TABLE IF NOT EXISTS policy (id INTEGER PRIMARY KEY CHECK(id=1), cap INTEGER, fingerprint TEXT)"
            )
            db.execute("""CREATE TABLE IF NOT EXISTS requests (
                id INTEGER PRIMARY KEY, model TEXT NOT NULL, endpoint TEXT NOT NULL,
                held INTEGER NOT NULL, charged INTEGER, input_tokens INTEGER, output_tokens INTEGER,
                created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)""")
            db.execute(
                "INSERT OR IGNORE INTO policy VALUES (1, ?, ?)", (cap, fingerprint)
            )
            if db.execute(
                "SELECT cap, fingerprint FROM policy WHERE id=1"
            ).fetchone() != (cap, fingerprint):
                raise BudgetError(
                    "Paid ledger belongs to a different harness configuration"
                )

    @contextmanager
    def transaction(self):
        with closing(sqlite3.connect(self.path, timeout=30)) as db, db:
            db.execute("PRAGMA synchronous=FULL")
            db.execute("BEGIN IMMEDIATE")
            yield db

    def reserve(self, rate, endpoint):
        amount = rate.amount(rate.context, OUTPUT_LIMIT)
        with self.transaction() as db:
            (used,) = db.execute(
                "SELECT COALESCE(SUM(COALESCE(charged, held)), 0) FROM requests"
            ).fetchone()
            if amount > self.cap - used:
                raise BudgetError(
                    "Shared benchmark budget cannot cover another request"
                )
            row = db.execute(
                "INSERT INTO requests(model,endpoint,held) VALUES(?,?,?)",
                (rate.model, endpoint, amount),
            )
            return row.lastrowid

    def settle(self, request_id, rate, input_tokens, output_tokens):
        if (
            type(input_tokens) is not int
            or not 0 < input_tokens <= rate.context
            or type(output_tokens) is not int
            or not 0 <= output_tokens <= OUTPUT_LIMIT
        ):
            raise BudgetError(
                "Provider returned missing or out-of-range token usage; reservation retained"
            )
        actual = rate.amount(input_tokens, output_tokens)
        with self.transaction() as db:
            cursor = db.execute(
                """UPDATE requests SET charged=?, input_tokens=?, output_tokens=?
                WHERE id=? AND model=? AND charged IS NULL AND held>=?""",
                (actual, input_tokens, output_tokens, request_id, rate.model, actual),
            )
            if cursor.rowcount != 1:
                raise BudgetError("Could not reconcile the paid request")

    def cancel_unsent(self, request_id):
        """Record zero usage when admission failed before the provider call."""
        with self.transaction() as db:
            cursor = db.execute(
                """UPDATE requests SET charged=0, input_tokens=0, output_tokens=0
                WHERE id=? AND charged IS NULL""",
                (request_id,),
            )
            if cursor.rowcount != 1:
                raise BudgetError("Could not cancel the unsent reservation")


def friday_ledger(profile):
    cap = int(Decimal(str(profile["budgetUsd"])) * USD_UNIT)
    return Ledger(LEDGER, cap, profile["fingerprint"])


class SharedAttemptLedger:
    """Apply the fleet's attempt limit and the Friday budget to one physical call."""

    def __init__(self, attempt, shared):
        self.attempt = attempt
        self.shared = shared

    def reserve(self, rate, endpoint):
        local_id = self.attempt.reserve(rate, endpoint)
        try:
            shared_id = self.shared.reserve(rate, endpoint)
        except Exception:
            # Guard cannot dispatch until we return both reservations.
            self.attempt.cancel_unsent(local_id)
            raise
        return local_id, shared_id

    def settle(self, ids, rate, input_tokens, output_tokens):
        local_id, shared_id = ids
        self.attempt.settle(local_id, rate, input_tokens, output_tokens)
        self.shared.settle(shared_id, rate, input_tokens, output_tokens)


class Guard:
    def __init__(self, ledger):
        self.ledger = ledger
        self.failure = ""

    def check(self):
        if self.failure:
            raise BudgetError(self.failure)

    def sdk(self, client, rate):
        return SimpleNamespace(
            chat=SimpleNamespace(
                completions=SimpleNamespace(
                    create=partial(
                        self.request, "chat", client.chat.completions.create, rate
                    )
                )
            ),
            responses=SimpleNamespace(
                create=partial(self.request, "responses", client.responses.create, rate)
            ),
        )

    async def request(self, endpoint, send, rate, **options):
        self.check()
        try:
            # Pin fee-bearing options to the small set sent by the harness.
            common = {"model", "timeout"}
            allowed = (
                {"messages", "response_format", "reasoning_effort"}
                if endpoint == "chat"
                else {
                    "input",
                    "tools",
                    "text",
                    "reasoning",
                    "previous_response_id",
                    "tool_choice",
                }
            )
            if options.keys() - (common | allowed) or options["model"] != rate.model:
                raise BudgetError("Unexpected SDK request settings for this paid seat")
            if any(tool["type"] != "function" for tool in options.get("tools", [])):
                raise BudgetError("Paid benchmark permits only local function tools")
            cap_key = (
                "max_completion_tokens" if endpoint == "chat" else "max_output_tokens"
            )
            request_id = self.ledger.reserve(rate, endpoint)
            response = await send(
                **options, **{cap_key: OUTPUT_LIMIT}, service_tier="default"
            )
            usage = getattr(response, "usage", None)
            names = (
                ("prompt_tokens", "completion_tokens")
                if endpoint == "chat"
                else ("input_tokens", "output_tokens")
            )
            self.ledger.settle(
                request_id, rate, *(getattr(usage, name, None) for name in names)
            )
            return response
        except (Exception, asyncio.CancelledError) as exc:
            # Unknown billing outcomes keep the reservation, including asyncio
            # timeouts. A process crash has the same effect via the committed row.
            self.failure = (
                str(exc)
                if isinstance(exc, BudgetError)
                else f"Paid request failed ({type(exc).__name__})"
            )
            raise


class PaidSetup:
    def __init__(self, setup, guard, profile):
        self.control = setup.control
        self.config = setup.config
        self.make_decider = setup.make_decider
        self.guard = guard
        self.fingerprint = profile["fingerprint"]

    def check_budget(self):
        self.guard.check()
        if not self.control.llm_allowed:
            raise BudgetError(
                "Team harness stopped LLM play or reached its game budget"
            )


def create_paid_setup(harness_path):
    config, cheap, lead, profile = checked_config(harness_path)
    if os.environ.get("MAHJONG_LLM_EXPECTED_CONFIG") != profile["fingerprint"]:
        raise BudgetError(
            "Paid harness settings differ from the registered candidate fingerprint"
        )
    from mahjong_harness.factory import llm_setup
    from mahjong_harness.llm import OpenAIClient
    from openai import AsyncOpenAI, DefaultAsyncHttpxClient

    guard = Guard(friday_ledger(profile))
    # The factory consumes the inexpensive and lead roles in that order. Each
    # role may have a different conservative price even with the same model.
    rates = iter([cheap, lead])

    def paid_client(key, model, effort):
        rate = next(rates)
        if rate.model != model:
            raise BudgetError("Paid model differs from the declared role")
        sdk = AsyncOpenAI(
            api_key=key,
            base_url="https://api.openai.com/v1",
            max_retries=0,
            http_client=DefaultAsyncHttpxClient(follow_redirects=False),
        )
        return OpenAIClient(key, model, effort, sdk=guard.sdk(sdk, rate))

    return PaidSetup(llm_setup(config, client_factory=paid_client), guard, profile)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--preflight", action="store_true", required=True)
    parser.add_argument("--harness", type=Path, default=EVAL.parent / "harness")
    arguments = parser.parse_args()
    try:
        _, _, _, profile = checked_config(arguments.harness)
        # Check the same SDK entry points used at runtime without creating a ledger or sending requests.
        from openai import AsyncOpenAI, DefaultAsyncHttpxClient  # noqa: F401

        print(json.dumps(profile))
    except (BudgetError, ImportError, ValueError, OSError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
