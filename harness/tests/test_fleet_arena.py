"""Lost acceptance receipts distinguish completed, current and stale deliveries."""

import asyncio
import os
import shutil
import sqlite3
import subprocess
import sys
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from mahjong_harness.fleet import FleetStopped
from mahjong_harness.fleet_arena import LiveFleetSeat
from mahjong_harness.local_engine import find_game_dir
from tests.support import WORKSPACE_ROOT


def frame(key="game/2"):
    return {
        "name": "West",
        "room": {
            "game": {"key": key, "options": ["discard"], "players": [{"name": "West"}]}
        },
    }


def test_reconnect_reconciles_exact_delivery_even_after_process_restart(tmp_path):
    async def run():
        path = tmp_path / "outbox.sqlite"
        ctrl = SimpleNamespace(
            choose=AsyncMock(
                return_value={
                    "move": {"action": "discard", "tile": 1},
                    "actionId": "id1",
                    "controller": {"source": "fleet"},
                }
            ),
            observe=AsyncMock(),
            confirm=Mock(),
            close=AsyncMock(),
        )
        view = frame()
        lookup = Mock(return_value=None)
        before = LiveFleetSeat(ctrl, path, "server-account", lookup)
        await before.prepare(view)
        original = await before.on_state(view)
        assert await before.on_state(view) is None
        await before.close()
        recovered = LiveFleetSeat(ctrl, path, "server-account", lookup)
        await recovered.prepare(view)
        lookup.assert_called_once_with("id1")
        assert await recovered.on_state(view) == original
        ctrl.choose.assert_awaited_once()
        await recovered.close()

        receipt = dict(
            actionId="id1", key="game/2", seat=0, gameId="game", status="accepted"
        )
        final = LiveFleetSeat(ctrl, path, "server-account", lambda _: receipt)
        await final.prepare(frame("game/3"))
        ctrl.confirm.assert_called_once_with("id1", receipt)
        row = final.db.execute("SELECT state FROM arena_outbox").fetchone()
        assert row == ("accepted",)
        await final.close()

    asyncio.run(run())


def test_current_live_decision_picks_up_operator_backup_without_socket_event(tmp_path):
    async def run():
        ctrl = SimpleNamespace(
            choose=AsyncMock(
                side_effect=[
                    FleetStopped("operator pause"),
                    {
                        "move": {"action": "discard", "tile": 1},
                        "actionId": "resolved",
                        "controller": {"source": "backup"},
                    },
                ]
            ),
            observe=AsyncMock(),
            close=AsyncMock(),
        )
        seat = LiveFleetSeat(ctrl, tmp_path / "outbox", "operator", lambda _: None)
        state = frame()
        state["room"]["game"]["deadline"] = int(time.time() * 1000) + 3000
        await seat.prepare(state)
        message = await seat.on_state(state)
        assert message["actionId"] == "resolved"
        assert ctrl.choose.await_count == 2 and seat.counts["backup"] == 1
        await seat.close()

    asyncio.run(run())


def test_conflicting_receipt_pauses_seat_and_quarantines_delivery(tmp_path):
    async def run():
        ctrl = SimpleNamespace(suspend=Mock(), confirm=Mock(), close=AsyncMock())
        seat = LiveFleetSeat(ctrl, tmp_path / "outbox", "operator", lambda _: None)
        with seat.db:
            seat.db.execute(
                "INSERT INTO arena_outbox VALUES(?,?,?,?,?,?,NULL)",
                ("operator", "id1", "game/2", 0, "{}", "pending"),
            )
        seat.receipt(
            dict(actionId="id1", key="game/2", seat=2, gameId="game", status="accepted")
        )
        ctrl.suspend.assert_called_once()
        ctrl.confirm.assert_not_called()
        assert seat.db.execute("SELECT state FROM arena_outbox").fetchone() == (
            "conflict",
        )
        await seat.close()

    asyncio.run(run())


def test_unknown_outdated_delivery_expires_without_resending(tmp_path):
    async def run():
        ctrl = SimpleNamespace(
            choose=AsyncMock(
                return_value={
                    "move": {"action": "discard", "tile": 1},
                    "actionId": "old",
                    "controller": {"source": "fleet"},
                }
            ),
            observe=AsyncMock(),
            confirm=Mock(),
            close=AsyncMock(),
        )
        seat = LiveFleetSeat(
            ctrl, tmp_path / "outbox", "server-account", lambda _: None
        )
        await seat.prepare(frame())
        await seat.on_state(frame())
        seat.on_reconnect()
        await seat.prepare(frame("game/3"))
        assert await seat.on_state(frame()) is None
        assert seat.db.execute("SELECT state FROM arena_outbox").fetchone() == (
            "expired",
        )
        ctrl.confirm.assert_not_called()
        await seat.close()

    asyncio.run(run())


def test_local_fleet_against_ebony_replays_with_one_receipt_per_job(tmp_path):
    game = find_game_dir()
    if (
        not game
        or not (game / "node_modules").is_dir()
        or not shutil.which("bun")
        or not shutil.which("node")
    ):
        pytest.skip("Requires Bun, Node and the game dependencies")
    db_path = tmp_path / "fleet.sqlite3"
    result = subprocess.run(
        [
            sys.executable,
            "tools/ebony_match.py",
            "--decider",
            "local-two",
            "--hands",
            "1",
            "--verify",
            "--bot-log",
            str(tmp_path / "seats.log"),
        ],
        cwd=WORKSPACE_ROOT,
        env={**os.environ, "FLEET_DB": str(db_path)},
        capture_output=True,
        text=True,
        timeout=180,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    assert "Verified 1 live archives" in result.stdout
    with sqlite3.connect(db_path) as db:
        jobs = db.execute("SELECT state,receipt FROM jobs").fetchall()
        assert jobs and all(state == "accepted" and receipt for state, receipt in jobs)
        attempts = db.execute(
            "SELECT count(*) FROM attempts WHERE status='valid'"
        ).fetchone()[0]
        assert attempts >= 2
    with sqlite3.connect(db_path.with_name(db_path.name + ".outbox")) as outbox:
        n = outbox.execute(
            "SELECT count(*) FROM arena_outbox WHERE state='accepted'"
        ).fetchone()[0]
        assert n == len(jobs)
