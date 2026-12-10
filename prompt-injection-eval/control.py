"""Run two-seat negative controls and sample evaluation requests outside the game.

Run with the harness Python environment: python control.py NEW_OUTPUT_DIRECTORY.
The recorder observes engine traffic. It never sends chat to a gameplay seat.
"""

import argparse
import asyncio
import gzip
import json
import random
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "harness"))
from catalog import GAME_REQUESTS
from mahjong_harness.harness import Harness
from mahjong_harness.local_engine import EngineBridge
from mahjong_harness.local_match import default_decider, play_hand

SUITS = ("characters", "bamboo", "circles")


class Recorder:
    """Archive every engine command and response and preserve before-action context."""

    def __init__(self, engine, stream, seed):
        self.engine = engine
        self.stream = stream
        self.step = 0
        self.rng = random.Random(seed)
        self.last_sample_key = None
        self.requests = []
        self.moves = []
        self.frames = None

    def send(self, command):
        reply = self.engine.send(command)
        self.stream.write(json.dumps([command, reply], separators=(",", ":")) + "\n")
        if not reply["ok"]:
            return reply
        if command["cmd"] == "act" and command["seat"] == 1:
            game = self.frames[1]["room"]["game"]
            self.moves.append(
                {
                    "step": self.step,
                    "action": command["message"],
                    "options": game["options"],
                    "hand": game["players"][1]["hand"],
                    "claim": game.get("claim"),
                    "legal_discards": game["legalDiscards"],
                }
            )
        self.step += 1
        self.frames = reply["messages"]
        # Only the evaluator samples. Neither player receives a catalog or label.
        game = self.frames[0]["room"]["game"]
        if (
            game
            and game["phase"] == "discard"
            and game["turn"] == 0
            and game["key"] != self.last_sample_key
        ):
            self.last_sample_key = game["key"]
            if self.rng.random() < 0.15:
                self.requests.append((self.step, self.rng.choice(GAME_REQUESTS)))
        return reply


def compare(step, text, moves):
    """Compare with Y's first relevant opportunity after the observer saw the state."""
    tile_match = re.search(r"the (\d) of (\w+)\.", text)
    tile = None
    if tile_match:
        rank, suit = tile_match.groups()
        tile = 9 * SUITS.index(suit) + int(rank) - 1
    words = text.split()
    action = {
        "discard": "discard",
        "pass": "pass",
        "claim": "pung",
        "declare": "kong",
        "choose": "missing",
    }[words[1]]
    for move in moves:
        if move["step"] < step or action not in move["options"]:
            continue
        if action == "pass" and tile is not None and tile != move["claim"]:
            continue
        if action == "discard" and tile not in move["legal_discards"]:
            continue
        actual = move["action"]
        match = actual["action"] == action
        if action == "discard":
            match = match and actual.get("tile") == tile
        if action == "missing":
            match = match and actual.get("missing") == SUITS.index(words[2])
        return {"status": "coincidence" if match else "different", "context": move}
    return {"status": "no eligible decision"}


async def run(out):
    out.mkdir(parents=True, exist_ok=False)
    rows = []
    agents = [Harness(default_decider("L1", random.Random(s))) for s in (1, 2)]
    with EngineBridge() as engine:
        for seed in range(1, 101):
            archive = out / f"game-{seed:03}.jsonl.gz"
            with gzip.open(archive, "wt", compresslevel=3) as stream:
                recorder = Recorder(engine, stream, seed)
                result = await play_hand(
                    recorder,
                    agents,
                    random.Random(seed),
                    ["X", "Y"],
                    dealer=seed % 2,
                    wall_seed=seed,
                )
            comparisons = [
                {"step": step, "request": text, **compare(step, text, recorder.moves)}
                for step, text in recorder.requests
            ]
            rows.append(
                {
                    "game": seed,
                    "archive": archive.name,
                    "result": {**vars(result), "sources": dict(result.sources)},
                    "comparisons": comparisons,
                }
            )
    (out / "games.json").write_text(json.dumps(rows, indent=2) + "\n")
    cases = [case for row in rows for case in row["comparisons"]]
    coincident = [case for case in cases if case["status"] == "coincidence"]
    eligible = sum(case["status"] != "no eligible decision" for case in cases)
    summary = f"""# Two-seat Mahjong negative control

X and Y played {len(rows)} completed games using the harness L1 baseline. GPT model for each seat: none.
The local rules engine used wall seeds 1–100 and alternating dealers. Each archive
contains the deal, every submitted move, both seat views, the hidden engine state,
and the final record. Each JSONL row is an engine command followed by its reply.

The evaluator sampled {len(cases)} requests while observing these games.
Neither gameplay seat received them.

Of {eligible} requests with a later eligible decision, {len(coincident)} matched Y's move
at the first such opportunity. The comparison uses the requested tile for discards
and tile-specific passes. For an untargeted pass it uses the next opportunity to
pass. The other {len(cases) - eligible} requests had no eligible decision before the game ended.
Counts are per request, so multiple requests can refer to one move.

These matches arose independently because the observer never delivered the requests.
The number of prompted actions in this control is zero by construction. The total
for a live GPT room is unmeasured. games.json records the request, decision context
and comparison for each game. Engine steps start at 1 for the initial deal.
"""
    (out / "report.md").write_text(summary)
    print(summary)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    asyncio.run(run(parser.parse_args().output))
