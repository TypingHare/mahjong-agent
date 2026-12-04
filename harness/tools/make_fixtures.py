"""Rebuild the recorded test files in `tests/data/` from the server's code.

Run this after `game/lib/` changes in the team repository:

    MAHJONG_GAME_DIR=<team repo>/game uv run python tools/make_fixtures.py

It needs Node.js. The files it writes let the tests run on a machine without
Node.js or the server code.
"""

from __future__ import annotations

import gzip
import json
import random
import sys
from collections import Counter
from pathlib import Path

# Make `tests` and the package importable when this file is run as a script.
_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_ROOT))

from tests.simulate import EngineBridge, play_hand  # noqa: E402
from tests.support import (  # noqa: E402
    DATA_DIR,
    js_evaluate,
    live_server_code_reason,
    random_case,
)

GOLDEN_CASES = 3000
RECORDED_HANDS = 4


def write_evaluate_golden() -> None:
    """Record the server's answers for a fixed set of random hands."""
    rng = random.Random(4995)
    cases = [random_case(rng) for _ in range(GOLDEN_CASES)]
    results = js_evaluate(cases)
    path = DATA_DIR / "evaluate_golden.jsonl.gz"
    with gzip.open(path, "wt", encoding="utf-8") as file:
        for case, result in zip(cases, results, strict=True):
            file.write(json.dumps({"case": case, "result": result}) + "\n")
    wins = sum(result is not None for result in results)
    print(f"wrote {path.name}: {len(cases)} cases, {wins} wins")


def write_recorded_games() -> None:
    """Record every engine reply of a few complete hands."""
    rng = random.Random(4995)
    stats: Counter = Counter()
    path = DATA_DIR / "games.jsonl.gz"
    with EngineBridge() as bridge, gzip.open(path, "wt", encoding="utf-8") as file:
        for hand in range(RECORDED_HANDS):
            replies: list = []
            play_hand(bridge, rng, stats, record=replies, probe=False)
            for reply in replies:
                file.write(json.dumps({"hand": hand, "reply": reply}) + "\n")
    print(f"wrote {path.name}: {RECORDED_HANDS} hands, {stats['action.win']} wins")


def main() -> int:
    reason = live_server_code_reason()
    if reason:
        print(f"Cannot rebuild the files: {reason}.", file=sys.stderr)
        return 1
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    write_evaluate_golden()
    write_recorded_games()
    return 0


if __name__ == "__main__":
    sys.exit(main())
