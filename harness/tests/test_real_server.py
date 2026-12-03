"""The agent's server client against the team's real game server.

Starts `game/server.js` with Bun on this machine and plays one hand between
baseline bots through the real login and WebSocket. Skipped when Bun, the
server code or its installed packages are missing.
"""

import json
import re
import shutil
import subprocess
import sys

import pytest

from mahjong_harness.local_engine import find_game_dir
from tests.support import WORKSPACE_ROOT


def test_team_harness_and_three_ebony_seats_finish_and_replay_two_hands(tmp_path):
    game = find_game_dir()
    if shutil.which("bun") is None or shutil.which("node") is None:
        pytest.skip("the live match needs Bun and Node.js")
    if game is None or not (game / "node_modules").is_dir():
        pytest.skip("the game server needs its installed packages")
    log = tmp_path / "bots.log"
    log.write_text("server rejected an older run's move\n", encoding="utf-8")
    archive = tmp_path / "archive"
    done = subprocess.run(
        [
            sys.executable,
            "tools/ebony_match.py",
            "--decider",
            "L1",
            "--hands",
            "2",
            "--verify",
            "--save",
            str(archive),
            "--bot-log",
            str(log),
        ],
        cwd=WORKSPACE_ROOT,
        capture_output=True,
        text=True,
        timeout=180,
    )
    assert done.returncode == 0, done.stdout + done.stderr
    assert "Verified 2 live archives" in done.stdout
    output = log.read_text(encoding="utf-8")
    assert output.count("--- launch ") == 1
    assert output.count("--- launcher left with code 0") == 1
    # All child processes finish their own settlement handling before cleanup.
    for bot in ("Ebony1", "Ebony2", "Ebony3"):
        assert output.count(f"{bot}: score=") == 2
    saved = [json.loads(p.read_text(encoding="utf-8")) for p in archive.glob("*.json")]
    assert len({hand["game"]["id"] for hand in saved}) == 2
    assert len({hand["record"]["id"] for hand in saved}) == 1


def test_bots_play_a_hand_on_the_real_server():
    game = find_game_dir()
    if shutil.which("bun") is None:
        pytest.skip("Bun is not installed")
    if game is None or not (game / "node_modules").is_dir():
        pytest.skip(
            "the server code or its packages are missing; run `bun install` in game/"
        )

    done = subprocess.run(
        [
            sys.executable,
            "tools/server_trial.py",
            "--seats",
            "L1,L1,L1,L0",
            "--hands",
            "2",
        ],
        cwd=WORKSPACE_ROOT,
        capture_output=True,
        text=True,
        timeout=180,
    )

    assert done.returncode == 0, done.stdout + done.stderr
    assert "moves the server refused: 0" in done.stdout
    assert "hands in the server's archive: 2" in done.stdout
    assert "DOES NOT ADD UP" not in done.stdout
    assert "ran out of time: 0" in done.stdout


def test_the_harness_notices_every_move_the_server_makes_for_a_slow_seat():
    game = find_game_dir()
    if shutil.which("bun") is None:
        pytest.skip("Bun is not installed")
    if game is None or not (game / "node_modules").is_dir():
        pytest.skip(
            "the server code or its packages are missing; run `bun install` in game/"
        )

    done = subprocess.run(
        [
            sys.executable,
            "tools/server_trial.py",
            "--seats",
            "SLOW,L1,L1,L1",
            "--turn-seconds",
            "1",
            "--claim-seconds",
            "1",
            "--slow-seconds",
            "3",
        ],
        cwd=WORKSPACE_ROOT,
        capture_output=True,
        text=True,
        timeout=300,
    )

    assert done.returncode == 0, done.stdout + done.stderr
    assert "DOES NOT ADD UP" not in done.stdout
    # The slow seat never answers in time, so the server plays all its moves.
    assert "ran out of time, the server played for this seat" in done.stdout
    assert "ran out of time: 0" not in done.stdout


def test_the_real_server_takes_the_agents_table_talk():
    game = find_game_dir()
    if shutil.which("bun") is None:
        pytest.skip("Bun is not installed")
    if game is None or not (game / "node_modules").is_dir():
        pytest.skip(
            "the server code or its packages are missing; run `bun install` in game/"
        )

    done = subprocess.run(
        [
            sys.executable,
            "tools/server_trial.py",
            "--seats",
            "L1,L1,L1,L1",
            "--hands",
            "2",
            "--talk",
        ],
        cwd=WORKSPACE_ROOT,
        capture_output=True,
        text=True,
        timeout=180,
    )

    assert done.returncode == 0, done.stdout + done.stderr
    said = re.search(r"lines of table talk sent: (\d+)", done.stdout)
    assert said and int(said.group(1)) > 0, done.stdout
    assert "lines of table talk the server refused: 0" in done.stdout
    # Talking never costs a move: the game's own numbers still add up.
    assert "moves the server refused: 0" in done.stdout
    assert "DOES NOT ADD UP" not in done.stdout
