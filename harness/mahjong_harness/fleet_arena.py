"""Bridge one authenticated arena seat to the fleet, with a durable send journal."""

from __future__ import annotations

import asyncio
import hashlib
import json
import sqlite3
import time
from collections import Counter
from pathlib import Path
from urllib.request import Request, urlopen


def lookup_receipt(base, cookie, action_id):
    request = Request(
        f"{base}/auth/action-receipt/{action_id}", headers={"Cookie": cookie}
    )
    with urlopen(request, timeout=8) as reply:  # noqa: S310 - authenticated arena
        return json.load(reply)["receipt"]


class LiveFleetSeat:
    """The controller produces proposals; only this transport may send one.

    The journal is scoped by server/account. It stores the exact message before
    the socket write so a crash can only cause an idempotent resend. Receipts
    from the authenticated server are the sole proof of acceptance.
    """

    @classmethod
    def from_env(cls, mode, base, name, cookie):
        from mahjong_harness.fleet import FleetController, database_path

        namespace = "arena-" + hashlib.sha256(f"{base}/{name}".encode()).hexdigest()
        fleet = FleetController.from_env(mode, namespace=namespace)
        path = database_path()
        return cls(
            fleet,
            path.with_name(path.name + ".outbox"),
            fleet.scope,
            lambda action_id: lookup_receipt(base, cookie, action_id),
        )

    def __init__(self, fleet, path: Path, namespace: str, lookup):
        self.fleet = fleet
        self.lookup = lookup
        self.namespace = namespace
        path.parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(path)
        self.db.execute("""CREATE TABLE IF NOT EXISTS arena_outbox (
            namespace TEXT NOT NULL, action_id TEXT NOT NULL,
            decision_key TEXT NOT NULL, seat INTEGER NOT NULL, message TEXT NOT NULL,
            state TEXT NOT NULL, receipt TEXT,
            PRIMARY KEY(namespace, action_id), UNIQUE(namespace, decision_key, seat)
        )""")
        self.counts = Counter()
        self.current = None
        self.current_view = None
        self.active = set()
        self.sent = set()
        self.reconcile = True

    def on_reconnect(self):
        self.reconcile = True
        self.sent.clear()

    def on_unsent(self, key):
        self.sent.discard(key)

    def on_error(self, message):
        self.counts["rejected"] += 1
        # An unacknowledged action always needs server reconciliation before retry.
        self.reconcile = True

    def receipt(self, receipt):
        row = self.db.execute(
            "SELECT decision_key,seat FROM arena_outbox "
            "WHERE namespace=? AND action_id=?",
            (self.namespace, receipt["actionId"]),
        ).fetchone()
        if row is None:
            return
        if (
            receipt.get("status") != "accepted"
            or tuple(row) != (receipt.get("key"), receipt.get("seat"))
            or receipt.get("gameId") != row[0].split("/")[0]
        ):
            self.fleet.suspend(row[1], "server receipt conflicts with delivery journal")
            with self.db:
                self.db.execute(
                    "UPDATE arena_outbox SET state='conflict' "
                    "WHERE namespace=? AND action_id=?",
                    (self.namespace, receipt["actionId"]),
                )
            self.counts["receiptConflict"] += 1
            return
        # Confirm in the controller first: a crash can then replay the same receipt.
        self.fleet.confirm(receipt["actionId"], receipt)
        with self.db:
            self.db.execute(
                "UPDATE arena_outbox SET state='accepted',receipt=? "
                "WHERE namespace=? AND action_id=?",
                (json.dumps(receipt), self.namespace, receipt["actionId"]),
            )

    async def prepare(self, state):
        """Reconcile outstanding deliveries before considering the first snapshot."""
        game = (state.get("room") or {}).get("game")
        seat = next(
            (
                i
                for i, p in enumerate((game or {}).get("players", []))
                if p.get("name") == state["name"]
            ),
            None,
        )
        self.current = (game["key"], seat) if game and seat is not None else None
        self.current_view = game
        if not self.reconcile:
            return
        rows = self.db.execute(
            "SELECT action_id,decision_key,seat FROM arena_outbox "
            "WHERE namespace=? AND state='pending'",
            (self.namespace,),
        ).fetchall()
        for action_id, key, who in rows:
            receipt = await asyncio.to_thread(self.lookup, action_id)
            if receipt is not None:
                self.receipt(receipt)
            elif (key, who) != self.current or not game.get("options"):
                with self.db:
                    self.db.execute(
                        "UPDATE arena_outbox SET state='expired' "
                        "WHERE namespace=? AND action_id=?",
                        (self.namespace, action_id),
                    )
            else:
                self.sent.discard(key)
        self.reconcile = False

    async def on_state(self, state):
        from mahjong_harness.fleet import FleetStopped

        game = (state.get("room") or {}).get("game")
        if not game or self.current is None or self.current[0] != game["key"]:
            return None
        key, seat = self.current
        try:
            await self.fleet.observe(seat, game)
        except FleetStopped:
            self.counts["stopped"] += 1
            return None
        if not game["options"] or key in self.active or key in self.sent:
            return None
        self.active.add(key)
        try:
            row = self.db.execute(
                "SELECT state,message FROM arena_outbox "
                "WHERE namespace=? AND decision_key=? AND seat=?",
                (self.namespace, key, seat),
            ).fetchone()
            if row:
                if row[0] != "pending":
                    return None
                message = json.loads(row[1])
                self.counts["resent"] += 1
            else:
                # The socket may remain quiet while a person resolves the
                # decision from the operator CLI. The controller owns retry
                # authorization; polling a paused job starts no paid workers.
                deadline = game.get("deadline")
                while self.current == (key, seat) and self.current_view.get("options"):
                    try:
                        result = await self.fleet.choose(
                            seat, self.current_view, deadline_at=deadline
                        )
                        break
                    except FleetStopped:
                        self.counts["stopped"] += 1
                        left = (deadline or 0) / 1000 - time.time()
                        if left <= 0:
                            return None
                        await asyncio.sleep(min(0.5, left))
                else:
                    return None
                if self.current != (key, seat) or not self.current_view.get("options"):
                    return None
                message = {**result["move"], "key": key, "actionId": result["actionId"]}
                with self.db:
                    self.db.execute(
                        "INSERT INTO arena_outbox VALUES(?,?,?,?,?,'pending',NULL)",
                        (
                            self.namespace,
                            result["actionId"],
                            key,
                            seat,
                            json.dumps(message),
                        ),
                    )
                self.counts[result["controller"]["source"]] += 1
            self.sent.add(key)
            return message
        finally:
            self.active.discard(key)

    async def close(self):
        try:
            await self.fleet.close()
        finally:
            self.db.close()
