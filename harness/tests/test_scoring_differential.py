"""T14: the Python `evaluate()` must agree with the server's `evaluate()`.

Two tests:

- The live test sends 100,000 random hands to the server's real JavaScript
  code and compares every answer. It needs Node.js and the server code (see
  `tests/support.py`), and is skipped without them.
- The recorded test replays answers that the server's code gave earlier. It
  always runs. Rebuild the file with `tools/make_fixtures.py` when
  `game/lib/scoring.js` changes.
"""

import gzip
import json
import random

import pytest

from mahjong_harness.scoring import evaluate
from tests.support import (
    DATA_DIR,
    js_evaluate,
    live_server_code_reason,
    random_case,
)

LIVE_CASES = 100_000
GOLDEN_FILE = DATA_DIR / "evaluate_golden.jsonl.gz"


def test_python_evaluate_matches_the_server_code_live():
    reason = live_server_code_reason()
    if reason:
        pytest.skip(reason)
    rng = random.Random(20261128)
    cases = [random_case(rng) for _ in range(LIVE_CASES)]

    expected = js_evaluate(cases)

    assert len(expected) == len(cases)
    wins = 0
    for case, want in zip(cases, expected, strict=True):
        got = evaluate(case["p"], case["hand"], case["event"])
        assert got == want, f"different result for {json.dumps(case)}"
        wins += want is not None
    # The comparison is only meaningful if many of the hands are real wins.
    assert wins > LIVE_CASES // 5


def test_python_evaluate_matches_the_recorded_server_answers():
    with gzip.open(GOLDEN_FILE, "rt", encoding="utf-8") as file:
        rows = [json.loads(line) for line in file if line.strip()]

    assert len(rows) >= 2000
    patterns = set()
    for row in rows:
        case, want = row["case"], row["result"]
        got = evaluate(case["p"], case["hand"], case["event"])
        assert got == want, f"different result for {json.dumps(case)}"
        if want:
            patterns.add(want["pattern"])
    # Every pattern name of the server appears in the recorded answers.
    assert patterns == {
        "ordinary",
        "triplets",
        "pure",
        "terminals",
        "pairs",
        "pureTriplets",
        "258",
        "dragon",
        "purePairs",
        "pureTerminals",
        "pureDragon",
        "heaven",
        "earth",
    }
