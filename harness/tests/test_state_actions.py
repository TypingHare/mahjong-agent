"""Unit tests for state tracking, the legal action list and the tools.

These use small hand-made snapshots. The tests in `test_engine_games.py` check
the same code on whole hands from the real engine.

Tiles: 万 0–8, 条 9–17, 筒 18–26.
"""

from typing import Any

import pytest

from mahjong_harness.actions import act, legal_actions
from mahjong_harness.scoring import evaluate
from mahjong_harness.state import RULES_VERSION, LeakError, SeatState, SnapshotError
from mahjong_harness.tools import (
    claim_report,
    current_win,
    exchange_options,
    flow_facts,
    missing_options,
    nominal_scores,
    score_win,
    waits,
    win_event,
)

NAMES = ["Ann", "Bob", "Cat", "Dan"]
# 123 456 789 万, 234 条, then one more tile: complete with a second 五条.
READY = [0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 12, 13]


def make_game(me: int = 0, **changes: Any) -> dict[str, Any]:
    """Return a `room.game` snapshot for seat `me`, in the server's shape."""
    players = []
    for seat, name in enumerate(NAMES):
        player: dict[str, Any] = {
            "name": name,
            "score": 0,
            "wins": [],
            "river": [],
            "melds": [],
            "missing": 2,
            "count": 13,
        }
        if seat == me:
            player["hand"] = list(READY)
        players.append(player)
    game = {
        "phase": "discard",
        "turn": 1,
        "remaining": 50,
        "deadline": 1795800000000,
        "drawn": None,
        "claim": None,
        "claimKind": None,
        "version": RULES_VERSION,
        "key": "hand-1/10",
        "dealer": 0,
        "redeals": 0,
        "ledger": [],
        "sent": [18, 19, 20],
        "received": [3, 4, 5],
        "legalDiscards": [],
        "options": [],
        "players": players,
    }
    game.update(changes)
    return game


def frame(game: dict[str, Any] | None, me: int = 0, last: Any = None) -> dict[str, Any]:
    """Wrap a game in the server's `state` message for seat `me`."""
    return {"type": "state", "name": NAMES[me], "room": {"game": game, "last": last}}


def state_for(game: dict[str, Any], me: int = 0) -> SeatState:
    state = SeatState()
    state.update(frame(game, me))
    return state


def my_turn(hand: list[int], options: list[str], **changes: Any) -> dict[str, Any]:
    """Return a snapshot where seat 0 is to discard from `hand`."""
    game = make_game(turn=0, legalDiscards=list(hand), options=options, **changes)
    game["players"][0]["hand"] = list(hand)
    game["players"][0]["count"] = len(hand)
    return game


# --- State tracking ---------------------------------------------------------


def test_usernames_are_replaced_by_seat_numbers():
    ledger = [
        {
            "id": 1,
            "event": 3,
            "type": "kong",
            "from": "Bob",
            "to": "Ann",
            "amount": 2,
            "debit": 0,
            "credit": 2,
            "reason": "concealed",
        }
    ]
    state = state_for(make_game(ledger=ledger))

    assert state.me == 0
    assert all("name" not in player for player in state.game["players"])
    assert state.game["ledger"][0]["from"] == 1
    assert state.game["ledger"][0]["to"] == 0
    # Field names keep the server's spelling.
    assert "legalDiscards" in state.game


def test_another_seats_hand_is_a_leak():
    game = make_game()
    game["players"][2]["hand"] = [0, 1, 2]

    with pytest.raises(LeakError):
        SeatState().update(frame(game))


def test_unknown_rules_version_is_refused():
    with pytest.raises(SnapshotError, match="rules version"):
        SeatState().update(frame(make_game(version="sichuan-blood-battle-1")))


def test_rules_version_3_is_accepted():
    """Version 3 only lets scores go below zero; the moves are the same."""
    state = SeatState()
    state.update(frame(make_game(version="sichuan-blood-battle-3")))
    assert state.game is not None


def test_a_spectator_snapshot_is_refused():
    message = frame(make_game())
    message["name"] = "Eve"

    with pytest.raises(SnapshotError):
        SeatState().update(message)


def test_repeated_key_gives_no_events_but_keeps_the_newest_snapshot():
    state = state_for(make_game(phase="claim", claim=13, claimKind="discard"))
    again = make_game(phase="claim", claim=13, claimKind="discard", options=["pass"])

    assert state.update(frame(again)) == []
    assert state.game["options"] == ["pass"]


def test_discard_draw_and_pung_become_events():
    state = state_for(make_game())
    assert state.gap  # joined in the middle of a hand

    after = make_game(key="hand-1/11", turn=2, remaining=49)
    after["players"][1]["river"] = [16]
    after["players"][2]["count"] = 14
    events = state.update(frame(after))
    assert [(e["type"], e["seat"]) for e in events] == [("discard", 1), ("draw", 2)]
    assert events[0]["tile"] == 16 and events[0]["afterKong"] is False
    assert events[1]["tile"] is None  # another seat's draw is hidden

    claimed = make_game(key="hand-1/12", turn=2, remaining=49, phase="claim")
    claimed["players"][1]["river"] = [16]
    claimed["players"][2]["river"] = [25]
    state.update(frame(claimed))
    pung = make_game(key="hand-1/13", turn=3, remaining=49)
    pung["players"][1]["river"] = [16]
    pung["players"][3]["melds"] = [{"size": 3, "tile": 25, "from": 2}]
    events = state.update(frame(pung))
    assert [(e["type"], e["seat"]) for e in events] == [("pung", 3)]
    assert events[0]["tile"] == 25 and events[0]["source"] == 2
    assert [e["n"] for e in state.events] == [1, 2, 3, 4]


def test_a_jump_in_the_step_number_sets_gap():
    state = SeatState()
    fresh = make_game(phase="exchange", key="hand-2/0", options=["exchange"])
    state.update(frame(fresh))
    assert not state.gap

    state.update(frame(make_game(key="hand-2/9")))

    assert state.gap


def test_redeal_clears_the_hand_and_adds_an_event():
    state = SeatState()
    state.update(frame(make_game(phase="exchange", key="hand-3/0")))
    state.update(frame(make_game(phase="exchange", key="hand-3/4", redeals=1)))

    assert [e["type"] for e in state.events] == ["redeal"]
    assert not state.gap


def test_end_of_hand_gives_final_events_and_clears_the_game():
    state = state_for(make_game())
    record = {
        "players": NAMES,
        "winners": ["Bob"],
        "scores": [0, 1, 0, 0],
        "results": [{"name": n} for n in NAMES],
        "ledger": [
            {
                "id": 1,
                "type": "ready",
                "from": "Ann",
                "to": "Bob",
                "amount": 1,
                "debit": 0,
                "credit": 1,
                "reason": "bestWait",
            }
        ],
    }

    events = state.update(frame(None, last=record))

    assert [e["type"] for e in events] == ["payment", "finished"]
    assert events[0]["kind"] == "ready" and events[0]["payer"] == 0
    assert state.game is None
    assert state.last["winners"] == [1]
    assert "Bob" not in str(state.last)


def test_seen_counts_follow_the_rules_for_claimed_winning_tiles():
    game = make_game()
    game["players"][1]["river"] = [13, 20]
    game["players"][2]["melds"] = [
        {"size": 3, "tile": 16, "from": 1},
        {"size": 4, "concealed": True},  # hidden: not counted
    ]
    # Seat 3 won on seat 1's 五条. That tile is in the river, not a fifth copy.
    game["players"][3]["win"] = {
        "event": "discard",
        "tile": 13,
        "hand": READY + [13],
        "eventId": 7,
    }
    state = state_for(game)

    # 五条: one in my hand, one in the river, one in the winner's own hand.
    assert state.seen[13] == 3
    assert state.unseen[13] == 1
    assert state.seen[16] == 3
    assert state.seen[20] == 1
    assert all(0 <= n <= 4 for n in state.seen)


def test_seen_counts_when_a_winner_keeps_the_hand_face_down():
    """Rules version 3: only the winning tile of another winner is shown."""
    game = make_game(version="sichuan-blood-battle-3")
    game["players"][1]["river"] = [13]
    # Seat 2 drew its winning 五条 itself: that one tile is face up.
    game["players"][2]["win"] = {"event": "self", "tile": 13, "eventId": 5}
    # Seat 3 won on seat 1's 五条, which is already counted in the river.
    game["players"][3]["win"] = {"event": "discard", "tile": 13, "eventId": 7}
    state = state_for(game)

    # 五条: one in my hand, one in the river, one self-drawn by seat 2.
    assert state.seen[13] == 3
    assert all(0 <= n <= 4 for n in state.seen)


# --- Legal actions ----------------------------------------------------------


def test_discard_turn_lists_each_tile_once_and_expands_kongs():
    hand = [0, 0, 0, 0, 3, 4, 5, 9, 9, 9, 15, 20]
    game = my_turn(hand, ["discard", "kong"], drawn=9)
    game["players"][0]["melds"] = [{"size": 3, "tile": 15, "from": 2}]
    state = state_for(game)

    legal = legal_actions(state)

    assert legal.situation == "discard"
    assert [a.tile for a in legal.actions if a.kind == "discard"] == sorted(set(hand))
    kongs = [(a.kind, a.label) for a in legal.actions if a.kind.startswith("kong")]
    assert kongs == [("kong.concealed", "暗杠 一万"), ("kong.added", "补杠 七条")]
    # Rules version 2: any held tile may be discarded, even with 筒 in hand.
    assert 3 in [a.tile for a in legal.actions]
    assert [a.id for a in legal.actions] == [f"a{i}" for i in range(len(legal.actions))]


def test_act_builds_the_message_and_refuses_unknown_ids():
    state = state_for(my_turn(READY + [13], ["discard", "win"], drawn=13))
    legal = legal_actions(state)
    discard = next(a for a in legal.actions if a.tile == 8)

    assert act(legal, discard.id) == {
        "action": "discard",
        "tile": 8,
        "key": "hand-1/10",
    }
    win = next(a for a in legal.actions if a.kind == "win")
    assert act(legal, win.id) == {"action": "win", "key": "hand-1/10"}
    with pytest.raises(ValueError):
        act(legal, "a99")


def test_t6_win_is_listed_only_when_the_server_offers_it():
    complete = READY + [13]
    # The hand is a real win, but the server did not offer it.
    state = state_for(my_turn(complete, ["discard"], drawn=13))

    assert all(a.kind != "win" for a in legal_actions(state).actions)
    assert current_win(state) is None


def test_claim_actions_and_situations():
    game = make_game(phase="claim", claim=13, claimKind="discard")
    game["options"] = ["win", "pung", "pass"]
    game["players"][0]["hand"] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 13, 13]
    legal = legal_actions(state_for(game))

    assert legal.situation == "claim.discard"
    assert [(a.kind, a.label) for a in legal.actions] == [
        ("pass", "过"),
        ("pung", "碰 五条"),
        ("win", "胡 五条"),
    ]

    rob = make_game(phase="claim", claim=13, claimKind="addedKong")
    rob["options"] = ["win", "pass"]
    assert legal_actions(state_for(rob)).situation == "claim.addedKong"


def test_after_a_pung_the_situation_says_so():
    hand = [0, 1, 2, 3, 4, 5, 6, 7, 10, 11, 12]
    game = my_turn(hand, ["discard"])
    game["players"][0]["melds"] = [{"size": 3, "tile": 16, "from": 1}]

    assert legal_actions(state_for(game)).situation == "discard.afterPung"


def test_nothing_to_do_gives_an_empty_list():
    legal = legal_actions(state_for(make_game()))

    assert legal.situation == "none" and legal.actions == []
    assert legal_actions(SeatState()).actions == []


def test_a_disagreement_with_the_servers_options_is_an_error():
    # The server says a kong is possible, but no tile in this hand allows one.
    state = state_for(my_turn(READY + [13], ["discard", "kong"], drawn=13))

    with pytest.raises(SnapshotError, match="do not match"):
        legal_actions(state)


def test_exchange_and_missing_choices():
    hand = [0, 1, 2, 6, 8, 10, 10, 13, 14, 16, 20, 21, 26]
    game = make_game(phase="exchange", key="hand-1/0", options=["exchange"])
    game["players"][0]["hand"] = hand
    game["players"][0]["missing"] = None
    state = state_for(game)

    options = exchange_options(state)
    assert {o["suit"] for o in options} == {0, 1, 2}
    for one in range(3):
        assert 1 <= sum(o["suit"] == one for o in options) <= 3
    for option in options:
        assert len(option["tiles"]) == 3
        assert all(tile // 9 == option["suit"] for tile in option["tiles"])
        assert all(option["tiles"].count(t) <= hand.count(t) for t in option["tiles"])
    legal = legal_actions(state)
    assert legal.situation == "exchange"
    assert legal.actions[0].message["tiles"] == options[0]["tiles"]

    # The numbers for the tiles that remain (decision D-34). Giving away the
    # three 筒 leaves 一二三万 七万 九万 二条 二条 五条 六条 八条: one set, one
    # pair, two partial sets and a loose tile, so four more tiles are needed.
    gone = next(o for o in options if o["suit"] == 2)
    assert gone["tiles"] == [20, 21, 26]
    assert gone["then_missing"] == 2 and gone["then_clear"] == 0
    assert gone["distance_left"] == 4
    assert gone["distance_left"] == gone["shanten_left"] + 1
    # 八万 fills 七万 九万, 四条 and 七条 fill 五条 六条: they must be listed.
    useful = {n["tile"] for n in gone["useful"]}
    assert {7, 12, 15} <= useful
    assert not any(tile // 9 == 2 for tile in useful)
    assert all(0 <= n["unseen"] <= 4 for n in gone["useful"])

    game = make_game(phase="missing", key="hand-1/4", options=["missing"])
    game["players"][0]["hand"] = hand
    state = state_for(game)
    assert [a.label for a in legal_actions(state).actions] == ["缺万", "缺条", "缺筒"]
    choices = missing_options(state)
    assert [c["to_clear"] for c in choices] == [5, 5, 3]
    assert [c["left"] for c in choices] == [8, 8, 10]


# --- Win events and scores --------------------------------------------------


def test_win_event_on_my_own_turn():
    complete = READY + [13]
    # Dealer's first turn, nothing drawn: 天胡.
    state = state_for(my_turn(complete, ["discard", "win"], dealer=0))
    assert win_event(state) == ("heaven", True)

    # Not the dealer, first draw, nobody has melded or won: 地胡.
    state = state_for(my_turn(complete, ["discard", "win"], dealer=1, drawn=13))
    assert win_event(state)[0] == "earth"

    # The same, but someone has melded already: an ordinary self-drawn win.
    game = my_turn(complete, ["discard", "win"], dealer=1, drawn=13)
    game["players"][2]["melds"] = [{"size": 3, "tile": 16, "from": 1}]
    assert win_event(state_for(game))[0] == "self"

    # After my own kong and the replacement draw: 杠上花.
    state = state_for(game)
    state.replacement_seat = 0
    assert win_event(state)[0] == "replacement"


def test_win_event_on_a_claim():
    game = make_game(phase="claim", claim=13, claimKind="addedKong", options=["win"])
    assert win_event(state_for(game)) == ("rob", True)

    game = make_game(phase="claim", claim=13, claimKind="discard", options=["win"])
    state = state_for(game)
    state.gap = False
    state.events = [
        {"n": 1, "type": "discard", "seat": 1, "tile": 13, "afterKong": True}
    ]
    assert win_event(state) == ("afterKong", True)
    state.events[0]["afterKong"] = False
    assert win_event(state) == ("discard", True)
    # After a missed snapshot the answer is a guess.
    state.gap = True
    assert win_event(state) == ("discard", False)


def test_score_win_names_the_payers_and_caps_what_they_lose():
    game = make_game(phase="claim", claim=13, claimKind="discard", options=["win"])
    game["players"][1]["score"] = 0
    game["players"][3]["win"] = {"event": "self", "tile": 1, "hand": [1] * 2}
    state = state_for(game)

    claimed = score_win(state, 13, "discard")
    assert claimed["pattern"] == "ordinary" and claimed["amount"] == 1
    assert claimed["payers"] == [1]
    assert claimed["income"] == 1
    # Rules version 2: the payer has no points, so loses nothing.
    assert claimed["debits"] == {1: 0}

    # A self-drawn win is paid by every other player who has not won.
    self_drawn = score_win(state, 13, "self")
    assert self_drawn["payers"] == [1, 2]
    assert self_drawn["income"] == 2

    assert score_win(state, 14, "discard") is None
    assert [w["tile"] for w in waits(state)] == [10, 13]


def test_flow_facts_and_claim_report():
    ledger = [
        {"id": 1, "type": "kong", "from": "Bob", "to": "Ann", "amount": 2},
        {"id": 2, "type": "kong", "from": "Cat", "to": "Ann", "amount": 2},
        {"id": 3, "type": "win", "from": "Ann", "to": "Dan", "amount": 4},
    ]
    game = make_game(phase="claim", claim=13, claimKind="discard", ledger=ledger)
    state = state_for(game)
    facts = flow_facts(state)
    # Nominal points: full amounts, negative allowed, zero in total.
    assert nominal_scores(state) == [0, -2, -2, 4]
    assert facts == {
        "is_pig": False,
        "is_ready": True,
        "best_wait": 1,
        "kong_income": 4,
    }

    game["players"][0]["hand"] = [0, 1, 2, 3, 4, 5, 6, 7, 10, 13, 13, 13, 20]
    state = state_for(game)
    assert flow_facts(state)["is_pig"] is True
    assert flow_facts(state)["is_ready"] is False
    report = claim_report(state)
    assert report["tile"] == 13
    assert report["pung"] is not None and report["kong"] is not None


# --- T1: the scoring cases of RULES section 11 ------------------------------


def test_t1_rule_cases_for_scores():
    player = {"melds": [], "missing": 2}
    # 平胡, no roots, no extra: 1 point.
    assert evaluate(player, READY + [13], "discard")["amount"] == 1
    # 龙七对 with two roots: one root is used up by the pattern, so 16 × 2 = 32.
    dragon = [0, 0, 0, 0, 1, 1, 1, 1, 9, 9, 10, 10, 11, 11]
    result = evaluate(player, dragon)
    assert (result["pattern"], result["roots"], result["amount"]) == ("dragon", 1, 32)
    # 天胡 has base 32 and still counts the root: 64.
    pure = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5]
    heaven = evaluate(player, pure, "heaven")
    assert (heaven["pattern"], heaven["amount"]) == ("heaven", 64)
    # A meld in the missing suit can never win.
    melded = {"melds": [{"tile": 18, "size": 3}], "missing": 2}
    assert evaluate(melded, READY[:11]) is None
    # A hand that still holds a missing-suit tile can never win.
    assert evaluate(player, READY[:12] + [20, 20]) is None
