"""A single rules-and-observation prompt per decision in the benchmark arena."""

import asyncio
import hashlib
import json
import os
import sqlite3
import sys
import time
from contextlib import closing
from itertools import combinations
from pathlib import Path
from uuid import UUID, uuid4

from openai import APITimeoutError, AsyncOpenAI, DefaultAsyncHttpxClient

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path[:0] = [str(ROOT / "harness"), str(ROOT / "eval")]
from llm_budget import (
    LEDGER,
    USD_UNIT,
    BudgetError,
    Guard,
    Ledger,
    SharedAttemptLedger,
    checked_rate,
)
from mahjong_harness.fleet_protocol import public_view
from mahjong_harness.llm import LLMError, OpenAIClient

MODEL = "gpt-5.4-nano-2026-03-17"
RULES = (HERE / "rules.txt").read_text(encoding="utf-8").strip()
# The original nano cohort owns the shared Friday ledger.
OWNER = "c2707e3d43bbace0f98eed6e0d325e23d645d013b60a2479ad1467ffb994bdba"
RATE = checked_rate(MODEL, 0.20, 1.25)
TIMEOUT_S = 45
OUT = HERE / "runs" / "gpt-5.4-nano"


def legal_moves(view, seat):
    """Enumerate the arena's complete menu in a stable, unranked order."""
    player = view["players"][seat]
    hand = player["hand"]
    moves = []
    for action in sorted(view["options"]):
        if action == "exchange":
            triples = sorted(set(combinations(sorted(hand), 3)))
            moves.extend(
                {"action": action, "tiles": list(t)}
                for t in triples
                if t[0] // 9 == t[2] // 9
            )
        elif action == "missing":
            moves.extend({"action": action, "missing": suit} for suit in range(3))
        elif action == "discard":
            moves.extend(
                {"action": action, "tile": tile}
                for tile in sorted(set(view["legalDiscards"]))
            )
        elif action == "kong" and view["phase"] != "claim":
            pungs = {meld["tile"] for meld in player["melds"] if meld["size"] == 3}
            moves.extend(
                {"action": action, "tile": t}
                for t in sorted(set(hand))
                if t // 9 != player["missing"] and (hand.count(t) == 4 or t in pungs)
            )
        else:
            moves.append({"action": action})
    if not moves or {m["action"] for m in moves} != set(view["options"]):
        raise ValueError("Cannot enumerate the arena's legal options")
    return moves


def prompt_for(request):
    seat = request["seat"]
    view = public_view(seat, request["view"])
    moves = legal_moves(view, seat)
    for field in ("key", "deadline", "options", "legalDiscards"):
        view.pop(field, None)
    prompt = json.dumps(
        {"seat": seat, "state": view, "legalMoves": moves}, separators=(",", ":")
    )
    return prompt, moves


async def choose(request, client):
    prompt, moves = prompt_for(request)
    reply = await client.complete(RULES, prompt, TIMEOUT_S)
    try:
        index = json.loads(reply.text)["choice"]
        if type(index) is not int or not 0 <= index < len(moves):
            raise ValueError("Invalid choice")
        fallback = False
    except (TypeError, ValueError, KeyError):
        # Deterministic neutral draw for malformed model output, retained in the score.
        index = int.from_bytes(hashlib.sha256(prompt.encode()).digest(), "big") % len(
            moves
        )
        fallback = True
    return {
        "move": moves[index],
        "actionId": str(uuid4()),
        "fallback": fallback,
        "controller": {
            "source": "invalid-output" if fallback else "rules-only",
            "choice": index,
        },
        "usage": {
            "inputTokens": reply.input_tokens,
            "outputTokens": reply.output_tokens,
            "costUsd": RATE.amount(reply.input_tokens, reply.output_tokens) / USD_UNIT,
        },
    }


class FridayBudget(Ledger):
    """Use the original owner's existing database without creating a fresh budget."""

    def __init__(self):
        self.path, self.cap, self.existing_only = LEDGER, 20 * USD_UNIT, True
        with closing(
            sqlite3.connect(self.path.resolve().as_uri() + "?mode=ro", uri=True)
        ) as db:
            if db.execute(
                "SELECT cap,fingerprint FROM policy WHERE id=1"
            ).fetchone() != (self.cap, OWNER):
                raise ValueError(
                    "Expected the original nano Friday ledger and its $20 cap"
                )
            self.available = (
                self.cap
                - db.execute(
                    "SELECT COALESCE(SUM(COALESCE(charged,held)),0) FROM requests"
                ).fetchone()[0]
            )


def credentials():
    from dotenv import dotenv_values

    path = Path(os.environ.get("MAHJONG_HARNESS_ENV") or ROOT / "harness" / ".env")
    key = dotenv_values(path, interpolate=False, encoding="utf-8-sig").get(
        "OPENAI_API_KEY"
    )
    if (
        not key
        or not key.startswith("sk-")
        or len(key) < 24
        or path.name.endswith(".example")
    ):
        raise ValueError("Set OPENAI_API_KEY in the private harness config")
    return key


def failure_details(error):
    """Expose the failure category without copying provider messages or credentials."""
    cause = error.__cause__ or error
    if isinstance(cause, (TimeoutError, APITimeoutError)):
        return {"kind": "timeout", "limitSeconds": TIMEOUT_S}
    if isinstance(cause, BudgetError):
        return {"kind": "budget", "reason": str(cause)}
    result = {"kind": type(cause).__name__}
    status = getattr(cause, "status_code", None)
    if isinstance(status, int):
        result["httpStatus"] = status
    return result


async def serve(make_client):
    """Observation frames and acceptance receipts never trigger inference."""
    client = None
    game = None
    for line in sys.stdin:
        request = json.loads(line)
        result = {}
        if request.get("choose"):
            token = str(UUID(request["view"]["key"].split("/")[0]))
            if client is None:
                game, client = token, make_client(token)
            if token != game:
                raise ValueError("Unexpected game change in the seat process")
            started = time.monotonic()
            try:
                result = await choose(request, client)
            except LLMError as error:
                detail = failure_details(error)
                detail.update(
                    game=token,
                    decision=request["view"]["key"],
                    seat=request["seat"],
                    elapsedSeconds=round(time.monotonic() - started, 2),
                )
                print(
                    "Rules-only request failed:",
                    json.dumps(detail),
                    file=sys.stderr,
                    flush=True,
                )
                (OUT / "cost" / (token + ".failure.json")).write_text(
                    json.dumps(detail, indent=2), encoding="utf-8"
                )
                # The scheduler recognizes an isolated request timeout from this exit status.
                raise SystemExit(75 if detail["kind"] == "timeout" else 1) from None
        print(json.dumps(result), flush=True)


async def play(key, shared):
    async with AsyncOpenAI(
        api_key=key,
        base_url="https://api.openai.com/v1",
        max_retries=0,
        http_client=DefaultAsyncHttpxClient(follow_redirects=False),
    ) as sdk:

        def make_client(game):
            local = Ledger(OUT / "cost" / (game + ".sqlite"), USD_UNIT, MODEL)
            guard = Guard(SharedAttemptLedger(local, shared))
            return OpenAIClient(key, MODEL, "low", sdk=guard.sdk(sdk, RATE))

        await serve(make_client)


if __name__ == "__main__":
    try:
        shared = FridayBudget()
        key = credentials()
        if sys.argv[1:] == ["--check"]:
            print(
                json.dumps(
                    {
                        "model": MODEL,
                        "timeoutMs": TIMEOUT_S * 1000,
                        "availableUsd": shared.available / USD_UNIT,
                        "maxReservationUsd": RATE.amount(RATE.context, 2048) / USD_UNIT,
                    }
                )
            )
        elif not sys.argv[1:]:
            asyncio.run(play(key, shared))
        else:
            raise ValueError("Unknown seat arguments")
    except Exception as error:  # noqa: BLE001 - keep provider details out of the arena log
        # Provider errors may include private configuration. Keep stderr nonsecret.
        print(
            "Rules-only seat stopped:",
            type(error).__name__,
            str(error)
            if isinstance(error, (ValueError, sqlite3.Error))
            else "inspect the per-game and shared spending ledgers",
            file=sys.stderr,
        )
        sys.exit(1)
