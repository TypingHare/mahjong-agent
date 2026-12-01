"""Tests for the harness flow: gate, decider, backup, stale answers and the log.

Covers H-AC2 (backup wins), H-AC3, H-AC4, H-AC10 / T10, H-AC11, H-AC12,
H-AC15 and part of H-AC16 from docs/agent/agent-behavior.zh.md, section 14,
and the moves the server makes for a seat that ran out of time.
"""

import asyncio
import json
import re
from typing import Any

from mahjong_harness.actions import LegalActions
from mahjong_harness.decision_log import DecisionLog
from mahjong_harness.gate import BACKUP, DECIDE, NOTHING, SINGLE, gate
from mahjong_harness.harness import Choice, Harness
from mahjong_harness.state import OpponentNote, Plan, SeatState
from tests.test_state_actions import (
    NAMES,
    READY,
    frame,
    make_game,
    my_turn,
    state_for,
)

# A complete hand: the server offers a win and every discard.
WIN_TURN = my_turn(READY + [13], ["discard", "win"], drawn=13)


class FakeDecider:
    """A decider for tests. It counts its calls and can fail or wait."""

    source = "llm"

    def __init__(
        self,
        pick: Any = None,
        error: Exception | None = None,
        wait: asyncio.Event | None = None,
    ) -> None:
        self.pick = pick or (lambda legal: legal.actions[0].id)
        self.error = error
        self.wait = wait
        self.calls = 0
        self.seen: list[LegalActions] = []

    async def decide(self, state: SeatState, legal: LegalActions) -> Choice:
        self.calls += 1
        self.seen.append(legal)
        if self.wait:
            await self.wait.wait()
        if self.error:
            raise self.error
        return Choice(self.pick(legal), {"note": "test"})


def run(harness: Harness, game: dict[str, Any] | None, **extra: Any) -> Any:
    """Send one snapshot to the harness and return its answer."""
    return asyncio.run(harness.on_state(frame(game, **extra)))


def single_action_turn() -> dict[str, Any]:
    """Return a turn where the hand holds one kind of tile: one legal action."""
    game = my_turn([5, 5], ["discard"])
    game["players"][0]["melds"] = [
        {"size": 3, "tile": tile, "from": 1} for tile in (0, 9, 10, 11)
    ]
    return game


def test_gate_results():
    empty = LegalActions(key="k", situation="none", deadline=None)
    assert gate(empty) == NOTHING

    harness = Harness(FakeDecider())
    run(harness, single_action_turn())
    assert harness.counts["gate"] == 1

    state = SeatState()
    state.update(frame(WIN_TURN))
    from mahjong_harness.actions import legal_actions

    legal = legal_actions(state)
    assert gate(legal) == DECIDE
    assert gate(legal, llm_allowed=False) == BACKUP
    one = LegalActions("k", "discard", None, legal.actions[:1])
    assert gate(one) == SINGLE
    # One action is played by the code even when the LLM is turned off.
    assert gate(one, llm_allowed=False) == SINGLE


def test_h_ac3_no_options_means_no_call_and_no_message():
    decider = FakeDecider()
    harness = Harness(decider)

    assert run(harness, make_game()) is None
    assert decider.calls == 0
    assert sum(harness.counts.values()) == 0


def test_h_ac3_one_legal_action_is_played_without_the_decider():
    decider = FakeDecider()
    harness = Harness(decider)

    message = run(harness, single_action_turn())

    assert message == {"action": "discard", "tile": 5, "key": "hand-1/10"}
    assert decider.calls == 0
    assert harness.counts == {"gate": 1}


def test_h_ac4_two_or_more_actions_always_go_to_the_decider():
    decider = FakeDecider(pick=lambda legal: legal.actions[-1].id)
    harness = Harness(decider)

    message = run(harness, WIN_TURN)

    assert decider.calls == 1
    # The win is one of the candidates; the decider chooses whether to take it.
    assert "win" in [a.kind for a in decider.seen[0].actions]
    assert message == {"action": "win", "key": "hand-1/10"}
    assert harness.counts == {"llm": 1}


def test_passing_a_win_is_noted_for_later_prompts():
    harness = Harness(FakeDecider(pick=lambda legal: legal.actions[0].id))

    message = run(harness, WIN_TURN)

    assert message["action"] == "discard"
    assert harness.state.my_decisions[-1]["passed_win"] is True


def test_t10_a_repeated_snapshot_is_decided_once():
    decider = FakeDecider()
    harness = Harness(decider)

    first = run(harness, WIN_TURN)
    second = run(harness, WIN_TURN)

    assert first is not None and second is None
    assert decider.calls == 1


def test_h_ac2_backup_takes_the_win_when_the_decider_fails():
    harness = Harness(FakeDecider(error=TimeoutError("too slow")))

    message = run(harness, WIN_TURN)

    assert message == {"action": "win", "key": "hand-1/10"}
    assert harness.counts == {"backup": 1}


def test_backup_without_a_win_is_the_first_action_of_the_internal_ranking():
    game = my_turn(READY + [20], ["discard"], drawn=20)
    harness = Harness(FakeDecider(error=ValueError("bad JSON")))

    message = run(harness, game)

    # 一筒 is in the missing suit and useless; throwing it keeps the hand ready.
    assert message == {"action": "discard", "tile": 20, "key": "hand-1/10"}


def test_an_id_that_is_not_in_the_list_falls_back_to_backup():
    harness = Harness(FakeDecider(pick=lambda legal: "a99"))

    message = run(harness, WIN_TURN)

    assert message == {"action": "win", "key": "hand-1/10"}
    assert harness.counts == {"backup": 1}


def test_backup_policy_off_sends_nothing():
    harness = Harness(FakeDecider(error=TimeoutError()), backup_policy=False)

    assert run(harness, WIN_TURN) is None
    assert harness.counts == {"backup": 1}


def test_h_ac16_llm_turned_off_uses_backup_without_a_call():
    decider = FakeDecider()
    harness = Harness(decider)
    harness.llm_allowed = False

    message = run(harness, WIN_TURN)

    assert decider.calls == 0
    assert message == {"action": "win", "key": "hand-1/10"}
    assert harness.counts == {"backup": 1}


def test_h_ac15_a_late_answer_for_an_old_key_is_not_sent():
    async def scenario() -> tuple[Any, Any, Harness]:
        gate_open = asyncio.Event()
        harness = Harness(FakeDecider(wait=gate_open))
        slow = asyncio.create_task(harness.on_state(frame(WIN_TURN)))
        await asyncio.sleep(0)  # the decider is now waiting
        # The server moved on: a new key arrives before the answer.
        newer = await harness.on_state(frame(make_game(key="hand-1/11")))
        gate_open.set()
        return await slow, newer, harness

    late, newer, harness = asyncio.run(scenario())

    assert late is None
    assert newer is None
    assert harness.state.game["key"] == "hand-1/11"


def test_a_refused_message_is_recorded_and_not_sent_again():
    harness = Harness(FakeDecider())
    run(harness, WIN_TURN)

    harness.on_error({"type": "error", "error": "invalidMove"})

    assert harness.counts["rejected"] == 1
    assert run(harness, WIN_TURN) is None  # same key: no second message


def test_the_decision_log_has_one_file_for_each_hand(tmp_path):
    harness = Harness(FakeDecider(), log=DecisionLog(tmp_path))
    message = frame(WIN_TURN)
    message["room"]["id"] = 7
    asyncio.run(harness.on_state(message))
    harness.on_error({"type": "error", "error": "invalidMove"})
    record = {
        "players": NAMES,
        "winners": ["Ann"],
        "scores": [1, 0, 0, 0],
        "endReason": "wall",
        "results": [{"name": name} for name in NAMES],
        "ledger": [{"id": 1, "type": "ready", "from": "Bob", "to": "Ann", "amount": 1}],
    }
    asyncio.run(harness.on_state(frame(None, last=record)))

    files = list(tmp_path.glob("*.json"))
    assert len(files) == 1
    assert re.fullmatch(r"\d{8}-\d{6}_7_0\.json", files[0].name)
    text = files[0].read_text(encoding="utf-8")
    assert not any(name in text for name in NAMES)  # no usernames
    saved = json.loads(text)
    decision = saved["decisions"][0]
    assert decision["source"] == "llm"
    assert decision["key"] == "hand-1/10"
    assert decision["sent"]["action"] == "discard"
    assert decision["rejected"] is True and decision["error"] == "invalidMove"
    assert [c["id"] for c in decision["candidates"]][:2] == ["a0", "a1"]
    assert saved["result"] == {
        "end": "wall",
        "scores": [1, 0, 0, 0],
        "nominal": [1, -1, 0, 0],
        # Who paid whom, by seat number: the diagnosis counts deal-ins from it.
        "ledger": [{"type": "ready", "from": 1, "to": 0, "amount": 1, "reason": None}],
    }


# --- Moves the server made for this seat (it ran out of time) ----------------


def after_my_discard(tile: int = 13, key: str = "hand-1/11") -> dict[str, Any]:
    """Return the snapshot after seat 0 discarded `tile` from WIN_TURN's hand."""
    game = make_game(key=key)
    game["players"][0]["river"] = [tile]
    return game


def test_an_answer_in_time_is_not_counted_as_the_servers_move():
    harness = Harness(FakeDecider())
    assert run(harness, WIN_TURN) is not None

    run(harness, after_my_discard())

    assert harness.counts["server"] == 0


def test_a_move_made_while_the_decider_still_thinks_is_the_servers(tmp_path):
    async def scenario() -> Harness:
        gate_open = asyncio.Event()
        harness = Harness(FakeDecider(wait=gate_open), log=DecisionLog(tmp_path))
        slow = asyncio.create_task(harness.on_state(frame(WIN_TURN)))
        await asyncio.sleep(0)  # the decider is now waiting
        # The deadline passed: the server discarded 五条 for this seat.
        await harness.on_state(frame(after_my_discard(13)))
        gate_open.set()
        assert await slow is None
        return harness

    harness = asyncio.run(scenario())

    assert harness.counts["server"] == 1
    saved = json.loads(next(tmp_path.glob("*.json")).read_text(encoding="utf-8"))
    served = [d for d in saved["decisions"] if d["source"] == "server"]
    assert len(served) == 1
    assert served[0]["key"] == "hand-1/10"
    assert served[0]["played"] == {"kind": "discard", "tile": 13}
    assert served[0]["sent"] is None


def test_a_refused_answer_means_the_server_plays():
    harness = Harness(FakeDecider())
    run(harness, WIN_TURN)
    harness.on_error({"type": "error", "error": "invalidMove"})
    assert harness.counts["server"] == 0  # the decision is still open

    run(harness, after_my_discard())

    assert harness.counts["server"] == 1


def test_a_refusal_that_arrives_after_the_table_moved_on_is_counted_once():
    harness = Harness(FakeDecider())
    run(harness, WIN_TURN)
    # The answer crossed the deadline: first the new snapshot, then the error.
    run(harness, after_my_discard())
    assert harness.counts["server"] == 0

    harness.on_error({"type": "error", "error": "invalidMove"})
    harness.on_error({"type": "error", "error": "invalidMove"})

    assert harness.counts["server"] == 1


def test_with_backup_off_a_failed_decision_is_left_to_the_server():
    harness = Harness(FakeDecider(error=RuntimeError("no answer")), backup_policy=False)
    assert run(harness, WIN_TURN) is None

    run(harness, after_my_discard())

    assert harness.counts["server"] == 1


def test_an_answer_that_was_never_sent_is_the_servers_move():
    harness = Harness(FakeDecider())
    assert run(harness, WIN_TURN) is not None
    run(harness, after_my_discard())

    harness.on_unsent("hand-1/10")
    harness.on_unsent("hand-1/10")

    assert harness.counts["server"] == 1


def test_an_open_decision_at_the_end_of_the_hand_is_the_servers_move():
    harness = Harness(FakeDecider(error=RuntimeError("no answer")), backup_policy=False)
    run(harness, WIN_TURN)
    record = {
        "players": NAMES,
        "winners": [],
        "scores": [0, 0, 0, 0],
        "results": [{"name": name} for name in NAMES],
        "ledger": [],
        "endReason": "wall",
    }

    run(harness, None, last=record)

    assert harness.counts["server"] == 1


# --- An answer that was lost with the connection ------------------------------


def test_an_answer_that_could_not_be_sent_goes_out_with_the_next_snapshot():
    decider = FakeDecider()
    harness = Harness(decider)
    first = run(harness, WIN_TURN)
    harness.on_unsent("hand-1/10")  # the connection was down

    again = run(harness, WIN_TURN)

    assert again == first
    assert decider.calls == 1  # the same answer; no new decision
    assert run(harness, WIN_TURN) is None  # and only once
    run(harness, after_my_discard())
    assert harness.counts["server"] == 0 and harness.counts["sent_late"] == 1


def test_after_a_reconnect_an_answer_that_did_not_arrive_is_sent_again():
    decider = FakeDecider()
    harness = Harness(decider)
    first = run(harness, WIN_TURN)

    harness.on_reconnect()
    # The server still asks for the same decision: it never got the answer.
    again = run(harness, WIN_TURN)

    assert again == first and decider.calls == 1
    assert run(harness, WIN_TURN) is None


def test_after_a_reconnect_nothing_is_sent_when_the_table_moved_on():
    harness = Harness(FakeDecider())
    run(harness, WIN_TURN)

    harness.on_reconnect()

    assert run(harness, after_my_discard()) is None
    assert harness.counts["server"] == 0


def test_a_refused_answer_is_not_sent_again_after_a_reconnect():
    harness = Harness(FakeDecider())
    run(harness, WIN_TURN)
    harness.on_error({"type": "error", "error": "invalidMove"})

    harness.on_reconnect()

    assert run(harness, WIN_TURN) is None


# --- Claims that do not happen, and redeals ----------------------------------


def test_h_ac11_a_pung_cancelled_by_a_win_keeps_the_state_right():
    hand = [0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 13, 13]
    claim = make_game(phase="claim", claim=13, claimKind="discard", turn=1)
    claim["options"] = ["pung", "pass"]
    claim["players"][0]["hand"] = list(hand)
    claim["players"][1]["river"] = [13]
    harness = Harness(FakeDecider(pick=lambda legal: "a1"))

    sent = run(harness, claim)
    assert sent is not None and sent["action"] == "pung"

    # Seat 3 also wanted the tile and won it. The pung never happened.
    after = make_game(key="hand-1/11", turn=2)
    after["players"][0]["hand"] = list(hand)
    after["players"][1]["river"] = [13]
    after["players"][3]["win"] = {
        "event": "discard",
        "tile": 13,
        "hand": READY + [13],
        "eventId": 11,
        "amount": 1,
        "pattern": "ordinary",
    }
    after["ledger"] = [
        {
            "id": 1,
            "event": 11,
            "type": "win",
            "from": "Bob",
            "to": "Dan",
            "amount": 1,
            "debit": 0,
            "credit": 1,
            "reason": "discard",
        }
    ]
    assert run(harness, after) is None

    state = harness.state
    me = state.game["players"][0]
    assert me["melds"] == [] and me["hand"] == hand
    kinds = [event["type"] for event in state.events]
    assert "win" in kinds and "pung" not in kinds
    # The tile counts are those of a fresh reading of the same snapshot.
    assert state.seen == state_for(after).seen
    # The pung was answered in time, so it is not a move by the server.
    assert harness.counts["server"] == 0


def test_h_ac12_a_redeal_clears_the_state_and_the_memory_of_the_hand():
    harness = Harness(FakeDecider())
    run(harness, make_game(phase="exchange", key="hand-3/0", options=["exchange"]))
    state = harness.state
    state.plan = Plan("做清一色", "pure", 0, 0, 0)
    state.notes.append(OpponentNote(1, "flush", 0, "缺筒，一直打万", 3, "observer"))
    state.my_decisions.append({"key": "hand-3/0", "kind": "exchange"})
    state.shanten_log.append(3)

    redealt = make_game(phase="exchange", key="hand-3/4", redeals=1)
    redealt["options"] = ["exchange"]
    run(harness, redealt)

    assert [event["type"] for event in state.events] == ["redeal"]
    assert state.plan is None
    assert state.notes == []
    assert state.my_decisions == [] or state.my_decisions[0]["key"] == "hand-3/4"
    assert state.shanten_log == []
    assert not state.gap
