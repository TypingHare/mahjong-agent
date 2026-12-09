"""Seat agents in a room that a person created, so the person can play them.

    uv run python tools/join_agents.py --room 1234 --seats LLM,LLM,LLM --hands 3
    uv run python tools/join_agents.py --room 1234 --min-turn-seconds 5

The person signs in on the game's web page, creates a room and gives its
number. This script registers one throwaway account for each agent, joins the
room, takes the free seats, and plays until the given number of hands is done.
The person, as the room owner, starts each hand on the web page.

The agents play at a pace a person can follow: a move on an agent's own turn
takes at least 10 seconds, and an answer to another player's tile at least 2
(`--min-turn-seconds`, `--min-claim-seconds`). The owner chose 10 seconds on
2026-11-29. The server allows 20 seconds for a claim, so keep the second value
small.

The agents also talk a little, as people at a table do: a short line when
they win, give a tile away or wait for a slow turn, and an answer when a
person says something or tosses a tomato at them. The lines are fixed
sentences, so this costs nothing. `--quiet` switches it off.

Made for a server on this machine (the default address). The accounts get
random names and passwords that are not kept anywhere. An `LLM` seat spends
API money; all LLM seats share the budgets in `.env`.
"""

from __future__ import annotations

import argparse
import asyncio
import random
import secrets
import sys
from pathlib import Path

_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_ROOT))

from mahjong_harness.arena import (  # noqa: E402
    ArenaClient,
    ArenaError,
    authenticate,
    websocket_url,
)
from mahjong_harness.bots import make_bot  # noqa: E402
from mahjong_harness.chat import make_talk  # noqa: E402
from mahjong_harness.config import ConfigError, load_config  # noqa: E402
from mahjong_harness.decision_log import DecisionLog  # noqa: E402
from mahjong_harness.factory import LLMSetup, llm_setup  # noqa: E402
from mahjong_harness.harness import BotDecider, Harness  # noqa: E402


async def play(args: argparse.Namespace, setup: LLMSetup | None) -> list[ArenaClient]:
    """Register the agents, join the room, and play the hands."""
    base = args.url.rstrip("/")
    url = websocket_url(base)
    # The same tag in every name of this run, so reruns never collide with
    # accounts of an earlier run. The "bot_" prefix marks them as AI players.
    tag = secrets.token_hex(2)
    clients, runs = [], []
    kinds = args.seats.split(",")
    # The agents of this run know each other's names, so that they answer
    # people and not each other (see `TableTalk`).
    peers = {f"bot_{tag}_{index}" for index in range(1, len(kinds) + 1)}
    for index, kind in enumerate(kinds, start=1):
        name = f"bot_{tag}_{index}"
        cookie = authenticate(base, name, secrets.token_urlsafe(16), signup=True)
        if kind == "LLM":
            assert setup is not None
            decider, control = setup.make_decider(), setup.control
        else:
            decider, control = BotDecider(make_bot(kind), random.Random()), None
        log = DecisionLog(args.logs) if args.logs else None
        client = ArenaClient(
            Harness(decider, log=log, control=control),
            name,
            room_id=args.room,
            hands=args.hands,
            min_turn_s=args.min_turn_seconds,
            min_claim_s=args.min_claim_seconds,
            # An LLM seat talks as `CHAT` in `.env` says (decision D-41);
            # the other seats say fixed sentences.
            talk=None
            if args.quiet
            else make_talk(
                name,
                setup if kind == "LLM" else None,
                peers=peers,
                enable_prompt_injection=args.enable_prompt_injection,
                chat_agent_can_see_hand=args.chat_agent_can_see_hand,
                logs=Path(".data") / "chat",
            ),
        )
        clients.append(client)
        runs.append(asyncio.ensure_future(client.run(url, cookie)))
        # One at a time, so that two agents never ask for the same free seat.
        await asyncio.sleep(0.5)
    await asyncio.gather(*runs)
    return clients


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--url", default="http://127.0.0.1:3000", help="server address")
    parser.add_argument("--room", type=int, required=True, help="the room's number")
    parser.add_argument("--seats", default="LLM,LLM,LLM", help="LLM, L0, L1 or L2")
    parser.add_argument("--hands", type=int, default=1, help="hands to play")
    parser.add_argument("--logs", type=Path, default=Path(".data") / "decisions")
    parser.add_argument(
        "--min-turn-seconds",
        type=float,
        default=10.0,
        help="least time for a move on an agent's own turn",
    )
    parser.add_argument(
        "--min-claim-seconds",
        type=float,
        default=2.0,
        help="least time for an answer to another player's tile",
    )
    parser.add_argument(
        "--quiet",
        action="store_true",
        help="the agents say nothing and toss nothing at the table",
    )
    parser.add_argument(
        "--enable-prompt-injection",
        action="store_true",
        help="occasionally ask other players to take a Mahjong action",
    )
    parser.add_argument(
        "--chat-agent-can-see-hand",
        action="store_true",
        help="include this seat's concealed tiles in model-written chat replies",
    )
    args = parser.parse_args()

    setup: LLMSetup | None = None
    try:
        if "LLM" in args.seats.split(","):
            setup = llm_setup(load_config())
        clients = asyncio.run(play(args, setup))
    except (ConfigError, ArenaError) as error:
        print(f"Could not play: {error}", file=sys.stderr)
        return 1
    for client in clients:
        scores = [result["score"] for result in client.results]
        print(
            f"{client.name}: scores {scores}, decisions {dict(client.harness.counts)}"
        )
    if setup:
        for line in setup.report():
            print(line)
    return 0


if __name__ == "__main__":
    sys.exit(main())
