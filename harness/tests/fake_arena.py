"""A small stand-in for the team's game server, for testing the arena client.

It speaks the same WebSocket protocol as `game/server.js` for one room: create,
join, seat, start and the moves of a hand. The hand itself is played by the
server's real engine through `EngineBridge`. Accounts and passwords are left
out: the session cookie is simply the player's name.

This is test code. It follows `command()` in `game/server.js` (team repository,
commit f901fb4), and it must be updated when that changes.
"""

from __future__ import annotations

import json
from collections import Counter
from typing import Any

from mahjong_harness.local_engine import EngineBridge

ROOM_ID = 1234


class FakeArena:
    def __init__(
        self, bridge: EngineBridge, drop: dict[str, int] | None = None
    ) -> None:
        self.bridge = bridge
        # For reconnect tests: close a player's connection once, right after
        # the given number of snapshots of a running hand were sent to them.
        self.drop = dict(drop or {})
        self.snapshots: Counter = Counter()
        self.connections: Counter = Counter()
        self.sockets: dict[str, Any] = {}
        self.room: dict[str, Any] | None = None
        self.players: list[str] = []
        self.reply: dict[str, Any] | None = None
        self.refused = 0
        self.hands = 0

    def snapshot(self, name: str) -> dict[str, Any]:
        """Return the `state` frame for one player."""
        room = self.room
        summary = None
        if room:
            summary = {key: room[key] for key in ("id", "owner", "seats", "startKey")}
            summary["playing"] = room["playing"]
        view = None
        if room and name in room["members"]:
            game = None
            if room["playing"] and name in self.players and self.reply:
                index = self.players.index(name)
                game = self.reply["messages"][index]["room"]["game"]
            view = {**summary, "members": room["members"], "last": room["last"]}
            view["game"] = game
        return {
            "type": "state",
            "name": name,
            "rooms": [summary] if summary else [],
            "room": view,
        }

    def command(self, name: str, message: dict[str, Any]) -> None:
        """Apply one command, or raise ValueError as the server refuses it."""

        def check(ok: Any) -> None:
            if not ok:
                raise ValueError("invalidMove")

        room = self.room
        inside = bool(room and name in room["members"])
        action = message.get("action")
        if action == "create":
            check(room is None)
            self.room = {
                "id": ROOM_ID,
                "owner": name,
                "members": [name],
                "seats": [name, None, None, None],
                "playing": False,
                "startKey": "start-0",
                "last": None,
            }
        elif action == "join":
            check(room and not inside and message.get("id") == room["id"])
            check(not room["playing"])
            room["members"].append(name)
        elif action == "seat":
            seat = message.get("seat")
            check(inside and not room["playing"] and room["seats"][seat] is None)
            room["seats"] = [None if who == name else who for who in room["seats"]]
            room["seats"][seat] = name
        elif action == "start":
            occupied = [who for who in (room or {}).get("seats", []) if who]
            check(inside and not room["playing"] and room["owner"] == name)
            check(len(occupied) >= 2 and message.get("key") == room["startKey"])
            self.players = occupied
            self.reply = self.bridge.send(
                {"cmd": "deal", "names": occupied, "dealer": self.hands % len(occupied)}
            )
            room.update(playing=True, last=None, startKey=f"start-{self.hands + 1}")
        else:
            check(inside and room["playing"] and name in self.players)
            reply = self.bridge.send(
                {"cmd": "act", "seat": self.players.index(name), "message": message}
            )
            check(reply["ok"])
            self.reply = reply
            if reply["finished"]:
                self.hands += 1
                room.update(playing=False, last=reply["messages"][0]["room"]["last"])

    async def handler(self, socket: Any) -> None:
        """Serve one connection. The cookie `session=<name>` names the player."""
        name = socket.request.headers.get("Cookie", "").removeprefix("session=")
        self.sockets[name] = socket
        self.connections[name] += 1
        await socket.send(json.dumps(self.snapshot(name)))
        try:
            async for raw in socket:
                try:
                    self.command(name, json.loads(raw))
                except ValueError:
                    self.refused += 1
                    await socket.send(
                        json.dumps({"type": "error", "error": "invalidMove"})
                    )
                    continue
                for other, target in list(self.sockets.items()):
                    try:
                        await target.send(json.dumps(self.snapshot(other)))
                    except Exception:  # noqa: BLE001 - a closed socket of another player
                        self.sockets.pop(other, None)
                        continue
                    if self.room and self.room["playing"]:
                        self.snapshots[other] += 1
                        if self.snapshots[other] == self.drop.get(other):
                            self.sockets.pop(other, None)
                            await target.close()
        finally:
            if self.sockets.get(name) is socket:
                del self.sockets[name]
