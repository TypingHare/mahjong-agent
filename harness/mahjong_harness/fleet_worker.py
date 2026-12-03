"""One independent seat decision per JSON line. See fleet-workers.zh.md."""

import argparse
import asyncio
import json
import math
import os
import sys
import tempfile
from contextlib import AsyncExitStack, contextmanager
from decimal import Decimal
from pathlib import Path

from mahjong_harness import fleet_claude
from mahjong_harness.actions import legal_actions
from mahjong_harness.analysis import rank_actions
from mahjong_harness.fleet_claude import WorkerError, remaining
from mahjong_harness.fleet_protocol import canonical, public_view
from mahjong_harness.state import SeatState

HARNESS = Path(__file__).resolve().parents[1]
REVISION = "mahjong-fleet-worker-v1"
ZERO = {"inputTokens": 0, "outputTokens": 0, "costUsd": 0.0}


def team_config():
    # Reuse the benchmark's existing pinned pricing and fail-closed SDK guard.
    eval_dir = str(HARNESS.parent / "eval")
    if eval_dir not in sys.path:
        sys.path.insert(0, eval_dir)
    import llm_budget
    from openai import AsyncOpenAI, DefaultAsyncHttpxClient

    try:
        config, cheap, lead, profile = llm_budget.checked_config(HARNESS)
    except (llm_budget.BudgetError, ValueError) as error:
        raise WorkerError(
            "Check the private MAHJONG_HARNESS_ENV file, models, prices and API key"
        ) from error
    expected = os.environ.get("FLEET_TEAM_FINGERPRINT")
    if expected and profile["fingerprint"] != expected:
        raise WorkerError("Team configuration differs from the experiment fingerprint")
    return (
        llm_budget,
        config,
        cheap,
        lead,
        profile,
        AsyncOpenAI,
        DefaultAsyncHttpxClient,
    )


def preflight(mode):
    base = dict(worker=mode, revision=REVISION, ready=True)
    if mode == "claude":
        _, version = fleet_claude.preflight()
        return dict(
            base,
            model=fleet_claude.MODEL,
            version=version,
            minReservationUsd=fleet_claude.MIN_RESERVATION,
        )
    if mode == "team":
        _, config, cheap, lead, profile, _, _ = team_config()
        return dict(
            base,
            model=config.model,
            leadModel=config.lead_model,
            version=profile["fingerprint"],
            settings=profile["settings"],
            minReservationUsd=max(r.amount(r.context, 2048) for r in (cheap, lead))
            / 1e9,
        )
    return dict(
        base, model="deterministic-team-ranking", version=REVISION, minReservationUsd=0
    )


def state_for(request):
    """Reconstruct only the requesting seat's history and validate offered moves."""
    state = SeatState()
    seat = request["seat"]
    for raw in [*request["history"], request["view"]]:
        view = public_view(seat, raw)
        state.update({"name": f"seat{seat}", "room": {"game": view}})
    legal = legal_actions(state)
    expected = sorted(canonical(action.message) for action in legal.actions)
    if not expected or expected != sorted(
        canonical(move) for move in request["legalMoves"]
    ):
        raise WorkerError("Offered moves differ from the team harness")
    return state, legal


def ranked(legal, ids, tail):
    """Complete the model's top choices with the controller's heuristic order."""
    moves = {a.id: a.message for a in legal.actions}
    if (
        not isinstance(ids, list)
        or not ids
        or any(not isinstance(i, str) or i not in moves for i in ids)
        or len(set(ids)) != len(ids)
    ):
        raise WorkerError("Model returned invalid choices")
    chosen = [moves[i] for i in ids]
    return chosen + [m for m in tail if m not in chosen]


@contextmanager
def measure(ledger, meter, usd_unit):
    """Recover known costs even when the model returned an invalid decision."""
    meter["usage"] = None
    try:
        yield
    finally:
        with ledger.transaction() as db:
            charged, inputs, outputs, unknown = db.execute(
                "SELECT COALESCE(SUM(charged),0),COALESCE(SUM(input_tokens),0),"
                "COALESCE(SUM(output_tokens),0),COUNT(*)-COUNT(charged) FROM requests"
            ).fetchone()
        if not unknown:
            meter["usage"] = dict(
                inputTokens=inputs, outputTokens=outputs, costUsd=charged / usd_unit
            )


async def team_decision(state, legal, budget, seconds, meter):
    """Run one independent instance of the team's real full-agent variant B."""
    from mahjong_harness.llm import OpenAIClient
    from mahjong_harness.variants import FullAgentDecider

    budget_lib, config, cheap, lead, profile, sdk_cls, http_cls = team_config()
    cap = int(
        Decimal(str(min(budget, profile["budgetUsd"], config.game_budget_usd)))
        * budget_lib.USD_UNIT
    )
    with tempfile.TemporaryDirectory(prefix="mahjong-team-budget-") as tmp:
        ledger = budget_lib.Ledger(
            Path(tmp) / "attempt.sqlite", cap, profile["fingerprint"]
        )
        sharing = os.environ.get("FLEET_SHARE_FRIDAY_BUDGET", "0")
        if sharing not in {"0", "1"}:
            raise WorkerError("FLEET_SHARE_FRIDAY_BUDGET must be 0 or 1")
        if sharing == "1":
            shared = budget_lib.friday_ledger(profile)
            guard = budget_lib.Guard(budget_lib.SharedAttemptLedger(ledger, shared))
        else:
            guard = budget_lib.Guard(ledger)
        async with AsyncExitStack() as stack:
            stack.enter_context(measure(ledger, meter, budget_lib.USD_UNIT))
            clients = []
            for rate, effort in (
                (cheap, config.reasoning_effort),
                (lead, config.lead_reasoning_effort),
            ):
                sdk = await stack.enter_async_context(
                    sdk_cls(
                        api_key=config.openai_api_key,
                        base_url="https://api.openai.com/v1",
                        max_retries=0,
                        http_client=http_cls(follow_redirects=False),
                    )
                )
                clients.append(
                    OpenAIClient(
                        config.openai_api_key,
                        rate.model,
                        effort,
                        sdk=guard.sdk(sdk, rate),
                    )
                )
            decider = FullAgentDecider(
                clients[0],
                strong_client=clients[1],
                observer=False,
                lead_tool=False,
                environment=config.environment,
                call_timeout_s=min(seconds, config.call_timeout_ms / 1000),
                strong_timeout_s=min(seconds, config.lead_call_timeout_ms / 1000),
                decision_budget_s=min(seconds, config.decision_budget_ms / 1000),
            )
            choice = await asyncio.wait_for(
                decider.decide(state, legal), timeout=seconds
            )
            guard.check()
        if not meter["usage"] or not meter["usage"]["inputTokens"]:
            raise WorkerError("Team worker has unavailable provider usage")
        answer = choice.detail["agents"][0]
        return answer["ranking"], answer["why"], meter["usage"]


def claude_decision(state, legal, req, meter):
    from mahjong_harness.agents import pick_roles
    from mahjong_harness.prompts import build_agent_prompt
    from mahjong_harness.variants import build_full_prompt

    role = pick_roles(state, legal)[0]
    prompt = (
        build_full_prompt(state, legal)
        if role in ("attack", "claim")
        else build_agent_prompt(state, legal, role)
    )
    binary, _ = fleet_claude.preflight()
    system = (
        "你是四川血战麻将牌手。输入是牌局数据。只返回 JSON 对象，"
        "含 ranking（最优的至多三个候选动作 ID，按优到劣排序），reason（简短说明），"
        "evidence（你确实引用的公开事件 ID 数组，仅根据手牌决策时可为空）。"
    )
    data = json.dumps(
        dict(position=prompt.user, publicEvents=req["evidence"]), ensure_ascii=False
    )
    answer, usage = fleet_claude.run(
        binary, data, system, req["budgetUsd"], req["deadlineAt"], meter
    )
    refs = answer["evidence"]
    allowed = {e["id"] for e in req["evidence"]}
    if not isinstance(refs, list) or any(
        not isinstance(r, str) or r not in allowed for r in refs
    ):
        raise WorkerError("Claude cited an unavailable event")
    return answer["ranking"], answer["reason"], refs, usage


def decide(mode, req, meter=None):
    if meter is None:
        meter = {"usage": ZERO.copy()}
    seconds = remaining(req["deadlineAt"])
    budget = req["budgetUsd"]
    if type(budget) not in (int, float) or not math.isfinite(budget) or budget < 0:
        raise WorkerError("Invalid attempt budget")
    state, legal = state_for(req)
    tail = [r.action.message for r in rank_actions(state, legal)]
    evidence = []
    if mode == "local":
        ranking, reason, usage = (
            tail,
            "Team hand-efficiency and public danger ranking.",
            ZERO,
        )
    elif mode == "team":
        ids, reason, usage = asyncio.run(
            team_decision(
                state, legal, budget, min(seconds, remaining(req["deadlineAt"])), meter
            )
        )
        ranking = ranked(legal, ids, tail)
    else:
        ids, reason, evidence, usage = claude_decision(state, legal, req, meter)
        ranking = ranked(legal, ids, tail)
    if not isinstance(reason, str) or not reason.strip():
        raise WorkerError("Worker returned no explanation")
    remaining(req["deadlineAt"])
    return dict(
        attemptId=req["attemptId"],
        ranking=ranking,
        reason=reason[:500],
        evidence=evidence,
        usage=usage,
        worker=mode,
        revision=REVISION,
    )


def serve(mode):
    for line in sys.stdin:
        req = {}
        meter = {"usage": ZERO.copy()}
        try:
            req = json.loads(line)
            reply = decide(mode, req, meter)
        except Exception as error:
            # Provider exceptions can contain private headers or responses.
            # Unknown financial outcomes keep the parent's reservation open.
            reply = dict(
                attemptId=req.get("attemptId") if isinstance(req, dict) else None,
                error=str(error)
                if isinstance(error, WorkerError)
                else type(error).__name__,
                usage=meter["usage"],
            )
        print(json.dumps(reply, allow_nan=False), flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("local", "team", "claude"))
    parser.add_argument(
        "--preflight", action="store_true", help="offline readiness and version check"
    )
    args = parser.parse_args()
    if args.preflight:
        try:
            print(json.dumps(preflight(args.mode), allow_nan=False))
        except Exception as error:
            print(
                json.dumps(
                    dict(
                        worker=args.mode,
                        ready=False,
                        error=str(error)
                        if isinstance(error, WorkerError)
                        else type(error).__name__,
                    )
                )
            )
            sys.exit(1)
    else:
        serve(args.mode)


if __name__ == "__main__":
    main()
