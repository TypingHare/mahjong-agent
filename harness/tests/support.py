"""Shared helpers for the tests.

Some tests compare the harness with the real server code. They need two things:

- Node.js on the PATH.
- The team repository's `game/` directory. Set the environment variable
  `MAHJONG_GAME_DIR` to its path. Without the variable, the tests look for
  `../game`, which is where it is when this workspace sits inside the team
  repository.

When either is missing, those tests are skipped, and the tests that use the
recorded files in `tests/data/` still run.
"""

from __future__ import annotations

import json
import random
import subprocess
from pathlib import Path
from typing import Any

from mahjong_harness.local_engine import find_game_dir, missing_requirement

WORKSPACE_ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = WORKSPACE_ROOT / "tests" / "data"
TOOLS_DIR = WORKSPACE_ROOT / "tools"

# Plain events are listed several times, so they are drawn more often. The
# "heaven" and "earth" events replace the pattern, which hides the others.
EVENTS = (
    None,
    None,
    "self",
    "self",
    "discard",
    "discard",
    "replacement",
    "afterKong",
    "rob",
    "heaven",
    "earth",
)


def game_dir() -> Path | None:
    """Return the team repository's `game/` directory, or None if it is not there."""
    return find_game_dir()


def live_server_code_reason() -> str | None:
    """Return why the live comparison cannot run, or None when it can."""
    return missing_requirement()


def live_scores_are_zero_sum() -> bool:
    """Return whether the server code used by the live tests is zero-sum.

    Rules version 2 never lets a displayed score go below zero. From version 3
    on a score can be negative and the four scores add up to zero. The harness
    plays under both, so the live tests check whichever rule the code has.
    """
    directory = game_dir()
    assert directory is not None
    text = (directory / "lib" / "engine.js").read_text(encoding="utf-8")
    return 'VERSION = "sichuan-blood-battle-2"' not in text


def check_scores(scores: list[int], ledger: list[dict[str, Any]]) -> None:
    """T9: check the displayed scores of one hand against its ledger.

    A ledger line of rules version 2 has `debit` and `credit`: what was really
    taken and given, because a score stops at zero. Later versions have only
    `amount`, and every score is exactly what the seat received minus what it
    paid.
    """
    if any("debit" in line for line in ledger):
        assert all(score >= 0 for score in scores)
        assert sum(scores) == sum(line["credit"] - line["debit"] for line in ledger)
        return
    net = [0] * len(scores)
    for line in ledger:
        net[line["from"]] -= line["amount"]
        net[line["to"]] += line["amount"]
    assert list(scores) == net
    assert sum(scores) == 0


def js_evaluate(cases: list[dict[str, Any]]) -> list[dict[str, Any] | None]:
    """Run the server's `evaluate()` on every case and return its results."""
    directory = game_dir()
    assert directory is not None
    text = "\n".join(json.dumps(case) for case in cases) + "\n"
    done = subprocess.run(
        [
            "node",
            str(TOOLS_DIR / "evaluate_cases.mjs"),
            str(directory / "lib" / "scoring.js"),
        ],
        input=text,
        capture_output=True,
        text=True,
        check=True,
    )
    return [json.loads(line) for line in done.stdout.splitlines() if line.strip()]


def _winning_shape(rng: random.Random, suits: list[int], sets: int) -> list[int]:
    """Return the tiles of `sets` random sets plus one pair, from the given suits.

    The result can hold more than four copies of one tile. That is useful: the
    server must reject such a hand, and the port must agree.
    """
    tiles: list[int] = []
    for _ in range(sets):
        base = 9 * rng.choice(suits)
        if rng.random() < 0.45:
            tiles.extend([base + rng.randrange(9)] * 3)
        else:
            start = rng.randrange(7)
            tiles.extend(base + start + i for i in range(3))
    tiles.extend([9 * rng.choice(suits) + rng.randrange(9)] * 2)
    return tiles


def random_case(rng: random.Random) -> dict[str, Any]:
    """Return one random input for `evaluate()`.

    Purely random hands almost never win, so most cases start from a winning
    shape and are then changed a little. The mix covers melds, the missing
    suit, seven pairs, one-suit hands, terminal hands, and wrong hand sizes.
    """
    missing = rng.choice([0, 1, 2, 0, 1, 2, None])
    live = [s for s in range(3) if s != missing]
    suits = [rng.choice(live)] if rng.random() < 0.35 else live
    meld_count = rng.choice([0, 0, 0, 1, 1, 2, 3, 4])
    melds = []
    for _ in range(meld_count):
        # A meld is sometimes in the missing suit, which the server rejects.
        meld_suit = rng.choice(suits if rng.random() < 0.95 else [0, 1, 2])
        tile = 9 * meld_suit + rng.choice([0, 8, 1, 4, 7, rng.randrange(9)])
        meld: dict[str, Any] = {"size": rng.choice([3, 3, 4]), "tile": tile}
        if meld["size"] == 4 and rng.random() < 0.3:
            meld["concealed"] = True
        else:
            meld["from"] = rng.randrange(4)
        melds.append(meld)

    size = 14 - 3 * meld_count
    kind = rng.random()
    if kind < 0.2 and meld_count == 0:
        # Seven pairs, sometimes with four of a kind.
        hand = []
        while len(hand) < 14:
            tile = 9 * rng.choice(suits) + rng.randrange(9)
            hand.extend([tile] * (4 if rng.random() < 0.12 else 2))
        hand = hand[:14]
    elif kind < 0.3:
        # Terminal sets only, for the "terminals" patterns.
        hand = []
        for _ in range(4 - meld_count):
            base = 9 * rng.choice(suits)
            hand.extend(
                rng.choice(
                    [
                        [base, base, base],
                        [base + 8] * 3,
                        [base, base + 1, base + 2],
                        [base + 6, base + 7, base + 8],
                    ]
                )
            )
        hand.extend([9 * rng.choice(suits) + rng.choice([0, 8])] * 2)
    elif kind < 0.4:
        # Triplets of ranks 2, 5, 8, for the "258" pattern.
        hand = []
        for _ in range(4 - meld_count):
            hand.extend([9 * rng.choice(suits) + rng.choice([1, 4, 7])] * 3)
        hand.extend([9 * rng.choice(suits) + rng.choice([1, 4, 7])] * 2)
    elif kind < 0.9:
        hand = _winning_shape(rng, suits, 4 - meld_count)
    else:
        hand = [rng.randrange(27) for _ in range(size)]

    # Change zero, one or two tiles, so near misses are covered too.
    for _ in range(rng.choice([0, 0, 0, 0, 0, 0, 1, 1, 2])):
        if hand:
            hand[rng.randrange(len(hand))] = rng.randrange(27)
    # Rarely, a wrong hand size.
    if rng.random() < 0.02 and hand:
        hand = hand[:-1] if rng.random() < 0.5 else hand + [rng.randrange(27)]

    rng.shuffle(hand)
    return {
        "p": {"melds": melds, "missing": missing},
        "hand": hand,
        "event": rng.choice(EVENTS),
    }
