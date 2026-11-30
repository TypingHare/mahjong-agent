"""Bots playing whole hands through the full harness, on the server's real engine.

Covers H-AC1 and H-AC5 on a small sample: the engine accepts every message the
harness sends. Needs Node.js and the server code; skipped without them.
"""

import json

import pytest

from mahjong_harness.local_match import run_batch, summarize
from tests.support import live_scores_are_zero_sum, live_server_code_reason

HANDS = 12


def test_bots_play_through_the_harness_without_a_refused_message(tmp_path):
    reason = live_server_code_reason()
    if reason:
        pytest.skip(reason)

    results = run_batch(["L2", "L1", "L0", "L0"], HANDS, seed=3, log_directory=tmp_path)

    assert len(results) == HANDS
    for result in results:
        assert result.rejected == 0
        # Nominal points: zero in total. Displayed scores: the same as the
        # nominal points from rules version 3 on, never below zero in version 2.
        assert sum(result.nominal) == 0
        if live_scores_are_zero_sum():
            assert list(result.scores) == list(result.nominal)
        else:
            assert all(score >= 0 for score in result.scores)
        # L0 is the server's timeout player: it never wins.
        for seat, name in enumerate(result.bots):
            assert not (name == "L0" and result.won[seat])
    assert sum(result.sources["bot"] for result in results) > 200

    summary = summarize(results)
    assert set(summary) == {"L0", "L1", "L2"}
    assert summary["L0"]["samples"] == 2 * HANDS

    # One decision log for each seat of each hand, each with a result.
    files = sorted(tmp_path.glob("*.json"))
    assert len(files) == 4 * HANDS
    saved = json.loads(files[0].read_text(encoding="utf-8"))
    assert saved["decisions"] and "nominal" in saved["result"]
    assert all(d["source"] in ("bot", "gate") for d in saved["decisions"])
