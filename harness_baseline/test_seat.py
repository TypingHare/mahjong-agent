"""Offline checks for the visible prompt and the complete, unranked menu."""

import json
import unittest
from itertools import combinations
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import seat
from seat import legal_moves, prompt_for


def request():
    hand = [0, 0, 1, 2, 3, 4, 5, 6, 9, 10, 11, 18, 19, 20]
    players = [
        {"name": f"Player{i}", "melds": [], "river": [], "count": 13} for i in range(4)
    ]
    players[0].update(hand=hand, missing=0, count=len(hand))
    return {
        "seat": 0,
        "view": {
            "version": "sichuan-blood-battle-3",
            "key": "test/0",
            "phase": "exchange",
            "players": players,
            "options": ["exchange"],
            "legalDiscards": [],
            "drawn": None,
            "deadline": 9000,
            "turn": 0,
        },
    }


class PromptTests(unittest.TestCase):
    def test_timeout_and_hard_failure_diagnostics(self):
        import httpx2
        from openai import APITimeoutError, RateLimitError

        request = httpx2.Request("POST", "https://example.invalid")
        timeout = seat.LLMError("private details")
        for cause in [TimeoutError(), APITimeoutError(request=request)]:
            timeout.__cause__ = cause
            self.assertEqual(
                seat.failure_details(timeout), {"kind": "timeout", "limitSeconds": 45}
            )
        timeout.__cause__ = RateLimitError(
            "private details", response=httpx2.Response(429, request=request), body=None
        )
        self.assertEqual(
            seat.failure_details(timeout), {"kind": "RateLimitError", "httpStatus": 429}
        )
        timeout.__cause__ = seat.BudgetError(
            "Shared benchmark budget cannot cover another request"
        )
        self.assertEqual(seat.failure_details(timeout)["kind"], "budget")

    def test_exchange_keeps_every_distinct_legal_combination(self):
        from mahjong_harness.state import SnapshotError

        req = request()
        view = req["view"]
        view["seed"] = "secret"
        prompt, moves = prompt_for(req)
        offered = [tuple(move["tiles"]) for move in moves]
        expected = {
            t
            for t in combinations(sorted(view["players"][0]["hand"]), 3)
            if t[0] // 9 == t[-1] // 9
        }
        self.assertEqual(len(offered), len(expected))
        self.assertEqual(set(offered), expected)
        self.assertGreater(len(offered), 9)
        self.assertNotIn("secret", prompt)
        self.assertNotIn("deadline", json.loads(prompt)["state"])
        self.assertNotIn("key", json.loads(prompt)["state"])
        view["players"][2]["hand"] = [4]
        with self.assertRaises(SnapshotError):
            prompt_for(req)

    def test_missing_suit_and_claim_choices_are_unranked(self):
        view = request()["view"]
        view.update(
            phase="discard",
            options=["win", "kong", "discard"],
            legalDiscards=[0, 9, 24],
        )
        view["players"][0].update(
            hand=[0, 0, 0, 0, 9, 9, 9, 9, 24], melds=[{"size": 3, "tile": 24}]
        )
        moves = legal_moves(view, 0)
        self.assertEqual(
            {m["tile"] for m in moves if m["action"] == "discard"}, {0, 9, 24}
        )
        self.assertEqual({m["tile"] for m in moves if m["action"] == "kong"}, {9, 24})
        self.assertIn({"action": "win"}, moves)
        view.update(phase="claim", options=["kong", "pass", "pung", "win"])
        self.assertEqual(
            legal_moves(view, 0),
            [{"action": s} for s in ("kong", "pass", "pung", "win")],
        )
        view.update(phase="missing", options=["missing"])
        self.assertEqual([m["missing"] for m in legal_moves(view, 0)], [0, 1, 2])


class BudgetTests(unittest.TestCase):
    def test_shared_and_per_game_ledgers_charge_one_call(self):
        with TemporaryDirectory() as temp:
            path = Path(temp) / "shared.sqlite"
            with patch.object(seat, "LEDGER", path):
                with self.assertRaises(seat.sqlite3.OperationalError):
                    seat.FridayBudget()
                self.assertFalse(path.exists())
                seat.Ledger(path, 20 * seat.USD_UNIT, seat.OWNER)
                game = seat.Ledger(
                    Path(temp) / "game.sqlite", seat.USD_UNIT, seat.MODEL
                )
                ledger = seat.SharedAttemptLedger(game, seat.FridayBudget())
                ids = ledger.reserve(seat.RATE, "chat")
                ledger.settle(ids, seat.RATE, 100, 10)
                self.assertEqual(
                    seat.FridayBudget().available,
                    20 * seat.USD_UNIT - seat.RATE.amount(100, 10),
                )


if __name__ == "__main__":
    unittest.main()
