"""Play hands between baseline bots on this machine.

Usage:

    MAHJONG_GAME_DIR=<team repo>/game uv run python -m mahjong_harness.local_match \\
        --seats L2,L1,L1,L1 --hands 200 --seed 1

Each seat runs a full `Harness`, so the hands go through the same path as real
play: state tracking, legal actions, gate, decider, `act()`, decision log. The
rules come from the server's own engine (see `local_engine.py`).

Limits, compared with the evaluation design (docs/evaluation.zh.md):

- The wall is random in every hand. Playing the same wall from each seat
  needs a change in the server (question Q1 for the server owner).
- Scores are nominal points: every payment at its full amount, zero in total
  (decision D-16).
"""

from __future__ import annotations

import argparse
import asyncio
import math
import random
import sys
from collections import Counter
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from mahjong_harness.bots import make_bot
from mahjong_harness.config import ConfigError, load_config
from mahjong_harness.decision_log import DecisionLog
from mahjong_harness.factory import LLMSetup, llm_setup
from mahjong_harness.harness import BotDecider, Decider, Harness
from mahjong_harness.local_engine import EngineBridge, missing_requirement
from mahjong_harness.run_control import RunControl
from mahjong_harness.tools import ledger_net

# Win reasons in the ledger where one player's tile gave the win away.
DEAL_IN_REASONS = ("discard", "afterKong", "rob")


@dataclass
class HandResult:
    """What happened in one hand."""

    bots: list[str]  # the bot in each seat
    nominal: list[int]  # nominal points of each seat (zero in total)
    # The server's displayed scores. Rules version 2 never shows one below
    # zero; from version 3 on they equal the nominal points.
    scores: list[int]
    end: str  # the server's end reason: wall, threeWins, lastPlayer
    won: list[bool]  # did each seat win
    deal_ins: list[int]  # how many wins each seat gave away
    steps: int  # accepted actions
    rejected: int  # messages the engine refused (should be 0)
    sources: Counter = field(default_factory=Counter)  # decisions by source
    # Nominal points each seat paid for the wins it gave away.
    deal_in_points: list[int] = field(default_factory=list)
    redeals: int = 0  # times the hand was dealt again (same exchange suit)


async def play_hand(
    bridge: EngineBridge,
    harnesses: list[Harness],
    rng: random.Random,
    names: list[str] | None = None,
    dealer: int | None = None,
    wall_seed: int | None = None,
) -> HandResult:
    """Play one hand to the end and return its result.

    `harnesses` and `names` are in seat order. A name identifies a player
    across hands, so that a harness can find last hand's opponents again.
    Without `dealer`, the dealer is random. With `wall_seed`, the wall is the
    one that seed always gives (see `engine_bridge.mjs`); the evaluation uses
    both to play the same deal from every seat.
    """
    names = names or [f"P{seat}" for seat in range(len(harnesses))]
    if dealer is None:
        dealer = rng.randrange(len(names))
    command: dict[str, Any] = {"cmd": "deal", "names": names, "dealer": dealer}
    if wall_seed is not None:
        command["seed"] = wall_seed
    reply = bridge.send(command)
    pending: dict[int, dict[str, Any]] = {}
    steps = rejected = 0

    for _ in range(2000):
        # Every seat gets every snapshot, as on the real server.
        for seat, harness in enumerate(harnesses):
            message = await harness.on_state(reply["messages"][seat])
            if message is not None:
                pending[seat] = message
        if reply["finished"]:
            break
        # Several seats can answer the same decision key (the exchange, the
        # missing suit, a claim). The engine takes them one at a time. A
        # message for a key that has passed is dropped, not sent.
        key = reply["messages"][0]["room"]["game"]["key"]
        pending = {seat: m for seat, m in pending.items() if m["key"] == key}
        if not pending:
            raise RuntimeError("the hand is not finished but no seat acted")
        seat = rng.choice(sorted(pending))
        answer = bridge.send({"cmd": "act", "seat": seat, "message": pending.pop(seat)})
        if answer["ok"]:
            steps += 1
            reply = answer
        else:
            rejected += 1
            harnesses[seat].on_error({"type": "error", "error": answer.get("error")})
    else:
        raise RuntimeError("the hand did not finish")

    record = reply["messages"][0]["room"]["last"]
    seats = len(names)
    # The record still has the bridge's player names; turn them into seats.
    ledger = [
        {**line, "from": names.index(line["from"]), "to": names.index(line["to"])}
        for line in record["ledger"]
    ]
    deal_ins = [0] * seats
    deal_in_points = [0] * seats
    for line in ledger:
        if line["type"] == "win" and line["reason"] in DEAL_IN_REASONS:
            deal_ins[line["from"]] += 1
            deal_in_points[line["from"]] += line["amount"]
    sources: Counter = Counter()
    for harness in harnesses:
        sources.update(harness.counts)
        harness.counts.clear()
    return HandResult(
        bots=[harness.decider.name for harness in harnesses],
        nominal=ledger_net(ledger, seats),
        scores=record["scores"],
        end=record["endReason"],
        won=[bool(result.get("win")) for result in record["results"]],
        deal_ins=deal_ins,
        steps=steps,
        rejected=rejected,
        sources=sources,
        deal_in_points=deal_in_points,
        redeals=(record.get("openings") or 1) - 1,
    )


def default_decider(name: str, rng: random.Random) -> Decider:
    """Return the decider for a seat name: a baseline bot."""
    return BotDecider(make_bot(name), rng)


async def run_batch_async(
    seat_names: list[str],
    hands: int,
    seed: int = 1,
    log_directory: Path | None = None,
    make_decider: Callable[[str, random.Random], Decider] = default_decider,
    control: RunControl | None = None,
) -> list[HandResult]:
    """Play `hands` hands with the same players, who move one seat every hand.

    Each player keeps one harness for the whole batch, so memory across hands
    (last hand's result) works as in real play. With `control`, all seats share
    its budgets, and the batch stops early when the batch budget is used up.
    """
    rng = random.Random(seed)
    players = []
    for index, name in enumerate(seat_names):
        log = DecisionLog(log_directory) if log_directory else None
        decider = make_decider(name, random.Random(rng.random()))
        players.append((f"P{index}", Harness(decider, log=log, control=control)))
    results = []
    with EngineBridge() as bridge:
        for hand in range(hands):
            if control:
                if control.batch_exhausted:
                    break
                control.start_game()
            shift = hand % len(players)
            order = players[shift:] + players[:shift]
            result = await play_hand(
                bridge,
                [harness for _, harness in order],
                rng,
                [name for name, _ in order],
            )
            results.append(result)
    return results


def run_batch(
    seat_names: list[str],
    hands: int,
    seed: int = 1,
    log_directory: Path | None = None,
    make_decider: Callable[[str, random.Random], Decider] = default_decider,
    control: RunControl | None = None,
) -> list[HandResult]:
    """Play a batch of hands and return the results (see `run_batch_async`)."""
    return asyncio.run(
        run_batch_async(seat_names, hands, seed, log_directory, make_decider, control)
    )


def summarize(results: list[HandResult]) -> dict[str, dict[str, float]]:
    """Return the average result of each bot type over all its seats.

    The interval is a rough 95% interval that treats every seat of every hand
    as one independent sample. Seats in one hand are not independent, so the
    true interval is somewhat wider.
    """
    samples: dict[str, list[int]] = {}
    wins: Counter = Counter()
    deal_ins: Counter = Counter()
    for result in results:
        for seat, name in enumerate(result.bots):
            samples.setdefault(name, []).append(result.nominal[seat])
            wins[name] += result.won[seat]
            deal_ins[name] += result.deal_ins[seat]
    summary = {}
    for name, values in sorted(samples.items()):
        count = len(values)
        mean = sum(values) / count
        variance = sum((v - mean) ** 2 for v in values) / max(count - 1, 1)
        summary[name] = {
            "samples": count,
            "mean": mean,
            "interval": 1.96 * math.sqrt(variance / count),
            "win_rate": wins[name] / count,
            "deal_ins": deal_ins[name] / count,
        }
    return summary


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Play hands between baseline bots.")
    parser.add_argument(
        "--seats", default="L2,L1,L1,L1", help="four seats: L0, L1, L2 or LLM"
    )
    parser.add_argument("--hands", type=int, default=100)
    parser.add_argument("--seed", type=int, default=1)
    parser.add_argument("--logs", type=Path, help="write decision logs to this folder")
    args = parser.parse_args(argv)

    reason = missing_requirement()
    if reason:
        print(f"Cannot run a local match: {reason}.", file=sys.stderr)
        return 1
    bot_names = args.seats.split(",")
    if len(bot_names) != 4:
        print(
            "Give exactly four bots, for example --seats L2,L1,L1,L1.", file=sys.stderr
        )
        return 1

    make_decider = default_decider
    setup: LLMSetup | None = None
    if "LLM" in bot_names:
        # An LLM seat needs the key and the models from `.env`.
        try:
            setup = llm_setup(load_config())
        except ConfigError as error:
            print(error, file=sys.stderr)
            return 1
        shared = setup

        def make_decider(name: str, rng: random.Random) -> Decider:
            if name != "LLM":
                return default_decider(name, rng)
            return shared.make_decider()

    results = run_batch(
        bot_names,
        args.hands,
        args.seed,
        args.logs,
        make_decider,
        setup.control if setup else None,
    )
    ends = Counter(result.end for result in results)
    sources: Counter = Counter()
    for result in results:
        sources.update(result.sources)
    print(f"{len(results)} hands, seats {args.seats}, seed {args.seed}")
    print(f"ends: {dict(ends)}")
    print(f"decisions by source: {dict(sources)}")
    print(f"refused by the engine: {sum(result.rejected for result in results)}")
    if setup:
        for line in setup.report():
            print(line)
    print("bot  samples  mean points (95% interval)  win rate  wins given away")
    for name, row in summarize(results).items():
        mean = f"{row['mean']:>+7.2f} ± {row['interval']:<6.2f}"
        rest = f"{row['win_rate']:>6.1%}    {row['deal_ins']:.2f} per hand"
        print(f"{name:<4} {row['samples']:>7}  {mean}           {rest}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
