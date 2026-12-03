"""Rules-only nano with the team's fixed missing-suit discard rule."""

import asyncio
import json
import re
import sys
from uuid import UUID, uuid4

import seat as baseline
from mahjong_harness.actions import legal_actions
from mahjong_harness.agents import fixed_action
from mahjong_harness.state import SeatState

OUT = baseline.HERE / "runs" / "gpt-5.4-nano-clear-first-20"


def fixed_discard(request):
    """Use only the team's missing-suit gate, including its tie-break among legal discards."""
    seat = request["seat"]
    view = request["view"]
    if (
        view["phase"] != "discard"
        or view["turn"] != seat
        or "discard" not in view["options"]
    ):
        return None
    missing = view["players"][seat]["missing"]
    if missing is None or not any(t // 9 == missing for t in view["legalDiscards"]):
        return None
    state = SeatState()
    state.update(
        {"name": f"seat{seat}", "room": {"game": baseline.public_view(seat, view)}}
    )
    legal = legal_actions(state)
    action_id, reason = fixed_action(state, legal)
    action = next(a for a in legal.actions if a.id == action_id)
    if action.kind != "discard" or action.tile // 9 != missing:
        raise ValueError("Invalid missing-suit discard")
    return {
        "move": action.message,
        "actionId": str(uuid4()),
        "fallback": False,
        "controller": {"source": "fixed", "justification": reason},
        "usage": {"inputTokens": 0, "outputTokens": 0, "costUsd": 0},
    }


async def choose(request, client):
    return fixed_discard(request) or await baseline.choose(request, client)


async def serve(make_client, decide=choose):
    client = None
    game = None
    for line in sys.stdin:
        request = json.loads(line)
        reply = {}
        if request.get("choose"):
            token = str(UUID(request["view"]["key"].split("/")[0]))
            if client is None:
                game = token
                client = make_client(token)
            if token != game:
                raise ValueError("Unexpected game change")
            try:
                reply = await decide(request, client)
            except baseline.LLMError as error:
                detail = baseline.failure_details(error)
                cause = error.__cause__
                for field in ("code", "param", "request_id"):
                    value = getattr(cause, field, None)
                    if (
                        isinstance(value, str)
                        and re.fullmatch(r"[A-Za-z0-9_.\[\]-]{1,100}", value)
                        and "sk-" not in value.lower()
                    ):
                        detail[field] = value
                detail.update(
                    game=game,
                    decision=request["view"]["key"],
                    phase=request["view"]["phase"],
                )
                (OUT / "cost" / (game + ".failure.json")).write_text(
                    json.dumps(detail, indent=2), encoding="utf-8"
                )
                print(
                    "Rules-only request failed:",
                    json.dumps(detail),
                    file=sys.stderr,
                    flush=True,
                )
                raise SystemExit(75 if detail["kind"] == "timeout" else 1) from None
        print(json.dumps(reply), flush=True)


async def play():
    key = baseline.credentials()
    shared = baseline.FridayBudget()
    async with baseline.AsyncOpenAI(
        api_key=key,
        base_url="https://api.openai.com/v1",
        max_retries=0,
        http_client=baseline.DefaultAsyncHttpxClient(follow_redirects=False),
    ) as sdk:

        def make_client(game):
            local = baseline.Ledger(
                OUT / "cost" / (game + ".sqlite"), baseline.USD_UNIT, baseline.MODEL
            )
            guard = baseline.Guard(baseline.SharedAttemptLedger(local, shared))
            return baseline.OpenAIClient(
                key, baseline.MODEL, "low", sdk=guard.sdk(sdk, baseline.RATE)
            )

        await serve(make_client)


if __name__ == "__main__":
    asyncio.run(play())
