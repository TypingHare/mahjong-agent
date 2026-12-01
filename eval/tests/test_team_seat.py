"""Exercise the real tournament seat and harness without a provider or API key."""
import asyncio
import io
import json
import subprocess
import sys
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

EVAL = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(EVAL))
import llm_budget
import team_seat
from mahjong_harness.harness import Choice
from mahjong_harness.run_control import RunControl
from mahjong_harness.state import RULES_VERSION


def request(number, *, choose, phase="discard", forced=False):
    hand = [0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 12, 13, 13]
    if forced:
        hand[-1] = 18  # sole tile of the missing suit
    players = [
        dict(name=f"Seat{i}", score=0, wins=[], river=[], melds=[], missing=2, count=13)
        for i in range(4)
    ]
    players[0].update(hand=hand, count=len(hand))
    view = dict(
        key=f"test-deal/{number}", phase=phase, version=RULES_VERSION,
        dealer=0, redeals=0, turn=0, remaining=50, drawn=hand[-1],
        claim=None, claimKind=None, ledger=[], players=players,
        legalDiscards=[18] if forced else sorted(set(hand)), options=["discard"],
    )
    return dict(seat=0, choose=choose, view=view)


def stream(requests):
    return "".join(json.dumps(item) + "\n" for item in requests)


class AccountingDecider:
    source = "llm"
    name = "mocked-model"

    def __init__(self, control, fail_on=()):
        self.control = control
        self.fail_on = set(fail_on)
        self.choices = 0
        self.events = []

    async def decide(self, state, legal):
        self.choices += 1
        if self.choices in self.fail_on:
            raise RuntimeError("mocked decision failure")
        self.control.settle(0, 0.004, 7, 2)
        return Choice(legal.actions[0].id)

    def on_snapshot(self, state, events):
        self.events.append("finished" if state.game is None else state.game["key"])

    async def wait_for_background(self):
        self.events.append("drain")
        self.control.settle(0, 0.001, 3, 1)


class TeamSeatTests(unittest.TestCase):
    def setUp(self):
        self.control = RunControl(1, 20)
        self.decider = AccountingDecider(self.control)

    def play_mocked(self, requests):
        setup = SimpleNamespace(control=self.control, config=SimpleNamespace(backup_policy=True),
                                make_decider=lambda: self.decider, check_budget=lambda: None)
        output = io.StringIO()
        with patch.object(llm_budget, "create_paid_setup", return_value=setup), \
                patch.object(sys, "stdin", io.StringIO(stream(requests))), redirect_stdout(output):
            asyncio.run(team_seat.serve("LLM"))
        return [json.loads(line) for line in output.getvalue().splitlines()]

    def test_observe_decide_retry_forced_and_final_drain(self):
        observed, chosen, resent, forced, final = self.play_mocked([
            request(1, choose=False), request(1, choose=True), request(1, choose=True),
            request(2, choose=True, forced=True), request(3, choose=False, phase="finished"),
        ])
        self.assertEqual({}, observed)
        self.assertEqual(1, self.decider.choices)
        self.assertEqual("llm", chosen["controller"]["source"])
        self.assertFalse(chosen["fallback"])
        self.assertEqual({"inputTokens": 7, "outputTokens": 2, "costUsd": 0.004}, chosen["usage"])
        self.assertEqual(chosen["move"], resent["move"])
        self.assertEqual({"inputTokens": 0, "outputTokens": 0, "costUsd": 0}, resent["usage"])
        self.assertEqual("gate", forced["controller"]["source"])
        self.assertEqual(18, forced["move"]["tile"])
        self.assertEqual(["drain", "finished"], self.decider.events[-2:])
        self.assertAlmostEqual(0.001, final["usage"]["costUsd"])
        self.assertEqual((3, 1), (final["usage"]["inputTokens"], final["usage"]["outputTokens"]))

    def test_fallback_source_is_preserved(self):
        self.decider.fail_on.add(2)
        _, backup, _ = self.play_mocked([
            request(1, choose=True), request(2, choose=True), request(3, choose=False, phase="finished"),
        ])
        self.assertEqual("backup", backup["controller"]["source"])
        self.assertTrue(backup["fallback"])

    def test_no_successful_model_choice_invalidates_round(self):
        with self.assertRaisesRegex(RuntimeError, "No healthy live LLM decision stream"):
            self.play_mocked([request(1, choose=True, forced=True), request(2, choose=False, phase="finished")])

    def test_rejected_move_cannot_trigger_second_paid_decision(self):
        rejected = dict(request(1, choose=True), error="illegal tile")
        with self.assertRaisesRegex(RuntimeError, "Arena rejected"):
            self.play_mocked([request(1, choose=True), rejected])
        self.assertEqual(1, self.decider.choices)

    def test_real_l2_subprocess_acknowledges_observe_then_chooses(self):
        messages = [request(1, choose=False), request(1, choose=True), request(2, choose=False, phase="finished")]
        result = subprocess.run([sys.executable, "-B", str(EVAL / "team_seat.py"), "L2"],
                                input=stream(messages), text=True, capture_output=True, timeout=8)
        self.assertEqual(0, result.returncode, result.stderr)
        observed, choice, finished = [json.loads(line) for line in result.stdout.splitlines()]
        self.assertEqual({}, observed)
        self.assertEqual({}, finished)
        self.assertEqual("bot", choice["controller"]["source"])
        self.assertFalse(choice["fallback"])
        self.assertIn(choice["move"]["tile"], messages[1]["view"]["legalDiscards"])


if __name__ == "__main__":
    unittest.main()
