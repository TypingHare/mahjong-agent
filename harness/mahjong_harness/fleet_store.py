"""Durable decision queue, attempt leases and operator audit for the Mahjong fleet."""

import json
import math
import sqlite3
import time
import uuid
from contextlib import contextmanager
from pathlib import Path

from mahjong_harness.fleet_protocol import canonical, choices, valid_usage


class FleetStopped(RuntimeError):
    """No current, authorized move can be submitted."""


def now():
    return int(time.time() * 1000)


def micros(usd):
    return math.ceil(usd * 1_000_000)


class Store:
    def __init__(self, path):
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(path, isolation_level=None, timeout=10)
        self.db.row_factory = sqlite3.Row
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS views (
                scope TEXT, seat INTEGER, hand TEXT, step INTEGER, view TEXT,
                PRIMARY KEY(scope,seat,hand,step));
            CREATE TABLE IF NOT EXISTS seats (
                scope TEXT, seat INTEGER, hand TEXT, step INTEGER,
                failures INTEGER DEFAULT 0,
                pause TEXT, PRIMARY KEY(scope,seat));
            CREATE TABLE IF NOT EXISTS jobs (
                id TEXT PRIMARY KEY, scope TEXT, seat INTEGER, hand TEXT, step INTEGER,
                state TEXT, owner TEXT, expires INTEGER, result TEXT, receipt TEXT,
                UNIQUE(scope,seat,hand,step));
            CREATE TABLE IF NOT EXISTS attempts (
                id TEXT PRIMARY KEY, job TEXT, worker TEXT, owner TEXT, status TEXT,
                reserved INTEGER, actual INTEGER, usage TEXT, pid INTEGER,
                started INTEGER, finished INTEGER, detail TEXT);
            CREATE INDEX IF NOT EXISTS by_job ON attempts(job);
            CREATE TABLE IF NOT EXISTS operator_log (
                job TEXT, action TEXT, at INTEGER);
            CREATE TABLE IF NOT EXISTS limits (name TEXT PRIMARY KEY, cap INTEGER);
            CREATE TABLE IF NOT EXISTS scope_info (
                scope TEXT PRIMARY KEY, mode TEXT, namespace TEXT);
        """)

    @contextmanager
    def tx(self):
        self.db.execute("BEGIN IMMEDIATE")
        try:
            yield self.db
        except BaseException:
            self.db.rollback()
            raise
        else:
            self.db.commit()

    def observe(self, scope, seat, view):
        hand, suffix = view["key"].rsplit("/", 1)
        step = int(suffix)
        with self.tx() as db:
            prev = db.execute(
                "SELECT * FROM seats WHERE scope=? AND seat=?", (scope, seat)
            ).fetchone()
            if prev and prev["hand"] != hand:
                if db.execute(
                    "SELECT 1 FROM views WHERE scope=? AND seat=? AND hand=?",
                    (scope, seat, hand),
                ).fetchone():
                    raise FleetStopped("Already finished hand")
            if prev and prev["hand"] == hand and step < prev["step"]:
                raise FleetStopped("Out-of-order decision")
            db.execute(
                """INSERT INTO seats(scope,seat,hand,step) VALUES(?,?,?,?)
                ON CONFLICT(scope,seat) DO UPDATE
                SET hand=excluded.hand,step=excluded.step""",
                (scope, seat, hand, step),
            )
            db.execute(
                """INSERT INTO views VALUES(?,?,?,?,?) ON CONFLICT DO UPDATE
                   SET view=excluded.view""",
                (scope, seat, hand, step, canonical(view)),
            )
            db.execute(
                """UPDATE jobs SET state='stale',owner=NULL WHERE scope=? AND seat=?
                   AND (hand<>? OR step<>?)
                   AND state IN ('queued','running','failed','backup')""",
                (scope, seat, hand, step),
            )
        return hand, step

    def history(self, scope, seat, hand, step):
        rows = self.db.execute(
            """SELECT view FROM views WHERE scope=? AND seat=?
               AND hand=? AND step<=? ORDER BY step""",
            (scope, seat, hand, step),
        )
        return [json.loads(r[0]) for r in rows]

    def pause(self, scope, seat, reason):
        with self.tx() as db:
            db.execute(
                """INSERT INTO seats(scope,seat,hand,step,pause)
                       VALUES(?,?,'incident',-1,?)
                       ON CONFLICT(scope,seat) DO UPDATE SET pause=excluded.pause""",
                (scope, seat, reason),
            )
            db.execute(
                """INSERT OR IGNORE INTO jobs(id,scope,seat,hand,step,state)
                       SELECT ?,scope,seat,hand,step,'paused' FROM seats
                       WHERE scope=? AND seat=?""",
                (uuid.uuid4().hex, scope, seat),
            )
            db.execute(
                """UPDATE jobs SET state='paused',owner=NULL
                   WHERE scope=? AND seat=? AND state IN ('running','queued')""",
                (scope, seat),
            )

    def enqueue(self, scope, seat, hand, step):
        with self.tx() as db:
            current = db.execute(
                "SELECT * FROM seats WHERE scope=? AND seat=?", (scope, seat)
            ).fetchone()
            if current["hand"] != hand or current["step"] != step:
                raise FleetStopped("Superseded decision")
            db.execute(
                """INSERT OR IGNORE INTO jobs(id,scope,seat,hand,step,state)
                   VALUES(?,?,?,?,?,'queued')""",
                (uuid.uuid4().hex, scope, seat, hand, step),
            )
            row = db.execute(
                "SELECT * FROM jobs WHERE scope=? AND seat=? AND hand=? AND step=?",
                (scope, seat, hand, step),
            ).fetchone()
            return row["id"]

    def claim(self, job, owner, deadline, workers, reserve, batch, game):
        """Reserve both workers atomically before either starts."""
        with self.tx() as db:
            row = db.execute("SELECT * FROM jobs WHERE id=?", (job,)).fetchone()
            seat = db.execute(
                "SELECT * FROM seats WHERE scope=? AND seat=?",
                (row["scope"], row["seat"]),
            ).fetchone()
            if seat["hand"] != row["hand"] or seat["step"] != row["step"]:
                raise FleetStopped("Decision has expired")
            if seat["pause"]:
                raise FleetStopped(seat["pause"])
            if row["state"] in ("ready", "accepted"):
                return "cached", json.loads(row["result"])
            if row["state"] == "backup":
                return "backup", None
            # Expired leases keep their reservations: a lost worker may have billed.
            db.execute(
                """UPDATE attempts SET status='interrupted',finished=?
                   WHERE status='running' AND job IN
                   (SELECT id FROM jobs WHERE expires<=? OR state<>'running')""",
                (now(), now()),
            )
            if row["state"] == "running" and row["expires"] > now():
                return "wait", None
            if row["state"] not in ("queued", "running"):
                raise FleetStopped("Decision is " + row["state"])
            n = len(workers)
            busy = db.execute(
                """SELECT count(*) FROM attempts a JOIN jobs j ON j.id=a.job
                              WHERE j.hand=? AND a.status='running'""",
                (row["hand"],),
            ).fetchone()[0]
            if busy + n > 6:
                return "wait", None
            if reserve:
                for key, limit in (("batch", batch), ("game/" + row["hand"], game)):
                    db.execute("INSERT OR IGNORE INTO limits VALUES(?,?)", (key, limit))
                    if (
                        db.execute(
                            "SELECT cap FROM limits WHERE name=?", (key,)
                        ).fetchone()[0]
                        != limit
                    ):
                        raise FleetStopped("Budget changed within a ledger")
                sql = """SELECT COALESCE(sum(COALESCE(actual,reserved)),0)
                         FROM attempts a JOIN jobs j ON j.id=a.job"""
                used = db.execute(sql).fetchone()[0]
                game_used = db.execute(
                    sql + " WHERE j.hand=?", (row["hand"],)
                ).fetchone()[0]
                prior = db.execute(sql + " WHERE j.id=?", (job,)).fetchone()[0]
                reserve = min(
                    reserve,
                    (n * reserve - prior) // n,
                    (batch - used) // n,
                    (game - game_used) // n,
                )
                if reserve <= 0:
                    db.execute(
                        """UPDATE seats SET pause='budget exhausted'
                           WHERE scope=? AND seat=?""",
                        (row["scope"], row["seat"]),
                    )
                    db.execute(
                        "UPDATE jobs SET state='paused',owner=NULL WHERE id=?", (job,)
                    )
                    return "paused", None
            db.execute(
                "UPDATE jobs SET state='running',owner=?,expires=? WHERE id=?",
                (owner, min(deadline, now() + 5000), job),
            )
            ids = []
            for worker in workers:
                token = uuid.uuid4().hex
                db.execute(
                    """INSERT INTO attempts(id,job,worker,owner,status,reserved,started)
                           VALUES(?,?,?,?,'running',?,?)""",
                    (token, job, worker, owner, reserve, now()),
                )
                ids.append(token)
            return "owned", (ids, reserve)

    def heartbeat(self, job, owner, deadline):
        return (
            self.db.execute(
                """UPDATE jobs SET expires=? WHERE id=? AND owner=?
                   AND state='running' AND expires>?""",
                (min(deadline, now() + 5000), job, owner, now()),
            ).rowcount
            == 1
        )

    def settle(self, attempt, worker, status, usage):
        known = valid_usage(usage)
        with self.tx() as db:
            active = db.execute(
                """SELECT 1 FROM attempts a JOIN jobs j ON a.job=j.id
                WHERE a.id=? AND j.state='running' AND j.owner=a.owner""",
                (attempt,),
            ).fetchone()
            if not active:
                status = worker["status"] = "cancelled"
            db.execute(
                """UPDATE attempts SET status=?,actual=?,usage=?,finished=?,detail=?
                   WHERE id=?""",
                (
                    status,
                    micros(usage["costUsd"]) if known else None,
                    canonical(usage) if known else None,
                    now(),
                    canonical(worker),
                    attempt,
                ),
            )

    def finish(self, job, owner, result):
        with self.tx() as db:
            row = db.execute("SELECT * FROM jobs WHERE id=?", (job,)).fetchone()
            if (
                row["owner"] != owner
                or row["state"] != "running"
                or (result and row["expires"] < now())
            ):
                raise FleetStopped("Attempt cancelled or superseded")
            if result:
                latest = db.execute(
                    """SELECT view FROM views
                       WHERE scope=? AND seat=? AND hand=? AND step=?""",
                    (row["scope"], row["seat"], row["hand"], row["step"]),
                ).fetchone()
                if not latest or result["move"] not in choices(
                    row["seat"], json.loads(latest["view"]), ranked=False
                ):
                    raise FleetStopped("Move no longer offered by the game")
                db.execute(
                    "UPDATE jobs SET state='ready',result=?,owner=NULL WHERE id=?",
                    (canonical(result), job),
                )
                db.execute(
                    "UPDATE seats SET failures=0 WHERE scope=? AND seat=?",
                    (row["scope"], row["seat"]),
                )
            else:
                db.execute(
                    "UPDATE jobs SET state='failed',owner=NULL WHERE id=?", (job,)
                )
                db.execute(
                    """UPDATE seats SET failures=failures+1,
                       pause=CASE WHEN failures>=1
                                  THEN 'two consecutive failed decisions'
                                  ELSE pause END
                       WHERE scope=? AND seat=?""",
                    (row["scope"], row["seat"]),
                )

    def resolve(self, job, action):
        if action not in ("resume", "retry", "backup", "pause", "stop", "cancel"):
            raise ValueError("Unknown operator action")
        with self.tx() as db:
            row = db.execute("SELECT * FROM jobs WHERE id=?", (job,)).fetchone()
            if not row:
                raise ValueError("Unknown job")
            current = db.execute(
                "SELECT hand,step FROM seats WHERE scope=? AND seat=?",
                (row["scope"], row["seat"]),
            ).fetchone()
            if tuple(current) != (row["hand"], row["step"]):
                raise ValueError("This operator action requires the current decision")
            if action in ("retry", "backup") and row["state"] in ("ready", "accepted"):
                raise ValueError("This decision already has a move")
            state = {
                "resume": "queued",
                "retry": "queued",
                "backup": "backup",
                "pause": "paused",
                "stop": "stopped",
                "cancel": "cancelled",
            }[action]
            if row["state"] not in ("ready", "accepted"):
                db.execute(
                    "UPDATE jobs SET state=?,owner=NULL WHERE id=?", (state, job)
                )
            if action != "cancel":
                db.execute(
                    "UPDATE seats SET failures=0,pause=? WHERE scope=? AND seat=?",
                    (
                        state if action in ("pause", "stop") else None,
                        row["scope"],
                        row["seat"],
                    ),
                )
            db.execute("INSERT INTO operator_log VALUES(?,?,?)", (job, action, now()))

    def confirm(self, scope, job, receipt):
        with self.tx() as db:
            row = db.execute(
                "SELECT * FROM jobs WHERE scope=? AND id=?", (scope, job)
            ).fetchone()
            if (
                not row
                or row["state"] not in ("ready", "accepted")
                or receipt.get("actionId") != job
                or receipt.get("status") != "accepted"
                or receipt.get("seat") != row["seat"]
                or receipt.get("gameId") != row["hand"]
                or receipt.get("key") != f"{row['hand']}/{row['step']}"
            ):
                raise ValueError("Receipt does not match the decision")
            db.execute(
                "UPDATE jobs SET state='accepted',receipt=? WHERE id=?",
                (canonical(receipt), job),
            )
