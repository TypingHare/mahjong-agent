"""Play one Ebony seat that the game server added to a room.

The server starts this program when the owner of a room adds an Ebony player
on the web page (see `lib/ai-seats.js`). It is not meant to be started by
hand. The server passes what the seat needs in the environment:

    MAHJONG_AI_URL     the server's address, with its prefix
    MAHJONG_AI_COOKIE  the session cookie of this seat
    MAHJONG_AI_ROOM    the room's number
    MAHJONG_AI_NAME    the seat's name in the room

The play itself is the Ebony policy of the `bot` workspace, unchanged. This
file only adds a pace a person can follow: the bot answers at once, and a
table where three players move in the same instant is hard to read.

    --min-turn-seconds   least time for a move on the bot's own turn (10)
    --min-claim-seconds  least time for an answer to another player's tile (2)

The server allows 20 seconds for such an answer, so keep the second value
small.
"""

import argparse
import os
import sys
import time
from pathlib import Path

# The Ebony client lives in the `bot` workspace, next to this one.
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "bot"))

from play import RoomClient

# No seat is kept free for somebody else: the server has seated this bot.
NO_RESERVED_SEAT = -1


def pace_floor(state, name, turn_s, claim_s):
    """Return the least time, in seconds, the next answer should take.

    Only a move in a running round is slowed down: the bot's own turn, and an
    answer to another player's tile. Exchange and missing-suit choices are
    made by everyone at once, so waiting there helps nobody.
    """
    game = (state.get("room") or {}).get("game")
    if not game:
        return 0.0
    if game.get("phase") == "claim":
        return claim_s
    players = game.get("players", [])
    turn = game.get("turn")
    own_turn = (
        game.get("phase") == "discard"
        and isinstance(turn, int)
        and 0 <= turn < len(players)
        and players[turn].get("name") == name
    )
    return turn_s if own_turn else 0.0


class PacedRoomClient(RoomClient):
    """The Ebony client, with a floor for the time a move takes."""

    def __init__(self, *args, turn_s=0.0, claim_s=0.0, sleep=time.sleep):
        super().__init__(*args)
        self.turn_s, self.claim_s, self.sleep = turn_s, claim_s, sleep

    def command(self, state):
        command = super().command(state)
        # A move for the running round carries the round's key. The table
        # does not change while it waits for this seat, so sleeping is safe.
        if command is not None and "key" in command and command != self.last:
            self.sleep(pace_floor(state, self.name, self.turn_s, self.claim_s))
        return command


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--min-turn-seconds", type=float, default=10.0)
    parser.add_argument("--min-claim-seconds", type=float, default=2.0)
    args = parser.parse_args()
    try:
        base = os.environ["MAHJONG_AI_URL"].rstrip("/")
        cookie = os.environ["MAHJONG_AI_COOKIE"]
        room = int(os.environ["MAHJONG_AI_ROOM"])
        name = os.environ["MAHJONG_AI_NAME"]
    except (KeyError, ValueError):
        sys.exit(
            "Not started by the game server: the MAHJONG_AI_ variables are not set."
        )
    url = (
        ("wss" if base.startswith("https:") else "ws") + base[base.index(":") :] + "/ws"
    )
    client = PacedRoomClient(
        name,
        room,
        [name],
        NO_RESERVED_SEAT,
        turn_s=args.min_turn_seconds,
        claim_s=args.min_claim_seconds,
    )
    try:
        client.play(url, cookie)
    except KeyboardInterrupt:
        pass
    except (OSError, RuntimeError) as error:
        sys.exit(f"{name}: {error}")


if __name__ == "__main__":
    main()
