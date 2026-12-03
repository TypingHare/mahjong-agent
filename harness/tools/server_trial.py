"""Play hands on the team's real game server, started on this machine.

    uv run python tools/server_trial.py --seats L1,L1,L1,L1 --hands 1
    uv run python tools/server_trial.py --seats LLM,L1,L1,L1 --hands 1

An `LLM` seat spends API money.

To see what happens when a seat runs out of time, give it the kind `SLOW` and
shorten the server's limits. A `SLOW` seat is an L1 bot that answers too late:

    uv run python tools/server_trial.py --seats SLOW,L1,L1,L1 \\
        --turn-seconds 2 --claim-seconds 2

The server then plays for that seat, and the script checks that the harness
noticed every one of those moves.

The script starts `game/server.js` with Bun in a temporary folder, registers
one test account for each seat, connects every seat through the real HTTP login
and WebSocket (the same `ArenaClient` the agent uses online), plays, and then
checks the server's own record of the game against what the clients sent.

The accounts and their passwords are random, exist only in the temporary
folder, and are gone when the script ends. Nothing here touches the online
server.

Needs Bun and the team repository's `game/` directory with its packages
installed (`bun install` inside `game/`).
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import random
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from collections import Counter
from pathlib import Path
from urllib.request import urlopen

_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_ROOT))

from mahjong_harness.arena import ArenaClient, authenticate, websocket_url  # noqa: E402
from mahjong_harness.bots import make_bot  # noqa: E402
from mahjong_harness.config import ConfigError, load_config  # noqa: E402
from mahjong_harness.decision_log import DecisionLog  # noqa: E402
from mahjong_harness.factory import LLMSetup, llm_setup  # noqa: E402
from mahjong_harness.harness import BotDecider, Choice, Harness  # noqa: E402
from mahjong_harness.local_engine import find_game_dir  # noqa: E402
from mahjong_harness.table_talk import TableTalk  # noqa: E402


class SlowDecider(BotDecider):
    """An L1 bot that thinks longer than the server waits. For timeout trials."""

    def __init__(self, seconds: float, rng: random.Random) -> None:
        super().__init__(make_bot("L1"), rng)
        self.seconds = seconds

    async def decide(self, state, legal) -> Choice:  # noqa: ANN001 - as the base class
        # Choose first: the state object changes while this seat waits.
        choice = await super().decide(state, legal)
        await asyncio.sleep(self.seconds)
        return choice


def free_port() -> int:
    """Return a TCP port that is free right now."""
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def start_server(
    folder: Path, port: int, turn_seconds: int = 60, claim_seconds: int = 20
) -> subprocess.Popen:
    """Start the game server in `folder` and wait until it answers."""
    game = find_game_dir()
    bun = shutil.which("bun")
    if game is None or bun is None:
        raise RuntimeError("Bun or the team repository's game/ directory is missing")
    # The server wants a static entry page, even when only sockets are used.
    (folder / "out").mkdir()
    (folder / "out" / "index.html").write_text("local trial", encoding="utf-8")
    env = dict(
        os.environ,
        PORT=str(port),
        BASE_PATH="",
        JWT_SECRET=secrets.token_urlsafe(40),
        SECURE_COOKIE="0",
        TURN_SECONDS=str(turn_seconds),
        CLAIM_SECONDS=str(claim_seconds),
        DEBUG="0",
    )
    for key in (
        "OPENAI_API_KEY",
        "ANTHROPIC_API_KEY",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "MAHJONG_HARNESS_ENV",
        "MAHJONG_AGENT_PASSWORD",
    ):
        env.pop(key, None)  # the game server needs no agent credentials
    server = subprocess.Popen(
        [bun, str(game / "server.js")],
        cwd=folder,
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        text=True,
    )
    for _ in range(100):
        if server.poll() is not None:
            raise RuntimeError(
                f"the server stopped at once: {server.stderr.read()[:500]}"
            )
        try:
            with urlopen(f"http://127.0.0.1:{port}/", timeout=1):  # noqa: S310
                return server
        except OSError:
            time.sleep(0.1)
    server.terminate()
    raise RuntimeError("the server did not answer in 10 seconds")


async def play(
    base: str,
    seats: list[str],
    hands: int,
    logs: Path | None,
    slow_seconds: float = 4,
    talk: bool = False,
):
    """Log every seat in, play the hands, and return the clients and the LLM setup."""
    setup: LLMSetup | None = None
    if "LLM" in seats:
        setup = llm_setup(load_config())
    clients, cookies = [], []
    for index, kind in enumerate(seats):
        name = f"trial_{kind.lower()}_{index}"
        # A random password for a throwaway account on this machine only.
        cookies.append(authenticate(base, name, secrets.token_urlsafe(16), signup=True))
        if kind == "LLM":
            assert setup is not None
            decider, control = setup.make_decider(), setup.control
        elif kind == "SLOW":
            decider, control = SlowDecider(slow_seconds, random.Random(index)), None
        else:
            decider, control = BotDecider(make_bot(kind), random.Random(index)), None
        log = DecisionLog(logs) if logs else None
        clients.append(
            ArenaClient(
                Harness(decider, log=log, control=control),
                name,
                seat=index,
                create=index == 0,
                start_with=len(seats) if index == 0 else None,
                hands=hands,
                # Eager: a line in every situation, so that a short trial is
                # sure to send some table talk to the real server.
                talk=TableTalk(name, random.Random(index), eager=True)
                if talk
                else None,
            )
        )
    url = websocket_url(base)
    # The first seat creates the room; the others join once it exists.
    runs = [asyncio.ensure_future(clients[0].run(url, cookies[0]))]
    while clients[0].room_id is None:
        if runs[0].done():
            runs[0].result()
        await asyncio.sleep(0.05)
    for client, cookie in zip(clients[1:], cookies[1:], strict=True):
        client.room_id = clients[0].room_id
        runs.append(asyncio.ensure_future(client.run(url, cookie)))
    await asyncio.gather(*runs)
    return clients, setup


def check_archive(folder: Path, clients: list[ArenaClient]) -> tuple[list[str], int]:
    """Compare the server's record of every hand with what the clients did.

    Returns the lines to print and the number of seats whose numbers do not
    add up. The server's archive lists every action it applied to a seat. For
    each seat that must equal the answers the client got through plus the
    moves the harness says the server made for it. An answer got through when
    it was sent and neither refused nor lost: an answer that is sent a second
    time after a reconnect did not arrive the first time. (The server closes
    a connection that sends more than 30 messages in a second, which fast bots
    do now and then. The message that crosses the limit is not applied.)
    """
    lines = []
    files = sorted((folder / ".data" / "games").glob("*.json"))
    lines.append(f"hands in the server's archive: {len(files)}")
    applied: Counter = Counter()
    for path in files:
        saved = json.loads(path.read_text(encoding="utf-8"))
        game, record = saved["game"], saved["record"]
        by_seat = Counter(decision["seat"] for decision in game["decisions"])
        applied.update(by_seat)
        lines.append(
            f"  {record['endReason']}: {len(game['decisions'])} accepted actions "
            f"{dict(sorted(by_seat.items()))}, scores {record['scores']}"
        )
    wrong = 0
    for seat, client in enumerate(clients):
        counts = client.harness.counts
        own = client.sent - counts["rejected"] - counts["resent"]
        served = counts["server"]
        verdict = "adds up" if own + served == applied[seat] else "DOES NOT ADD UP"
        wrong += verdict != "adds up"
        lines.append(
            f"  seat {seat}: the server applied {applied[seat]} actions = "
            f"{own} of its own answers + {served} played by the server: {verdict}"
        )
    return lines, wrong


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--seats", default="L1,L1,L1,L1", help="LLM, L0, L1 or L2")
    parser.add_argument("--hands", type=int, default=1)
    parser.add_argument("--logs", type=Path, help="folder for the decision logs")
    # The server takes whole seconds, at least 1.
    parser.add_argument("--turn-seconds", type=int, default=60)
    parser.add_argument("--claim-seconds", type=int, default=20)
    parser.add_argument(
        "--slow-seconds", type=float, default=4, help="how long a SLOW seat waits"
    )
    parser.add_argument(
        "--talk", action="store_true", help="the seats also send table talk"
    )
    args = parser.parse_args()
    seats = args.seats.split(",")
    if not 2 <= len(seats) <= 4:
        parser.error("give two to four seats")

    port = free_port()
    base = f"http://127.0.0.1:{port}"
    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp)
        try:
            server = start_server(folder, port, args.turn_seconds, args.claim_seconds)
        except RuntimeError as error:
            print(f"Cannot start the server: {error}", file=sys.stderr)
            return 1
        try:
            started = time.monotonic()
            clients, setup = asyncio.run(
                asyncio.wait_for(
                    play(
                        base,
                        seats,
                        args.hands,
                        args.logs,
                        args.slow_seconds,
                        args.talk,
                    ),
                    900,
                )
            )
            seconds = time.monotonic() - started
            print(f"{args.hands} hand(s) on the real server in {seconds:.0f} s")
            for client in clients:
                counts = dict(client.harness.counts)
                scores = [result["score"] for result in client.results]
                print(f"  {client.name}: scores {scores}, decisions {counts}")
            lines, wrong = check_archive(folder, clients)
            for line in lines:
                print(line)
            if setup:
                for line in setup.report():
                    print(line)
            refused = sum(client.harness.counts["rejected"] for client in clients)
            served = sum(client.harness.counts["server"] for client in clients)
            print(f"moves the server refused: {refused}")
            if args.talk:
                said = sum(client.talked for client in clients)
                unheard = sum(client.talk_refused for client in clients)
                print(f"lines of table talk sent: {said}")
                print(f"lines of table talk the server refused: {unheard}")
            print(f"moves the server made for a seat that ran out of time: {served}")
            # A late answer may cross the deadline and be refused. That is
            # expected with a SLOW seat, and the numbers above still add up.
            if wrong or (refused and "SLOW" not in seats):
                return 1
            return 0
        except (ConfigError, RuntimeError, TimeoutError) as error:
            print(f"The trial failed: {type(error).__name__}: {error}", file=sys.stderr)
            return 1
        finally:
            server.terminate()
            try:
                server.wait(10)
            except subprocess.TimeoutExpired:
                server.kill()


if __name__ == "__main__":
    sys.exit(main())
