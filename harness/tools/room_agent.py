"""Play one AI seat that the game server added to a room.

The game server starts this program when the owner of a room adds our agent
on the web page (see `game/lib/ai-seats.js` in the team repository). It is not
meant to be started by hand. The server passes what the seat needs in the
environment, so that the session never shows up in a process list:

    MAHJONG_AI_URL     the server's address, with its prefix
    MAHJONG_AI_COOKIE  the session cookie of this seat
    MAHJONG_AI_ROOM    the room's number
    MAHJONG_AI_SEAT    the seat, 0 to 3
    MAHJONG_AI_NAME    the seat's name in the room

The seat plays until the server stops the process. Between hands it moves its
strength one tier at a time, so that the people at the table win some hands
and lose some (`--strength adaptive`, decision D-40).

An `LLM` seat spends API money. All room agents on this machine share one
limit for a day (`--daily-budget`, in US dollars). When it is used up, the
seats keep playing with the backup move, which costs nothing, until the next
day. `--decider L1` plays the free baseline bot instead; use it for trials.

`--chat llm` lets the model write what the seat says (decision D-41), also
for a seat that plays a free bot: then only the talk spends money.
"""

from __future__ import annotations

import argparse
import asyncio
import dataclasses
import os
import random
import sys
from pathlib import Path

_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_ROOT))

from mahjong_harness.arena import ArenaError, websocket_url  # noqa: E402
from mahjong_harness.bots import make_bot  # noqa: E402
from mahjong_harness.chat import make_talk  # noqa: E402
from mahjong_harness.config import ConfigError, load_config  # noqa: E402
from mahjong_harness.decision_log import DecisionLog  # noqa: E402
from mahjong_harness.factory import llm_setup  # noqa: E402
from mahjong_harness.harness import BotDecider, Harness  # noqa: E402
from mahjong_harness.room_seat import DailyBudget, RoomSeat  # noqa: E402
from mahjong_harness.strength import (  # noqa: E402
    ADAPTIVE_START,
    TIERS,
    AdaptiveStrength,
    StrengthDecider,
)

# The variables the game server sets for a seat.
VARIABLES = ("URL", "COOKIE", "ROOM", "SEAT", "NAME")


def read_seat(env: dict[str, str]) -> dict[str, str]:
    """Return the seat's values from the environment, or raise `ArenaError`."""
    values = {key: env.get("MAHJONG_AI_" + key, "") for key in VARIABLES}
    missing = [key for key, value in values.items() if not value]
    if missing:
        names = ", ".join("MAHJONG_AI_" + key for key in missing)
        raise ArenaError(f"not started by the game server: {names} not set")
    if not (values["ROOM"].isdigit() and values["SEAT"] in ("0", "1", "2", "3")):
        raise ArenaError("MAHJONG_AI_ROOM or MAHJONG_AI_SEAT is not valid")
    return values


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--decider", default="LLM", help="LLM, L0, L1 or L2")
    parser.add_argument(
        "--strength",
        default="adaptive",
        choices=["adaptive", *TIERS],
        help="adaptive, or a fixed tier",
    )
    parser.add_argument("--min-turn-seconds", type=float, default=10.0)
    parser.add_argument("--min-claim-seconds", type=float, default=2.0)
    parser.add_argument(
        "--daily-budget",
        type=float,
        default=2.0,
        help="US dollars all room agents on this machine may spend in a day",
    )
    parser.add_argument("--logs", type=Path, default=Path(".data") / "decisions")
    parser.add_argument("--quiet", action="store_true", help="no table talk")
    parser.add_argument(
        "--chat",
        choices=["env", "llm", "fixed", "off"],
        default="env",
        help="who writes the table talk: env (as CHAT in .env says for an LLM "
        "seat, fixed sentences for a bot), llm, fixed or off",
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

    # The server starts this program from its own folder. The settings, the
    # logs and the budget files belong to this workspace.
    os.chdir(_ROOT)
    try:
        seat = read_seat(dict(os.environ))
        name = seat["NAME"]
        setup = control = budget = None
        if args.decider == "LLM" or args.chat == "llm":
            config = load_config()
            if args.chat != "env":
                config = dataclasses.replace(config, chat=args.chat)
            setup, own_error = llm_setup(config), config.strength_own_error
            control = setup.control
            if args.decider == "LLM":
                inner = setup.make_decider(strength="top")
            else:
                inner, own_error = (
                    BotDecider(make_bot(args.decider), random.Random()),
                    0.0,
                )
            budget = DailyBudget(
                Path(".data") / "room_agents",
                args.daily_budget,
                key=f"{name}-{os.getpid()}",
            )
        else:
            inner, own_error = BotDecider(make_bot(args.decider), random.Random()), 0.0
            if args.chat == "off":
                args.quiet = True
        adaptive = AdaptiveStrength() if args.strength == "adaptive" else None
        tier = ADAPTIVE_START if adaptive else args.strength
        switch = StrengthDecider(inner, tier, random.Random(), own_error)
        client = RoomSeat(
            Harness(switch, log=DecisionLog(args.logs), control=control),
            name,
            room_id=int(seat["ROOM"]),
            seat=int(seat["SEAT"]),
            min_turn_s=args.min_turn_seconds,
            min_claim_s=args.min_claim_seconds,
            # Fixed sentences, or lines the model writes: `CHAT` in `.env`
            # (decision D-41). A seat that is not an LLM seat says fixed ones.
            talk=None
            if args.quiet
            else make_talk(
                name,
                setup,
                logs=Path(".data") / "chat",
                enable_prompt_injection=args.enable_prompt_injection,
                chat_agent_can_see_hand=args.chat_agent_can_see_hand,
            ),
            # The server shows this output in its own log: write each line at
            # once, also when the output is not a terminal.
            report=lambda line: print(line, flush=True),
            switch=switch,
            adaptive=adaptive,
            control=control,
            budget=budget,
        )
        asyncio.run(client.run(websocket_url(seat["URL"].rstrip("/")), seat["COOKIE"]))
    except (ConfigError, ArenaError, ValueError) as error:
        print(f"Could not play: {error}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 0
    return 0


if __name__ == "__main__":
    sys.exit(main())
