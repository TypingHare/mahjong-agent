"""Run independently isolated decision processes and verify their proposals at fan-in.

Run with -m mahjong_harness.fleet status or resolve JOB retry|backup|pause|stop|cancel.
The operator and seat must use the same FLEET_DB.
"""

import argparse
import asyncio
import hashlib
import json
import math
import os
import signal
import subprocess
import sys
import uuid
from decimal import Decimal
from pathlib import Path

from mahjong_harness.fleet_protocol import (
    arbitrate,
    canonical,
    decision_options,
    public_events,
    public_view,
    valid_usage,
    verify,
)
from mahjong_harness.fleet_store import FleetStopped, Store, micros, now
from mahjong_harness.state import SnapshotError

ROOT = Path(__file__).resolve().parents[1]
MODES = {
    "team-one": ("team",),
    "team-two": ("team", "team"),
    "claude": ("claude",),
    "local-one": ("local",),
    "local-two": ("local", "local"),
}
ZERO = {"inputTokens": 0, "outputTokens": 0, "costUsd": 0}


def database_path():
    return Path(os.getenv("FLEET_DB", ROOT / ".data" / "fleet.sqlite3")).resolve()


def _amount(name):
    try:
        v = float(os.environ[name])
        if not math.isfinite(v) or v <= 0:
            raise ValueError
        amount = int(Decimal(os.environ[name]) * 1_000_000)
        if amount < 2 or amount > 2**53:
            raise ValueError
        return amount
    except (KeyError, ValueError, OverflowError):
        raise FleetStopped(
            f"Set an approved finite positive {name} before paid work"
        ) from None


async def _kill_tree(process):
    """A cancelled Claude worker may own a CLI child. Terminate both."""
    if process.returncode is None:
        if os.name == "nt":
            killer = await asyncio.create_subprocess_exec(
                "taskkill",
                "/PID",
                str(process.pid),
                "/T",
                "/F",
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                creationflags=subprocess.CREATE_NO_WINDOW,
            )
            await killer.wait()
        else:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        if process.returncode is None:
            try:
                process.kill()
            except ProcessLookupError:
                pass
    await process.wait()


class FleetController:
    """A live or benchmark seat's handle to a shared, restartable controller."""

    def __init__(
        self, mode, namespace, path, *, timeout_ms=14000, batch=0, game=0, decision=0
    ):
        self.workers = MODES[mode]
        self.scope = hashlib.sha256(canonical([namespace, mode]).encode()).hexdigest()
        self.mode, self.timeout_ms = mode, timeout_ms
        self.batch, self.game, self.decision = batch, game, decision
        self.store = Store(path)
        self.store.db.execute(
            "INSERT OR IGNORE INTO scope_info VALUES(?,?,?)",
            (self.scope, mode, os.getenv("FLEET_NAMESPACE", "")),
        )
        self.tasks = set()
        self.closed = False

    @classmethod
    def from_env(cls, mode, namespace="default"):
        if mode not in MODES:
            raise ValueError("Unknown fleet mode")
        limits = {}
        if not mode.startswith("local-"):
            limits = {
                k: _amount("FLEET_" + k.upper() + "_USD")
                for k in ("batch", "game", "decision")
            }
            if not limits["decision"] <= limits["game"] <= limits["batch"]:
                raise FleetStopped("Decision budget must fit game and batch budgets")
        timeout = int(os.getenv("FLEET_TIMEOUT_MS", "14000"))
        if timeout < 100 or timeout > 300000:
            raise ValueError("FLEET_TIMEOUT_MS must be between 100 and 300000")
        scope = [os.getenv("FLEET_NAMESPACE", ""), namespace]
        return cls(mode, scope, database_path(), timeout_ms=timeout, **limits)

    async def observe(self, seat, view):
        if self.closed:
            raise FleetStopped("Controller closed")
        try:
            safe = public_view(seat, view)
        except (SnapshotError, KeyError, ValueError, TypeError, IndexError):
            self.store.pause(self.scope, seat, "invalid or private game observation")
            raise FleetStopped(
                "Unsafe game observation; operator intervention required"
            ) from None
        self.store.observe(self.scope, seat, safe)
        return safe

    async def _worker(self, kind, req, job, owner):
        # Credentials are propagated per adapter; local QA needs none.
        allowed = {"PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "LANG", "LC_ALL"}
        if kind == "team":
            allowed.update(
                {
                    "MAHJONG_HARNESS_ENV",
                    "FLEET_TEAM_FINGERPRINT",
                    "FLEET_SHARE_FRIDAY_BUDGET",
                    "FLEET_MODEL_STUDY",
                }
            )
        elif kind == "claude":
            allowed.update(
                {
                    "ANTHROPIC_API_KEY",
                    "FLEET_CLAUDE_VERSION",
                    "FLEET_CLAUDE_BIN",
                    "FLEET_CLAUDE_MODEL",
                }
            )
        env = {k: v for k, v in os.environ.items() if k.upper() in allowed}
        kw = (
            {"creationflags": subprocess.CREATE_NO_WINDOW}
            if os.name == "nt"
            else {"start_new_session": True}
        )
        proc = await asyncio.create_subprocess_exec(
            sys.executable,
            "-B",
            "-m",
            "mahjong_harness.fleet_worker",
            kind,
            cwd=ROOT,
            env=env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            **kw,
        )
        self.store.db.execute(
            "UPDATE attempts SET pid=? WHERE id=?", (proc.pid, req["attemptId"])
        )

        async def read_reply():
            proc.stdin.write((canonical(req) + "\n").encode())
            await proc.stdin.drain()
            proc.stdin.close()
            # Limit the response line before parsing worker-controlled output.
            first = await proc.stdout.readline()
            extra = await proc.stdout.read(1)
            if extra or await proc.wait() != 0 or not first:
                raise ValueError("Worker ended without one valid reply")
            return json.loads(first)

        pending = asyncio.create_task(read_reply())
        try:
            while not pending.done():
                remain = (req["deadlineAt"] - now()) / 1000
                if remain <= 0:
                    raise TimeoutError
                if not self.store.heartbeat(job, owner, req["decisionDeadlineAt"]):
                    raise FleetStopped("Worker cancelled")
                await asyncio.wait([pending], timeout=min(0.2, remain))
            return pending.result()
        finally:
            if not pending.done():
                pending.cancel()
            await _kill_tree(proc)
            await asyncio.gather(pending, return_exceptions=True)

    async def _run(self, kind, request, job, owner):
        worker = {
            "id": request["attemptId"],
            "kind": kind,
            "attemptId": request["attemptId"],
        }
        usage = ZERO.copy() if kind == "local" else None
        status = "failed"
        try:
            reply = await self._worker(kind, request, job, owner)
            if not isinstance(reply, dict):
                raise ValueError
            if valid_usage(reply.get("usage")):
                usage = {k: reply["usage"][k] for k in ZERO}
            if now() >= request["deadlineAt"]:
                raise TimeoutError
            if reply.get("error") or not valid_usage(usage):
                raise ValueError
            if micros(usage["costUsd"]) > micros(request["budgetUsd"]):
                raise FleetStopped("Worker exceeded reservation")
            worker.update(verify(reply, request))
            status = "valid"
        except asyncio.CancelledError:
            status = "cancelled"
            raise
        except TimeoutError:
            status = "timeout"
        except FleetStopped:
            status = "stopped"
        except (
            ValueError,
            KeyError,
            TypeError,
            OSError,
            RuntimeError,
            BrokenPipeError,
        ):
            status = "invalid"
        finally:
            worker.update(status=status, respondedAt=now(), usage=usage)
            self.store.settle(request["attemptId"], worker, status, usage)
        return worker

    async def choose(self, seat, view, deadline_at=None):
        safe = await self.observe(seat, view)
        hand, suffix = safe["key"].rsplit("/", 1)
        job = self.store.enqueue(self.scope, seat, hand, int(suffix))
        start = now()
        deadline = min(
            start + self.timeout_ms,
            deadline_at or safe.get("deadline") or start + self.timeout_ms,
        )
        try:
            moves, fixed = decision_options(
                seat, safe, team_rules=self.mode in ("team-one", "team-two")
            )
        except (SnapshotError, KeyError, ValueError, IndexError, TypeError):
            self.store.pause(self.scope, seat, "game and harness disagree about moves")
            raise FleetStopped("Cannot verify legal moves") from None
        if not moves:
            raise FleetStopped("Seat has no decision")
        owner = uuid.uuid4().hex
        kinds = self.workers if len(moves) > 1 and fixed is None else ()
        share = self.decision // len(self.workers)
        while now() < deadline:
            state, value = self.store.claim(
                job,
                owner,
                deadline,
                kinds,
                share if kinds else 0,
                self.batch,
                self.game,
            )
            if state == "cached":
                if value["move"] not in moves:
                    self.store.pause(
                        self.scope, seat, "cached action conflicts with snapshot"
                    )
                    raise FleetStopped("Cached move is no longer legal")
                return {**value, "usage": ZERO.copy(), "reused": True}
            if state == "paused":
                raise FleetStopped("Budget exhausted; operator intervention required")
            if state == "backup":
                move = fixed[0] if fixed else moves[0]
                result = self._result(job, move, [], source="backup")
                with self.store.tx() as db:
                    if db.execute(
                        """UPDATE jobs SET state='ready',result=?
                           WHERE id=? AND state='backup'""",
                        (canonical(result), job),
                    ).rowcount:
                        return result
                continue
            if state == "owned":
                break
            await asyncio.sleep(0.05)
        else:
            raise FleetStopped("Decision deadline exceeded")
        if not kinds:
            if fixed:
                move, reason = fixed
                result = self._result(job, move, [], source="fixed", reason=reason)
            else:
                result = self._result(job, moves[0], [], source="gate")
            self.store.finish(job, owner, result)
            return result
        history = self.store.history(self.scope, seat, hand, int(suffix))
        attempt_ids, reserved = value
        # Reserve time to reap a slow sibling, verify surviving rankings and
        # transmit one move before the server advances the seat.
        fan_in_ms = min(1000, max(1, (deadline - now()) // 5))
        payload = dict(
            seat=seat,
            view=safe,
            history=history[:-1],
            evidence=public_events(history),
            deadlineAt=deadline - fan_in_ms,
            decisionDeadlineAt=deadline,
            budgetUsd=reserved / 1_000_000,
            legalMoves=moves,
        )
        tasks = [
            asyncio.create_task(
                self._run(kind, dict(payload, attemptId=aid), job, owner)
            )
            for kind, aid in zip(kinds, attempt_ids, strict=True)
        ]
        self.tasks.update(tasks)
        try:
            workers = await asyncio.gather(*tasks)
            good = [w for w in workers if w["status"] == "valid"]
            if not good:
                self.store.finish(job, owner, None)
                raise FleetStopped("No verified proposal")
            result = self._result(
                job,
                arbitrate(moves, good),
                workers,
                source="fleet",
            )
            self.store.finish(job, owner, result)
            return result
        finally:
            self.tasks.difference_update(tasks)

    @staticmethod
    def _result(job, move, workers, source, reason=None):
        usage = (
            {k: sum(w["usage"][k] for w in workers) for k in ZERO}
            if all(valid_usage(w["usage"]) for w in workers)
            else None
        )
        return {
            "actionId": job,
            "move": move,
            "workers": workers,
            "fallback": source == "backup",
            "usage": usage,
            "controller": {
                "source": source,
                "move": move,
                "evidence": list(
                    dict.fromkeys(e for w in workers for e in w.get("evidence", []))
                ),
                "justification": reason
                or {
                    "gate": "Only one legal move",
                    "backup": "Operator selected backup",
                    "fleet": "Sum of verified rankings; team heuristic resolves ties",
                }[source],
            },
        }

    def confirm(self, action_id, receipt):
        self.store.confirm(self.scope, action_id, receipt)

    def suspend(self, seat, reason):
        """Stop dispatch when transport evidence conflicts with the delivery log."""
        self.store.pause(self.scope, seat, reason)

    async def close(self):
        self.closed = True
        for task in tuple(self.tasks):
            task.cancel()
        await asyncio.gather(*tuple(self.tasks), return_exceptions=True)
        self.store.db.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("status")
    inspect = sub.add_parser(
        "inspect",
        help="show the gate, attempts, spending and operator decisions for one job",
    )
    inspect.add_argument("job")
    resolve = sub.add_parser("resolve")
    resolve.add_argument("job")
    resolve.add_argument(
        "action", choices=["resume", "retry", "backup", "pause", "stop", "cancel"]
    )
    args = parser.parse_args()
    store = Store(database_path())
    try:
        if args.command == "resolve":
            store.resolve(args.job, args.action)
        if args.command == "inspect":
            row = store.db.execute(
                "SELECT * FROM jobs WHERE id=?", (args.job,)
            ).fetchone()
            if not row:
                parser.error("Unknown job")
            output = dict(row)
            for field in ("result", "receipt"):
                if output[field]:
                    output[field] = json.loads(output[field])
            output["attempts"] = [
                dict(r)
                for r in store.db.execute(
                    """SELECT id,worker,status,pid,started,finished,
                              reserved AS reservedMicros,actual AS actualMicros
                       FROM attempts WHERE job=? ORDER BY started,id""",
                    (args.job,),
                )
            ]
            output["operatorActions"] = [
                dict(r)
                for r in store.db.execute(
                    "SELECT action,at FROM operator_log WHERE job=? ORDER BY rowid",
                    (args.job,),
                )
            ]
            print(json.dumps(output, indent=2))
            return
        limits = store.db.execute(
            "SELECT cap FROM limits WHERE name='batch'"
        ).fetchone()
        if limits:
            used = store.db.execute(
                "SELECT COALESCE(sum(COALESCE(actual,reserved)),0) FROM attempts"
            ).fetchone()[0]
            print(
                json.dumps(
                    {
                        "batchCapUsd": limits[0] / 1e6,
                        "availableUsd": max(0, limits[0] - used) / 1e6,
                    }
                )
            )
        for (
            r
        ) in store.db.execute("""SELECT j.id,j.seat,j.step,j.state,s.pause AS reason,
            count(a.id) AS attempts,coalesce(sum(a.actual),0)/1000000.0 AS confirmedUsd,
            coalesce(sum(CASE WHEN a.actual IS NULL THEN a.reserved
                              ELSE 0 END),0)/1000000.0 AS heldUsd
            FROM jobs j JOIN seats s ON s.scope=j.scope AND s.seat=j.seat
            LEFT JOIN attempts a ON a.job=j.id GROUP BY j.id
            ORDER BY j.rowid DESC LIMIT 30"""):
            print(json.dumps(dict(r)))
    finally:
        store.db.close()


if __name__ == "__main__":
    main()
