"""Play our agent against the teammate's three Ebony rule-based bots.

    uv run python tools/ebony_match.py --decider L1 --hands 10
    uv run python tools/ebony_match.py --decider L1 --hands 2 --verify
    uv run python tools/ebony_match.py --decider local-two --hands 1 --verify
    uv run python tools/ebony_match.py --decider LLM --hands 10 --logs .data/decisions
    uv run python tools/ebony_match.py --decider L1@senior --hands 100

`LLM`, `team-one`, `team-two` and `claude` use paid providers.
`local-one` and `local-two` exercise the fleet with credential-free policies.
The baseline deciders L0, L1 and L2 are also free.
A decider may name a strength tier: `L1@senior` and `L1@novice` are the
benchmark bots of the tiers, `LLM@novice` is the agent at the novice tier
(`mahjong_harness/strength.py`).

What the script does:

1. Starts the team's real game server (`game/server.js`) on this machine, in a
   temporary folder. Nothing here touches the online server.
2. Signs our agent in, lets it create a room and take seat 0.
3. Starts the teammate's launcher (`bot/play.py` in the team repository), which
   seats three Ebony bots in the other seats. They stay in the room until
   the requested number of hands is complete, then exit.
4. After the last hand, reads the server's own archive and prints each
   player's score, wins and the tiles they paid for.

The accounts and their passwords are random and exist only in the temporary
folder. Use `--save` to keep a copy of the server's archive: it holds every
hidden hand and the wall, so it is for evaluation after the game only and the
agent never reads it.

Needs Bun, and the team repository next to this folder (or `MAHJONG_GAME_DIR`)
with `bun install` done inside `game/`.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import random
import secrets
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from statistics import mean
from typing import Any

_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_ROOT))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from server_trial import SlowDecider, free_port, start_server  # noqa: E402

from mahjong_harness.arena import ArenaClient, authenticate, websocket_url  # noqa: E402
from mahjong_harness.bots import make_bot  # noqa: E402
from mahjong_harness.config import ConfigError, load_config  # noqa: E402
from mahjong_harness.decision_log import DecisionLog  # noqa: E402
from mahjong_harness.factory import LLMSetup, llm_setup  # noqa: E402
from mahjong_harness.harness import BotDecider, Harness  # noqa: E402
from mahjong_harness.local_engine import find_game_dir  # noqa: E402
from mahjong_harness.strength import TIERS, split_tier, with_strength  # noqa: E402

BOT_NAMES = ["Ebony1", "Ebony2", "Ebony3"]
# Seconds one hand may take before the run is stopped. A normal hand with an
# LLM seat needs one to two minutes. A hand in which the bots have stopped
# answering crawls along at the server's time limit and needs most of an hour.
STALL_SECONDS = 300
# How often the bot launcher is started again after it failed at once (a new
# login can arrive before the server has noticed that the old one is gone).
LAUNCH_TRIES = 3
# The server allows 40 login requests a minute from one address. Every launch
# logs three bots in (six requests the first time, when it also signs them up).
# The script stays under this many requests in any 60 seconds.
LOGIN_REQUESTS_PER_MINUTE = 30


def start_bots(
    bot_dir: Path,
    base: str,
    room: int,
    passwords: list[str],
    signup: bool,
    rounds: int,
    log: Any,
):
    """Start the teammate's launcher for the remaining hands in this room.

    Everything the launcher and the bots print goes to the open file `log`.
    """
    env = dict(os.environ)
    for key in (
        "OPENAI_API_KEY",
        "ANTHROPIC_API_KEY",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "MAHJONG_HARNESS_ENV",
        "MAHJONG_AGENT_PASSWORD",
    ):
        env.pop(key, None)  # the opponents need only their own room accounts
    for position, password in enumerate(passwords, 1):
        env[f"MAHJONG_BOT_PASSWORD_{position}"] = password
    return subprocess.Popen(
        [
            sys.executable,
            str(bot_dir / "play.py"),
            "--room",
            str(room),
            "--url",
            base,
            "--rounds",
            str(rounds),
            "--names",
            *BOT_NAMES,
            *(["--signup"] if signup else []),
        ],
        cwd=bot_dir,
        env=env,
        stdout=log,
        stderr=subprocess.STDOUT,
        start_new_session=os.name != "nt",
    )


def stop_bots(launcher: subprocess.Popen) -> None:
    """Stop this match's launcher and its seat processes after an interrupted run."""
    if launcher.poll() is not None:
        return
    if os.name == "nt":
        # Terminating only the parent on Windows leaves the seats connected.
        result = subprocess.run(
            ["taskkill", "/PID", str(launcher.pid), "/T", "/F"], capture_output=True
        )
        if result.returncode and launcher.poll() is None:
            raise MatchStopped("Could not stop the Ebony launcher and its seats")
    else:
        # start_new_session gives this launch its own process group.
        try:
            os.killpg(launcher.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    launcher.wait(timeout=10)


class MatchStopped(RuntimeError):
    """The match cannot go on: the bots keep failing, or a hand stopped moving."""


async def play(
    base: str,
    bot_dir: Path,
    decider_kind: str,
    hands: int,
    logs: Path | None,
    bot_log: Path,
    slow_seconds: float,
    state: dict[str, Any],
) -> None:
    """Play `hands` hands. Our client and the LLM setup are put into `state`.

    They go into `state`, and are not returned, so that the caller still has
    them for the report when the match is stopped half-way.
    """
    setup: LLMSetup | None = None
    fleet_mode = decider_kind in {
        "team-one",
        "team-two",
        "claude",
        "local-one",
        "local-two",
    }
    kind, tier = split_tier(decider_kind)
    if tier not in TIERS:
        raise RuntimeError(f"unknown tier {tier!r}; choose one of {sorted(TIERS)}")
    if kind == "LLM":
        setup = llm_setup(load_config())
        # A tier in the name wins over the tier in `.env`.
        named = tier if "@" in decider_kind else None
        decider: Any = setup.make_decider(strength=named)
        control = setup.control
    elif not fleet_mode and slow_seconds:
        # A free stand-in for an LLM seat: an L1 bot that takes as long.
        decider, control = SlowDecider(slow_seconds, random.Random()), None
    elif not fleet_mode:
        rng = random.Random()
        decider = with_strength(BotDecider(make_bot(kind), rng), tier, rng)
        control = None
    name = "agent_" + decider_kind.lower().replace("@", "_").replace("-", "_")
    # Random passwords for throwaway accounts on this machine only.
    cookie = authenticate(base, name, secrets.token_urlsafe(16), signup=True)
    passwords = [secrets.token_urlsafe(16) for _ in BOT_NAMES]
    if fleet_mode:
        from mahjong_harness.fleet_arena import LiveFleetSeat

        harness = LiveFleetSeat.from_env(decider_kind, base, name, cookie)
    else:
        harness = Harness(
            decider, log=DecisionLog(logs) if logs else None, control=control
        )
    client = ArenaClient(
        harness,
        name,
        seat=0,
        create=True,
        start_with=4,
        hands=hands,
    )
    state.update(client=client, setup=setup)
    run = asyncio.ensure_future(client.run(websocket_url(base), cookie))
    while client.room_id is None:
        if run.done():
            run.result()
        await asyncio.sleep(0.05)

    launches = 0
    quick_failures = 0
    # When the launcher's login requests were sent, to stay under the limit.
    logins: list[float] = []
    # When the last hand ended, and how many had ended by then.
    progress = (time.monotonic(), 0)
    # A restarted launcher only owes the hands that have not yet settled.
    with bot_log.open("a", encoding="utf-8") as log:
        try:
            while not run.done():
                # Only the first launch signs the accounts up (two requests each).
                cost = 3 if launches else 6
                while True:
                    now = time.monotonic()
                    logins = [at for at in logins if now - at < 60]
                    if len(logins) + cost <= LOGIN_REQUESTS_PER_MINUTE:
                        break
                    await asyncio.sleep(0.5)
                logins.extend([time.monotonic()] * cost)
                started = time.monotonic()
                log.write(
                    f"--- launch {launches + 1}, hands done {len(client.results)}\n"
                )
                log.flush()
                bots = start_bots(
                    bot_dir,
                    base,
                    client.room_id,
                    passwords,
                    not launches,
                    hands - len(client.results),
                    log,
                )
                launches += 1
                try:
                    while bots.poll() is None and not run.done():
                        await asyncio.sleep(0.2)
                        if len(client.results) != progress[1]:
                            progress = (time.monotonic(), len(client.results))
                        if time.monotonic() - progress[0] > STALL_SECONDS:
                            raise MatchStopped(
                                f"hand {progress[1] + 1} has not ended after "
                                f"{STALL_SECONDS} s; see {bot_log}"
                            )
                    if run.done():
                        run.result()
                    # Give all three seats time to receive the last settlement,
                    # close their sockets and let the launcher join its children.
                    code = await asyncio.to_thread(bots.wait, 10)
                except subprocess.TimeoutExpired as error:
                    raise MatchStopped(
                        "Ebony seats did not exit after settlement"
                    ) from error
                finally:
                    stop_bots(bots)
                log.write(f"--- launcher left with code {code}\n")
                log.flush()
                if code and run.done():
                    raise MatchStopped(
                        f"Ebony launcher exited with code {code}; see {bot_log}"
                    )
                if code:
                    quick_failures += time.monotonic() - started < 5
                    if quick_failures > LAUNCH_TRIES:
                        raise MatchStopped(
                            f"the bot launcher keeps failing; see {bot_log}"
                        )
                    await asyncio.sleep(1)
                else:
                    # All bot seats finished their quota. Our copy of the last
                    # settlement may still be queued on the WebSocket.
                    try:
                        await asyncio.wait_for(asyncio.shield(run), 10)
                    except TimeoutError as error:
                        raise MatchStopped(
                            "Our seat missed the final settlement"
                        ) from error
            await run
        finally:
            if not run.done():
                run.cancel()
                await asyncio.gather(run, return_exceptions=True)
            if fleet_mode:
                await harness.close()


def read_archive(folder: Path) -> list[dict[str, Any]]:
    """Return the server's saved hands, oldest first."""
    files = sorted((folder / ".data" / "games").glob("*.json"))
    return [json.loads(path.read_text(encoding="utf-8")) for path in files]


def summarize(saved: list[dict[str, Any]], agent: str) -> list[str]:
    """Return the lines of the result table for the saved hands."""
    names = [agent, *BOT_NAMES]
    scores: dict[str, list[int]] = {name: [] for name in names}
    wins = dict.fromkeys(names, 0)
    self_draws = dict.fromkeys(names, 0)
    deal_ins = dict.fromkeys(names, 0)
    firsts = dict.fromkeys(names, 0.0)
    lines = []
    for number, hand in enumerate(saved, 1):
        record = hand["record"]
        by_name = dict(zip(record["players"], record["scores"], strict=True))
        for name in names:
            scores[name].append(by_name[name])
        best = max(by_name.values())
        leaders = [name for name, score in by_name.items() if score == best]
        for name in leaders:
            firsts[name] += 1 / len(leaders)
        for result in record.get("results") or []:
            win = result.get("win")
            if win:
                wins[result["name"]] += 1
                self_draws[result["name"]] += win.get("event") in (
                    "self",
                    "replacement",
                    "heaven",
                    "earth",
                )
        for entry in record.get("ledger", []):
            if entry["type"] == "win" and entry["reason"] in ("discard", "afterKong"):
                deal_ins[entry["from"]] += 1
        shown = ", ".join(f"{name} {by_name[name]}" for name in names)
        lines.append(f"  hand {number} ({record['endReason']}): {shown}")
    count = len(saved)
    lines.append("")
    lines.append(
        f"{'player':<12}{'mean score':>11}{'wins':>7}{'self-draw':>10}"
        f"{'deal-in':>9}{'top score':>10}"
    )
    for name in names:
        lines.append(
            f"{name:<12}{mean(scores[name]) if count else 0:>11.2f}"
            f"{wins[name]:>4}/{count:<2}{self_draws[name]:>10}"
            f"{deal_ins[name]:>9}{firsts[name]:>10.1f}"
        )
    return lines


def report(
    folder: Path,
    state: dict[str, Any],
    bot_log: Path,
    log_start: int,
    save: Path | None,
) -> int:
    """Print the result of the hands that were finished, and keep the archive."""
    client: ArenaClient | None = state.get("client")
    saved = read_archive(folder)
    versions = sorted({hand["game"].get("version") for hand in saved})
    redeals = sum(len(hand["game"].get("openings", [])) - 1 for hand in saved)
    print(
        f"{len(saved)} finished hand(s), rules {', '.join(versions)}, redeals {redeals}"
    )
    if client and saved:
        for line in summarize(saved, client.name):
            print(line)
    if client:
        print(f"\nour decisions by source: {dict(client.harness.counts)}")
    text = ""
    if bot_log.exists():
        # The log is append-only and may already contain older matches.
        with bot_log.open("rb") as source:
            source.seek(log_start)
            text = source.read().decode("utf-8", errors="replace")
    lines = text.splitlines()
    fallbacks = sum("strategy fallback" in line for line in lines)
    refused = sum("server rejected" in line for line in lines)
    crashes = sum(line.startswith("Traceback") for line in lines)
    print(f"bot strategy fallbacks: {fallbacks}")
    print(f"bot moves the server refused: {refused}")
    print(f"bot crashes: {crashes}")
    print(f"bot output: {bot_log}")
    setup: LLMSetup | None = state.get("setup")
    if setup:
        for line in setup.report():
            print(line)
    if save:
        save.mkdir(parents=True, exist_ok=True)
        for path in (folder / ".data" / "games").glob("*.json"):
            shutil.copy(path, save / path.name)
        print(f"archive copied to {save}")
    return fallbacks + refused + crashes


def verify_match(
    folder: Path, client: ArenaClient, hands: int, bot_errors: int
) -> None:
    """Check the live clients, then independently replay and reconcile every archive."""
    archives = sorted((folder / ".data" / "games").glob("*.json"))
    if len(archives) != hands or len(client.results) != hands:
        raise MatchStopped(
            f"Expected {hands} completed hands on both server and harness"
        )
    counts = client.harness.counts
    if bot_errors or any(counts[key] for key in ("backup", "rejected", "server")):
        raise MatchStopped("Fallback, timeout, refused move, or crash in live match")
    evaluator = Path(__file__).resolve().parents[2] / "eval" / "evaluate.mjs"
    team_actions = 0
    for index, archive in enumerate(archives):
        saved = json.loads(archive.read_text(encoding="utf-8"))
        if saved["record"]["players"] != [client.name, *BOT_NAMES]:
            raise MatchStopped("Unexpected seat assignments in the archive")
        decisions = saved["game"]["decisions"]
        if any(d.get("origin") == "timeout" for d in decisions):
            raise MatchStopped(f"Server supplied a timeout move in {archive.name}")
        team_actions += sum(d["seat"] == 0 for d in decisions)
        destination = folder / "verification" / str(index)
        completed = subprocess.run(
            [
                "node",
                str(evaluator),
                "--archive",
                str(archive),
                "--out",
                str(destination),
            ],
            capture_output=True,
            text=True,
            timeout=30,
        )
        if completed.returncode:
            raise MatchStopped(
                f"Archive evaluation failed for {archive.name}: {completed.stderr}"
            )
        result = json.loads((destination / "report.json").read_text(encoding="utf-8"))
        if not result["replay"]["verified"] or not result["ledgerVerified"]:
            raise MatchStopped(f"Archive replay or ledger failed for {archive.name}")
    if team_actions != client.sent - counts["resent"]:
        raise MatchStopped(
            "The accepted seat-0 decisions differ from the harness send count"
        )
    print(
        f"Verified {len(archives)} live archives: "
        "seats, accepted actions, replay and settlement"
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument(
        "--decider",
        default="L1",
        help="LLM, L0/L1/L2, team-one/team-two, claude or local-one/local-two",
    )
    parser.add_argument("--hands", type=int, default=1)
    parser.add_argument(
        "--verify",
        action="store_true",
        help="require clean gameplay and replay every archived hand with Node.js",
    )
    parser.add_argument("--logs", type=Path, help="folder for our decision logs")
    parser.add_argument("--save", type=Path, help="folder for a copy of the archive")
    parser.add_argument(
        "--bot-log",
        type=Path,
        default=_ROOT / ".data" / "ebony" / "bots.log",
        help="file for everything the bots print (appended)",
    )
    parser.add_argument(
        "--slow-seconds",
        type=float,
        default=0.0,
        help="make our free bot wait this long before every answer, like an LLM seat",
    )
    parser.add_argument("--turn-seconds", type=int, default=60)
    parser.add_argument("--claim-seconds", type=int, default=20)
    args = parser.parse_args()
    if args.hands < 1:
        parser.error("--hands must be at least 1")
    if args.verify and shutil.which("node") is None:
        parser.error("--verify requires Node.js for the archive evaluator")

    game = find_game_dir()
    bot_dir = game.parent / "bot" if game else None
    if bot_dir is None or not (bot_dir / "play.py").exists():
        print("Cannot find bot/play.py in the team repository.", file=sys.stderr)
        return 1
    args.bot_log.parent.mkdir(parents=True, exist_ok=True)
    log_start = args.bot_log.stat().st_size if args.bot_log.exists() else 0

    port = free_port()
    base = f"http://127.0.0.1:{port}"
    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp)
        try:
            server = start_server(folder, port, args.turn_seconds, args.claim_seconds)
        except RuntimeError as error:
            print(f"Cannot start the server: {error}", file=sys.stderr)
            return 1
        state: dict[str, Any] = {}
        started = time.monotonic()
        code = 0
        try:
            asyncio.run(
                play(
                    base,
                    bot_dir,
                    args.decider,
                    args.hands,
                    args.logs,
                    args.bot_log,
                    args.slow_seconds,
                    state,
                )
            )
        except (ConfigError, RuntimeError) as error:
            print(
                f"The match stopped: {type(error).__name__}: {error}", file=sys.stderr
            )
            code = 1
        finally:
            # Report what was played even when the match stopped half-way: the
            # hands cost money, and the temporary folder is about to vanish.
            print(f"ran for {time.monotonic() - started:.0f} s")
            try:
                bot_errors = report(folder, state, args.bot_log, log_start, args.save)
                if args.verify and not code and "client" in state:
                    verify_match(folder, state["client"], args.hands, bot_errors)
                rooms = folder / ".data" / "rooms.json"
                if code and args.save and rooms.exists():
                    # The unfinished hand, with every hidden tile: to replay the
                    # position that stopped the bots.
                    shutil.copy(rooms, args.save / "unfinished-rooms.json")
            except (MatchStopped, subprocess.TimeoutExpired) as error:
                print(f"Verification failed: {error}", file=sys.stderr)
                code = 1
            finally:
                server.terminate()
                try:
                    server.wait(10)
                except subprocess.TimeoutExpired:
                    server.kill()
                    server.wait()
        return code


if __name__ == "__main__":
    sys.exit(main())
