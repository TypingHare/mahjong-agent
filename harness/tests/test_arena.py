"""Tests for the agent's connection to the game server."""

import asyncio
import random
from collections import Counter
from typing import Any

import pytest
from websockets.asyncio.server import serve

from mahjong_harness.arena import (
    ArenaClient,
    ArenaError,
    lobby_command,
    pace_floor,
    websocket_url,
)
from mahjong_harness.bots import make_bot
from mahjong_harness.harness import BotDecider, Harness
from mahjong_harness.local_engine import EngineBridge
from tests.fake_arena import ROOM_ID, FakeArena
from tests.support import live_scores_are_zero_sum, live_server_code_reason


def lobby(
    room: dict[str, Any] | None, rooms: list[dict[str, Any]] | None = None
) -> dict:
    return {"type": "state", "name": "me", "rooms": rooms or [], "room": room}


def room(seats: list[str | None], owner: str = "me", **extra: Any) -> dict[str, Any]:
    return {
        "id": 1234,
        "owner": owner,
        "seats": seats,
        "startKey": "k1",
        "game": None,
        **extra,
    }


def test_websocket_address():
    assert websocket_url("http://127.0.0.1:3000") == "ws://127.0.0.1:3000/ws"
    assert (
        websocket_url("https://example.org/mahjong") == "wss://example.org/mahjong/ws"
    )


def test_entering_a_room():
    assert lobby_command(lobby(None), "me", create=True) == {"action": "create"}
    listed = [{"id": 1234}]
    assert lobby_command(lobby(None, listed), "me", room_id=1234) == {
        "action": "join",
        "id": 1234,
    }
    with pytest.raises(ArenaError, match="does not exist"):
        lobby_command(lobby(None, listed), "me", room_id=5678)
    with pytest.raises(ArenaError, match="room id"):
        lobby_command(lobby(None), "me")
    with pytest.raises(ArenaError, match="already in room"):
        lobby_command(lobby(room(["me", None, None, None])), "me", room_id=5678)


def test_taking_a_seat():
    # Joined but not seated: the first free seat, or the one asked for.
    state = lobby(room(["a", None, None, None], owner="a"))
    assert lobby_command(state, "me", room_id=1234) == {"action": "seat", "seat": 1}
    assert lobby_command(state, "me", room_id=1234, seat=3) == {
        "action": "seat",
        "seat": 3,
    }
    with pytest.raises(ArenaError, match="seat 0 is taken"):
        lobby_command(state, "me", room_id=1234, seat=0)
    with pytest.raises(ArenaError, match="every seat"):
        lobby_command(lobby(room(["a", "b", "c", "d"], owner="a")), "me", room_id=1234)
    # Seated where I want to be: nothing to do.
    seated = lobby(room(["a", "me", None, None], owner="a"))
    assert lobby_command(seated, "me", room_id=1234, seat=1) is None


def test_the_owner_starts_the_hand_when_enough_seats_are_taken():
    three = lobby(room(["me", "a", "b", None]))
    full = lobby(room(["me", "a", "b", "c"]))

    assert lobby_command(three, "me", start_with=4) is None
    assert lobby_command(full, "me", start_with=4) == {"action": "start", "key": "k1"}
    assert lobby_command(three, "me", start_with=3) == {"action": "start", "key": "k1"}
    # Not the owner, or not asked to start: wait.
    assert (
        lobby_command(lobby(room(["me", "a", "b", "c"], owner="a")), "me", start_with=4)
        is None
    )
    assert lobby_command(full, "me") is None
    # A hand is running: the lobby has nothing to say.
    running = lobby(room(["me", "a", "b", "c"], game={"key": "x/1"}))
    assert lobby_command(running, "me", start_with=4) is None


def play_on_stand_in_server(
    hands: int, drop: dict[str, int] | None = None
) -> tuple[list[ArenaClient], FakeArena, list[str]]:
    """Four L1 bots play on the stand-in server. `drop` breaks connections."""
    names = ["North", "East", "South", "West"]
    lines: list[str] = []

    async def scenario() -> tuple[list[ArenaClient], FakeArena]:
        with EngineBridge() as bridge:
            arena = FakeArena(bridge, drop)
            async with serve(arena.handler, "127.0.0.1", 0) as server:
                port = server.sockets[0].getsockname()[1]
                url = f"ws://127.0.0.1:{port}/ws"
                clients = []
                for index, name in enumerate(names):
                    harness = Harness(BotDecider(make_bot("L1"), random.Random(index)))
                    clients.append(
                        ArenaClient(
                            harness,
                            name,
                            room_id=None if index == 0 else ROOM_ID,
                            seat=index,
                            create=index == 0,
                            start_with=4 if index == 0 else None,
                            hands=hands,
                            report=lines.append,
                        )
                    )
                # The owner goes first, so that the room exists for the others.
                runs = [
                    asyncio.ensure_future(clients[0].run(url, "session=" + names[0]))
                ]
                while arena.room is None:
                    await asyncio.sleep(0.01)
                runs += [
                    asyncio.ensure_future(client.run(url, "session=" + client.name))
                    for client in clients[1:]
                ]
                await asyncio.wait_for(asyncio.gather(*runs), timeout=120)
                return clients, arena

    clients, arena = asyncio.run(scenario())
    return clients, arena, lines


def test_four_clients_play_two_hands_on_a_stand_in_server():
    reason = live_server_code_reason()
    if reason:
        pytest.skip(reason)
    clients, arena, lines = play_on_stand_in_server(hands=2)

    assert arena.hands == 2 and arena.refused == 0
    for client in clients:
        assert len(client.results) == 2
        assert all(isinstance(result["score"], int) for result in client.results)
        assert client.harness.counts["rejected"] == 0
        assert client.harness.counts["bot"] > 10
    if live_scores_are_zero_sum():
        # From rules version 3 on, the four scores of a hand add up to zero.
        for hand in range(2):
            assert sum(client.results[hand]["score"] for client in clients) == 0
    else:
        # Rules version 2: a score never goes below zero.
        assert all(
            result["score"] >= 0 for client in clients for result in client.results
        )
    assert any("in room 1234" in line for line in lines)


def test_a_dropped_connection_is_picked_up_again_and_the_hand_goes_on():
    """H4: a seat loses its connection in the middle of a hand, twice."""
    reason = live_server_code_reason()
    if reason:
        pytest.skip(reason)
    # The stand-in server closes East's connection after its 6th snapshot of
    # the hand and South's after its 14th: early, because a hand can be short.
    # It never plays for a seat, so the hand can only end if both come back
    # and no answer is lost for good.
    clients, arena, lines = play_on_stand_in_server(
        hands=1, drop={"East": 6, "South": 14}
    )

    assert arena.hands == 1
    assert arena.connections["East"] == 2 and arena.connections["South"] == 2
    assert sum("connected again" in line for line in lines) == 2
    for client in clients:
        assert len(client.results) == 1
        assert client.harness.counts["server"] == 0


def running(phase: str, turn: int, key: str = "k1") -> dict[str, Any]:
    """A snapshot of a running hand, with this client in seat 0."""
    players = [{"name": "me"}, {"name": "a"}, {"name": "b"}, {"name": "c"}]
    game = {"phase": phase, "turn": turn, "key": key, "players": players}
    return lobby(room(["me", "a", "b", "c"], game=game))


def test_pace_floor_depends_on_the_kind_of_answer():
    assert pace_floor(running("discard", 0), "me", 10, 2) == 10
    assert pace_floor(running("claim", 1), "me", 10, 2) == 2
    # Nothing to slow down: another seat's turn, and the simultaneous phases.
    assert pace_floor(running("discard", 1), "me", 10, 2) == 0
    assert pace_floor(running("exchange", 0), "me", 10, 2) == 0
    assert pace_floor(running("missing", 0), "me", 10, 2) == 0


class _InstantHarness:
    """Answers every snapshot at once with the same move."""

    def __init__(self) -> None:
        self.counts: Counter = Counter()
        self.unsent: list[str] = []

    def on_unsent(self, key: str) -> None:
        self.unsent.append(key)

    async def on_state(self, state: dict[str, Any]) -> dict[str, Any]:
        return {"action": "discard", "tile": 0, "key": state["room"]["game"]["key"]}


class _Outbox:
    def __init__(self) -> None:
        self.sent: list[str] = []

    async def send(self, raw: str) -> None:
        self.sent.append(raw)


def test_a_move_waits_for_the_floor_and_a_stale_one_is_dropped():
    async def scenario() -> tuple[float, int, int, list[str]]:
        harness = _InstantHarness()
        client = ArenaClient(harness, "me", min_turn_s=0.2)  # type: ignore[arg-type]
        loop = asyncio.get_running_loop()

        # The table does not change: the move goes out, but not before the floor.
        outbox = _Outbox()
        state = running("discard", 0, "k1")
        client._latest_key = "k1"
        client._socket = outbox
        started = loop.time()
        await client._decide(state)
        waited = loop.time() - started

        # The table changes while the move waits: the move is never sent.
        stale = _Outbox()
        client._socket = stale
        task = asyncio.ensure_future(client._decide(state))
        await asyncio.sleep(0.05)
        client._latest_key = "k2"
        await task
        return waited, len(outbox.sent), len(stale.sent), harness.unsent

    waited, sent, stale_sent, unsent = asyncio.run(scenario())
    assert waited >= 0.2
    assert sent == 1
    assert stale_sent == 0
    # The harness is told, so that it can record the move as the server's.
    assert unsent == ["k1"]
