"""Connect one harness to the game server: log in, sit down, play.

This is the agent's own connection to the team's game server (`game/` in the
team repository; protocol in `game/docs/websocket.md`). The agent connects like
any player: it logs in over HTTP, opens a WebSocket with the session cookie,
enters a room, and from then on receives a full snapshot after every change.

    uv run python -m mahjong_harness.arena --url http://127.0.0.1:3000 \\
        --name my_agent --create --start-with 4 --decider LLM

The division of work:

- This file does the lobby (create or join a room, take a seat, start the
  hand) and the transport (send, receive, reconnect).
- `Harness.on_state()` does everything about the game itself. Every snapshot
  of a running hand is handed to it unchanged, and whatever message it returns
  is sent.

The password is read from the environment variable `MAHJONG_AGENT_PASSWORD`
or typed at a hidden prompt. It is never written to a log or a file.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import random
import sys
from collections.abc import Callable
from getpass import getpass
from http.cookies import SimpleCookie
from pathlib import Path
from typing import Any
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from websockets.asyncio.client import connect
from websockets.exceptions import ConnectionClosed, InvalidHandshake

from mahjong_harness.bots import make_bot
from mahjong_harness.config import ConfigError, load_config
from mahjong_harness.decision_log import DecisionLog
from mahjong_harness.factory import LLMSetup, llm_setup
from mahjong_harness.harness import BotDecider, Harness
from mahjong_harness.table_talk import TableTalk

# The server closes the socket with 4001 when the account already has a
# connection, and with 4002 when its password changed. 4002 is final. 4001 is
# final on the first connection (someone else uses the account), but after a
# lost connection it only means that the server has not yet noticed the loss.
DUPLICATE_CLOSE_CODE = 4001
REAUTHENTICATE_CLOSE_CODE = 4002
# With the waits between tries (1, 2, 4, then 8 seconds) this covers about a
# minute: the server needs up to that long to notice a dead connection.
RECONNECT_TRIES = 10
# How often a refused `start` is sent again (see `_retry_start`).
START_TRIES = 3


class ArenaError(RuntimeError):
    """The client cannot go on: a refused login, a missing room, a taken seat."""


def authenticate(base: str, name: str, password: str, signup: bool = False) -> str:
    """Log in (after signing up first, if asked) and return the session cookie.

    `base` is the server's HTTP address including any path prefix, for example
    `https://example.org/mahjong`.
    """
    for endpoint in ["signup", "login"] if signup else ["login"]:
        request = Request(
            f"{base}/auth/{endpoint}",
            data=json.dumps({"username": name, "password": password}).encode(),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urlopen(request, timeout=15) as response:  # noqa: S310 - http(s) only
                cookie = SimpleCookie(response.headers.get("Set-Cookie", ""))
                if "session" not in cookie:
                    raise ArenaError(f"{endpoint} gave no session cookie")
                return "session=" + cookie["session"].value
        except HTTPError as error:
            try:
                reason = json.load(error).get("error")
            except ValueError:
                reason = None
            # The name exists already: fall through to the login.
            if endpoint == "signup" and reason == "unavailable":
                continue
            detail = f"HTTP {error.code} {reason or ''}".strip()
            raise ArenaError(f"{endpoint} failed for {name}: {detail}") from None
    raise ArenaError(f"could not log in as {name}")


def websocket_url(base: str) -> str:
    """Return the WebSocket address for an HTTP base address."""
    scheme = "wss" if base.startswith("https:") else "ws"
    return scheme + base[base.index(":") :] + "/ws"


def lobby_command(
    state: dict[str, Any],
    name: str,
    room_id: int | None = None,
    seat: int | None = None,
    create: bool = False,
    start_with: int | None = None,
) -> dict[str, Any] | None:
    """Return the room command this snapshot calls for, or None.

    Outside a hand the client walks through these steps, one command for each
    snapshot: enter a room (create one, or join `room_id`), take a seat, and,
    as the owner, start the hand once `start_with` seats are taken.
    """
    room = state.get("room")
    if room is None:
        if create:
            return {"action": "create"}
        if room_id is None:
            raise ArenaError("give a room id, or ask to create a room")
        if not any(entry["id"] == room_id for entry in state.get("rooms", [])):
            raise ArenaError(f"room {room_id} does not exist")
        return {"action": "join", "id": room_id}
    if room_id is not None and room["id"] != room_id:
        raise ArenaError(f"this account is already in room {room['id']}")
    if room.get("game"):
        return None
    seats = room["seats"]
    wanted = seat
    if name not in seats and wanted is None:
        free = [index for index, who in enumerate(seats) if who is None]
        if not free:
            raise ArenaError("every seat in the room is taken")
        wanted = free[0]
    if wanted is not None and seats[wanted] != name:
        if seats[wanted] is not None:
            raise ArenaError(f"seat {wanted} is taken")
        return {"action": "seat", "seat": wanted}
    taken = sum(1 for who in seats if who)
    if start_with and room.get("owner") == name and taken >= start_with:
        return {"action": "start", "key": room["startKey"]}
    return None


def pace_floor(
    state: dict[str, Any], name: str, turn_s: float, claim_s: float
) -> float:
    """Return the least number of seconds this seat's answer should take.

    A person at the table cannot follow an agent that answers in one second.
    So an answer on the seat's own turn (a discard, a self-drawn win, a kong)
    waits until `turn_s` seconds have passed, and an answer to another
    player's tile (pung, kong, win or pass) waits `claim_s` seconds. The
    exchange and the missing suit have no floor: all seats choose at the same
    time there, and the person is the slowest one anyway.
    """
    game = (state.get("room") or {}).get("game") or {}
    if game.get("phase") == "claim":
        return claim_s
    if game.get("phase") == "discard":
        names = [player.get("name") for player in game.get("players", [])]
        if name in names and names.index(name) == game.get("turn"):
            return turn_s
    return 0.0


class ArenaClient:
    """Plays one account on the server until the wanted number of hands is done."""

    def __init__(
        self,
        harness: Harness,
        name: str,
        room_id: int | None = None,
        seat: int | None = None,
        create: bool = False,
        start_with: int | None = None,
        hands: int = 1,
        report: Callable[[str], None] = print,
        min_turn_s: float = 0.0,
        min_claim_s: float = 0.0,
        talk: TableTalk | None = None,
    ) -> None:
        self.harness = harness
        self.name = name
        self.room_id = room_id
        self.seat = seat
        self.create = create
        self.start_with = start_with
        self.hands = hands
        self.report = report
        # Floors for the time an answer takes (see `pace_floor`). Zero: answer
        # as soon as the decision is made.
        self.min_turn_s = min_turn_s
        self.min_claim_s = min_claim_s
        # The decision key of the newest snapshot of the running hand.
        self._latest_key: str | None = None
        # One entry for each finished hand: end reason and this player's score.
        self.results: list[dict[str, Any]] = []
        # How many game messages (answers to decisions) went out.
        self.sent = 0
        self._playing = False
        self._last_lobby: dict[str, Any] | None = None
        self._tasks: set[asyncio.Task] = set()
        self._failure: BaseException | None = None
        self._start_tries = 0
        # The connection in use. Answers always go out on the newest one.
        self._socket: Any = None
        # Failed connection attempts since the last message that arrived.
        self._failures = 0
        self._was_connected = False
        # How many moves the server made for this seat, as far as reported.
        self._served_reported = 0
        # Table talk (decision D-31): short lines and things tossed at other
        # seats. None: this agent stays silent. These messages are not game
        # messages: they are not counted in `sent` and never reach the harness.
        self.talk = talk
        self.talked = 0
        self.talk_refused = 0
        # True while the last message that went out was table talk. A refusal
        # that arrives then is about that message, not about a move.
        self._talk_pending = False

    @property
    def done(self) -> bool:
        return len(self.results) >= self.hands

    async def run(self, url: str, cookie: str) -> list[dict[str, Any]]:
        """Connect and play. Reconnects after a dropped connection."""
        while not self.done:
            try:
                async with connect(
                    url,
                    additional_headers={"Cookie": cookie},
                    proxy=None,
                    open_timeout=12,
                    max_size=16 * 1024 * 1024,
                ) as socket:
                    self._last_lobby = None
                    self._socket = socket
                    if self._was_connected:
                        self.harness.on_reconnect()
                        self.report(f"{self.name}: connected again")
                    try:
                        await self._play(socket)
                    finally:
                        if hasattr(self.harness, "prepare"):
                            tasks = list(self._tasks)
                            for task in tasks:
                                task.cancel()
                            await asyncio.gather(*tasks, return_exceptions=True)
            except (OSError, ConnectionClosed, InvalidHandshake) as error:
                code = getattr(getattr(error, "rcvd", None), "code", None)
                duplicate = code == DUPLICATE_CLOSE_CODE and not self._was_connected
                if code == REAUTHENTICATE_CLOSE_CODE or duplicate:
                    raise ArenaError(
                        f"the server refused the session ({code})"
                    ) from None
                self._failures += 1
                if self._failures > RECONNECT_TRIES:
                    raise ArenaError(f"could not reconnect to {url}") from error
                await asyncio.sleep(min(2 ** (self._failures - 1), 8))
        return self.results

    async def _play(self, socket: Any) -> None:
        """Handle messages until the wanted hands are done."""
        async for raw in socket:
            if self._failure:
                raise self._failure
            message = json.loads(raw)
            if message.get("type") == "receipt":
                if hasattr(self.harness, "receipt"):
                    self.harness.receipt(message)
                continue
            if message.get("type") == "error":
                if self._talk_pending:
                    # The server refused a line of table talk (the other
                    # player left the seat, say). That harms nothing.
                    self._talk_pending = False
                    self.talk_refused += 1
                    continue
                if not self._playing:
                    await self._retry_start(socket)
                    continue
                # A refused move: record it, wait for the next snapshot.
                self.harness.on_error(message)
                self.report(f"{self.name}: the server refused a move")
                continue
            if message.get("type") != "state":
                continue
            # A snapshot arrived: this connection works. It also means that
            # the server took the last line of table talk, if there was one.
            self._failures = 0
            self._was_connected = True
            self._talk_pending = False
            if hasattr(self.harness, "prepare"):
                await self.harness.prepare(message)
            await self._on_state(socket, message)
            if self.done:
                break
        for task in list(self._tasks):
            task.cancel()

    async def _retry_start(self, socket: Any) -> None:
        """Send a refused `start` again after a pause; any other refusal is fatal.

        The server names a hand's archive file by the second it started in, and
        refuses a start while a file with that name exists. Two hands started
        within one second (fast bots do that) collide. Waiting fixes it.
        """
        command = self._last_lobby
        if not command or command.get("action") != "start":
            raise ArenaError(f"the server refused {command}")
        self._start_tries += 1
        if self._start_tries > START_TRIES:
            raise ArenaError("the server keeps refusing to start the hand")
        await asyncio.sleep(1.1)
        await socket.send(json.dumps(command))

    def before_state(self, state: dict[str, Any]) -> None:
        """Called with every snapshot, before anything else. Does nothing here.

        A subclass may read the room from it (see `room_seat.py`).
        """

    def after_hand(self, room: dict[str, Any] | None) -> None:
        """Called once after each finished hand. Does nothing here.

        `room` is the room of the snapshot that ended the hand; its `last` is
        the record of that hand. A subclass may use it (see `room_seat.py`).
        """

    async def _on_state(self, socket: Any, state: dict[str, Any]) -> None:
        """Send a room command, or pass a running hand's snapshot to the harness."""
        self.before_state(state)
        room = state.get("room")
        game = room.get("game") if room else None
        if game is None:
            self._latest_key = None
            if self._playing:
                # The hand just ended: let the harness close its log.
                self._playing = False
                await self.harness.on_state(state)
                self._report_served()
                self._finish_hand(room)
                if self.done:
                    return
            command = lobby_command(
                state, self.name, self.room_id, self.seat, self.create, self.start_with
            )
            if room and self.room_id is None:
                self.room_id = room["id"]
                self.report(f"{self.name}: in room {room['id']}")
            if command is not None and command != self._last_lobby:
                self._last_lobby = command
                await socket.send(json.dumps(command))
            return

        self._playing = True
        self._latest_key = game.get("key")
        self._last_lobby = None
        self._start_tries = 0
        if self.talk:
            for delay, line in self.talk.on_state(state):
                task = asyncio.ensure_future(self._say(delay, line))
                self._tasks.add(task)
                task.add_done_callback(self._tasks.discard)
        # The harness may think for seconds. Newer snapshots must still reach
        # it meanwhile, so each one is handled in its own task. The harness
        # itself drops an answer whose decision key has passed.
        task = asyncio.ensure_future(self._decide(state))
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    async def _decide(self, state: dict[str, Any]) -> None:
        """Let the harness answer one snapshot and send what it returns."""
        key = state["room"]["game"].get("key")
        try:
            loop = asyncio.get_running_loop()
            started = loop.time()
            message = await self.harness.on_state(state)
            self._report_served()
            if message is None:
                return
            floor = pace_floor(state, self.name, self.min_turn_s, self.min_claim_s)
            wait = floor - (loop.time() - started)
            if wait > 0:
                await asyncio.sleep(wait)
                # The table moved on while this answer waited (another player
                # won the tile, say). The server would refuse it: drop it.
                if key != self._latest_key:
                    self.harness.on_unsent(key)
                    self._report_served()
                    return
            # The newest connection: the one this snapshot came on may be gone.
            await self._socket.send(json.dumps(message))
            self.sent += 1
            self._talk_pending = False
        except ConnectionClosed:
            # The run loop reconnects. The harness sends the answer again when
            # the next snapshot still asks for it.
            self.harness.on_unsent(key)
        except Exception as error:  # noqa: BLE001 - reported by the reading loop
            self._failure = error

    async def _say(self, delay: float, line: Any) -> None:
        """Send one line of table talk after a pause, if the hand still runs.

        A line that cannot be sent is dropped: table talk is never repeated,
        and a failure here must not disturb the game.
        """
        try:
            if callable(line):
                # A line of the chat agent that is still being written
                # (decision D-41). It returns None to say nothing after all.
                line = await line()
                if line is None:
                    return
            await asyncio.sleep(delay)
            if not self._playing:
                return
            await self._socket.send(json.dumps(line))
            self.talked += 1
            self._talk_pending = True
        except ConnectionClosed:
            pass

    def _report_served(self) -> None:
        """Tell the operator when the server played for this seat."""
        served = self.harness.counts["server"]
        if served > self._served_reported:
            self._served_reported = served
            self.report(
                f"{self.name}: ran out of time, the server played for this seat "
                f"({served} so far in this run)"
            )

    def _finish_hand(self, room: dict[str, Any] | None) -> None:
        """Record the result of the hand that just ended."""
        last = (room or {}).get("last") or {}
        players = last.get("players", [])
        score = None
        if self.name in players:
            score = last["scores"][players.index(self.name)]
        self.results.append({"end": last.get("endReason"), "score": score})
        self.report(
            f"{self.name}: hand {len(self.results)} ended "
            f"({last.get('endReason')}), score {score}"
        )
        self.after_hand(room)


def read_password(name: str) -> str:
    """Return the account's password from the environment or a hidden prompt."""
    supplied = os.environ.get("MAHJONG_AGENT_PASSWORD")
    if supplied:
        return supplied
    return getpass(f"Password for {name} (typing is hidden): ")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Play one account on the game server.")
    parser.add_argument("--url", required=True, help="server address, with any prefix")
    parser.add_argument("--name", required=True, help="account name")
    parser.add_argument("--room", type=int, help="room to join")
    parser.add_argument("--create", action="store_true", help="create a room instead")
    parser.add_argument("--seat", type=int, choices=range(4), help="seat to take")
    parser.add_argument(
        "--start-with",
        type=int,
        choices=range(2, 5),
        help="as the room owner, start a hand once this many seats are taken",
    )
    parser.add_argument("--hands", type=int, default=1, help="hands to play")
    parser.add_argument(
        "--decider",
        default="LLM",
        help="LLM, L0, L1, L2, team-one, team-two, claude, local-one or local-two",
    )
    parser.add_argument("--signup", action="store_true", help="register the account")
    parser.add_argument("--logs", type=Path, help="folder for the decision logs")
    parser.add_argument(
        "--min-turn-seconds",
        type=float,
        default=0.0,
        help="least time for a move on the agent's own turn (for play with people)",
    )
    parser.add_argument(
        "--min-claim-seconds",
        type=float,
        default=0.0,
        help="least time for an answer to another player's tile; "
        "keep it well under the server's claim limit",
    )
    args = parser.parse_args(argv)
    if not args.create and args.room is None:
        parser.error("give --room, or --create")

    base = args.url.rstrip("/")
    setup: LLMSetup | None = None
    fleet_mode = args.decider in {
        "team-one",
        "team-two",
        "claude",
        "local-one",
        "local-two",
    }
    if fleet_mode:
        from mahjong_harness.fleet_arena import LiveFleetSeat

        try:
            cookie = authenticate(
                base, args.name, read_password(args.name), args.signup
            )
        except ArenaError as error:
            print(f"{args.name}: {error}", file=sys.stderr)
            return 1
        harness = LiveFleetSeat.from_env(args.decider, base, args.name, cookie)
    elif args.decider == "LLM":
        try:
            setup = llm_setup(load_config())
        except ConfigError as error:
            print(error, file=sys.stderr)
            return 1
        decider: Any = setup.make_decider()
        control = setup.control
    else:
        decider = BotDecider(make_bot(args.decider), random.Random())
        control = None
    if not fleet_mode:
        log = DecisionLog(args.logs) if args.logs else None
        harness = Harness(decider, log=log, control=control)
    client = ArenaClient(
        harness,
        args.name,
        room_id=args.room,
        seat=args.seat,
        create=args.create,
        start_with=args.start_with,
        hands=args.hands,
        min_turn_s=args.min_turn_seconds,
        min_claim_s=args.min_claim_seconds,
    )

    async def play():
        try:
            return await client.run(websocket_url(base), cookie)
        finally:
            if fleet_mode:
                await harness.close()

    try:
        if not fleet_mode:
            cookie = authenticate(
                base, args.name, read_password(args.name), args.signup
            )
        asyncio.run(play())
    except ArenaError as error:
        print(f"{args.name}: {error}", file=sys.stderr)
        return 1
    print(f"decisions by source: {dict(harness.counts)}")
    if setup:
        for line in setup.report():
            print(line)
    return 0


if __name__ == "__main__":
    sys.exit(main())
