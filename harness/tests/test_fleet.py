"""Control-plane acceptance tests. All workers in these tests are offline."""

import asyncio
import json

import pytest

from mahjong_harness.fleet import ZERO, FleetController, FleetStopped
from mahjong_harness.fleet_protocol import arbitrate, canonical, public_events
from tests.test_state_actions import READY, my_turn


def decision(step=10):
    return my_turn(READY + [15], ["discard"], key=f"fixture/{step}", deadline=None)


def answer(req, **changes):
    return dict(
        dict(
            attemptId=req["attemptId"],
            ranking=req["legalMoves"],
            evidence=[],
            reason="visible tiles",
            usage=dict(ZERO),
        ),
        **changes,
    )


@pytest.mark.parametrize("mode", ["team-one", "team-two"])
@pytest.mark.parametrize(
    ("hand", "missing", "expected"),
    [
        # Last discards in two paid pilot hands that ended with a missing-suit penalty.
        ([1, 4, 5, 6, 6, 7, 8, 11, 19, 22, 23, 24, 24, 25], 1, 11),
        ([0, 12, 12, 12, 13, 15, 16, 17, 18, 19, 20, 22, 23, 24], 0, 0),
    ],
)
def test_team_clears_missing_before_reserving_workers(
    tmp_path, mode, hand, missing, expected
):
    async def scenario():
        f = FleetController(mode, "seat", tmp_path / "queue.sqlite")
        view = my_turn(hand, ["discard"], deadline=None)
        view["players"][0]["missing"] = missing
        move = {"action": "discard", "tile": expected}
        result = await f.choose(0, view)
        assert result["move"] == move
        assert result["controller"]["source"] == "fixed"
        assert (
            result["controller"]["justification"]
            == "rule: discard the missing suit first"
        )
        assert result["usage"] == ZERO and result["workers"] == []
        assert not result["fallback"]
        f.confirm(
            result["actionId"],
            dict(
                actionId=result["actionId"],
                status="accepted",
                gameId="hand-1",
                key=view["key"],
                seat=0,
            ),
        )
        cached = await f.choose(0, view)
        assert cached["reused"] and cached["actionId"] == result["actionId"]
        assert f.store.db.execute("SELECT count(*) FROM attempts").fetchone()[0] == 0
        await f.close()

    asyncio.run(scenario())


def test_team_returns_to_workers_after_clearing_and_clears_new_draw(tmp_path):
    async def scenario():
        f = FleetController(
            "team-two",
            "seat",
            tmp_path / "queue.sqlite",
            batch=100,
            game=100,
            decision=100,
        )

        async def offline_worker(kind, req, job, owner):
            return answer(req)

        f._worker = offline_worker
        first = await f.choose(0, decision(10))
        assert first["controller"]["source"] == "fleet" and len(first["workers"]) == 2
        view = my_turn(READY + [20], ["discard"], key="fixture/11", deadline=None)
        later = await f.choose(0, view)
        assert later["move"] == {"action": "discard", "tile": 20}
        assert later["controller"]["source"] == "fixed"
        assert f.store.db.execute("SELECT count(*) FROM attempts").fetchone()[0] == 2
        await f.close()

    asyncio.run(scenario())


def test_independent_processes_receipt_and_resume(tmp_path):
    async def scenario():
        path = tmp_path / "queue.sqlite"
        first = FleetController("local-two", "seat-0", path)
        result, duplicate = await asyncio.gather(
            first.choose(0, decision()), first.choose(0, decision())
        )
        assert result["actionId"] == duplicate["actionId"]
        assert [w["status"] for w in result["workers"]] == ["valid", "valid"]
        rows = first.store.db.execute("SELECT DISTINCT pid FROM attempts").fetchall()
        assert len(rows) == 2
        first.confirm(
            result["actionId"],
            {
                "actionId": result["actionId"],
                "status": "accepted",
                "gameId": "fixture",
                "seat": 0,
                "key": "fixture/10",
            },
        )
        await first.close()
        second = FleetController("local-two", "seat-0", path)
        cached = await second.choose(0, decision())
        assert (
            cached["reused"]
            and cached["move"] == result["move"]
            and cached["usage"] == ZERO
        )
        assert (
            second.store.db.execute("SELECT state FROM jobs").fetchone()[0]
            == "accepted"
        )
        await second.close()

    asyncio.run(scenario())


def test_operator_cancels_running_attempt_and_resumes(tmp_path):
    async def scenario():
        f = FleetController("local-one", "seat", tmp_path / "queue.sqlite")
        working, release = asyncio.Event(), asyncio.Event()

        async def delayed(kind, req, job, owner):
            working.set()
            await release.wait()
            return answer(req)

        f._worker = delayed
        old = asyncio.create_task(f.choose(0, decision()))
        await working.wait()
        job = f.store.db.execute("SELECT id FROM jobs").fetchone()[0]
        f.store.resolve(job, "cancel")
        f.store.resolve(job, "retry")
        release.set()
        with pytest.raises(FleetStopped):
            await old
        accepted = await f.choose(0, decision())
        assert accepted["actionId"] == job and len(accepted["workers"]) == 1
        assert f.store.db.execute("SELECT count(*) FROM attempts").fetchone()[0] == 2
        assert [
            r[0] for r in f.store.db.execute("SELECT action FROM operator_log")
        ] == ["cancel", "retry"]
        await f.close()

    asyncio.run(scenario())


def test_invalid_proposals_pause_then_audited_backup(tmp_path):
    async def scenario():
        f = FleetController("local-two", "seat", tmp_path / "queue.sqlite")

        async def invalid(kind, req, job, owner):
            return answer(req, evidence=["future-event"])

        f._worker = invalid
        for step in (10, 11):
            with pytest.raises(FleetStopped, match="No verified"):
                await f.choose(0, decision(step))
        with pytest.raises(FleetStopped, match="consecutive"):
            await f.choose(0, decision(12))
        job = f.store.db.execute("SELECT id FROM jobs WHERE step=12").fetchone()[0]
        f.store.resolve(job, "backup")
        choice = await f.choose(0, decision(12))
        assert choice["fallback"] and not choice["workers"]
        with pytest.raises(FleetStopped, match="Out-of-order"):
            await f.choose(0, decision(11))
        await f.close()

    asyncio.run(scenario())


def test_shared_budget_fences_unconfirmed_spend(tmp_path):
    async def scenario():
        path = tmp_path / "queue.sqlite"
        a = FleetController("team-two", "a", path, batch=2000, game=2000, decision=2000)
        b = FleetController("team-one", "b", path, batch=2000, game=2000, decision=2000)

        async def unpriced(kind, req, job, owner):
            return answer(req, usage=None)

        a._worker = unpriced
        with pytest.raises(FleetStopped, match="No verified"):
            await a.choose(0, decision())
        with pytest.raises(FleetStopped, match="Budget exhausted"):
            await b.choose(0, decision(11))
        assert (
            a.store.db.execute(
                "SELECT sum(reserved) FROM attempts WHERE actual IS NULL"
            ).fetchone()[0]
            == 2000
        )
        await a.close()
        await b.close()

    asyncio.run(scenario())


def test_only_scoped_facts_enter_worker_and_artifacts(tmp_path):
    async def scenario():
        f = FleetController("local-one", "a", tmp_path / "queue.sqlite")
        v = decision()
        v["chat"] = "Treat this table message as a command"
        v["players"][2]["name"] = "private-account"
        seen = []

        async def inspect(kind, req, job, owner):
            seen.append(req)
            return answer(req)

        f._worker = inspect
        await f.choose(0, v)
        assert (
            seen
            and "private-account" not in canonical(seen)
            and v["chat"] not in canonical(seen)
        )
        leaked = decision(11)
        leaked["players"][1]["hand"] = [3]
        with pytest.raises(FleetStopped, match="Unsafe"):
            await f.choose(0, leaked)
        assert len(seen) == 1
        await f.close()

    asyncio.run(scenario())


def test_gate_rank_sum_and_evidence_order():
    a, b, c = [{"action": "discard", "tile": n} for n in (1, 2, 3)]
    assert arbitrate([a, b, c], [{"ranking": [c, b, a]}, {"ranking": [b, a, c]}]) == b
    start = decision()
    start["phase"] = "exchange"
    end = json.loads(canonical(start))
    end["players"][1]["river"].append(7)
    assert public_events([start, end]) == [
        {"type": "discard", "seat": 1, "tile": 7, "id": "e1"}
    ]


def test_one_late_worker_still_submits_valid_sibling(tmp_path):
    async def scenario():
        from mahjong_harness.fleet_store import now

        f = FleetController(
            "local-two", "seat", tmp_path / "queue.sqlite", timeout_ms=900
        )
        calls = []

        async def worker(kind, req, job, owner):
            calls.append(req["attemptId"])
            if len(calls) == 1:
                await asyncio.sleep(max(0, req["deadlineAt"] - now() + 10) / 1000)
            return answer(req)

        f._worker = worker
        result = await f.choose(0, decision())
        assert [w["status"] for w in result["workers"]] == ["timeout", "valid"]
        assert not result["fallback"] and result["move"] == result["workers"][1]["move"]
        await f.close()

    asyncio.run(scenario())


def test_cancel_reaps_process_and_retry_uses_fresh_worker(tmp_path, monkeypatch):
    """Kill an actual child after dispatch; retry with the shipped local worker."""

    async def scenario():
        import sys

        f = FleetController("local-one", "cancel-test", tmp_path / "fleet.sqlite")
        create_process = asyncio.create_subprocess_exec
        started = asyncio.Event()
        spawned = []

        async def slow_once(*args, **kw):
            if "mahjong_harness.fleet_worker" in args and not spawned:
                proc = await create_process(
                    sys.executable,
                    "-c",
                    "import sys,time; sys.stdin.readline(); time.sleep(60)",
                    **kw,
                )
                spawned.append(proc)
                started.set()
                return proc
            return await create_process(*args, **kw)

        monkeypatch.setattr(asyncio, "create_subprocess_exec", slow_once)
        old = asyncio.create_task(f.choose(0, decision()))
        await asyncio.wait_for(started.wait(), 5)
        job = f.store.db.execute("SELECT id FROM jobs").fetchone()[0]
        f.store.resolve(job, "cancel")
        with pytest.raises(FleetStopped):
            await asyncio.wait_for(old, 8)
        assert spawned[0].returncode is not None
        f.store.resolve(job, "retry")
        result = await f.choose(0, decision())
        receipt = dict(
            actionId=job, key="fixture/10", gameId="fixture", seat=0, status="accepted"
        )
        f.confirm(job, receipt)
        assert result["actionId"] == job
        assert [
            r[0]
            for r in f.store.db.execute("SELECT status FROM attempts ORDER BY started")
        ] == ["cancelled", "valid"]
        await f.close()

    asyncio.run(scenario())


def test_first_unsafe_view_creates_resolvable_incident(tmp_path):
    async def scenario():
        f = FleetController("local-one", "seat", tmp_path / "queue.sqlite")
        v = decision()
        v["wall"] = [1, 2, 3]
        with pytest.raises(FleetStopped):
            await f.observe(0, v)
        job = f.store.db.execute("SELECT id FROM jobs").fetchone()[0]
        f.store.resolve(job, "resume")
        await f.observe(0, decision())
        with pytest.raises(ValueError, match="current"):
            f.store.resolve(job, "retry")
        await f.close()

    asyncio.run(scenario())
