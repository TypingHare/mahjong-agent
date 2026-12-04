"""The harness of one seat: from a server snapshot to one action message.

This is the entry point the adapter calls (docs/architecture.zh.md, section 5):

    message = await harness.on_state(state_frame)   # a dict to send, or None

The steps for each snapshot:

1. State tracking takes the snapshot (`SeatState.update`).
2. `legal_actions()` lists what this seat may do.
3. The gate catches the cases with no choice (nothing to do, or one action).
4. Otherwise the decider chooses. The decider is the LLM agents (milestone H3)
   or a baseline bot.
5. If the decider fails, the backup move is used and labeled as backup.
6. `act()` builds the message. The decision is written to the log.

Rules kept here (CLAUDE.md, "Invariants"): one decision and one message for
each decision key; a late answer for an old key is never sent; every message
comes from `act()`.
"""

from __future__ import annotations

import random
import time
from collections import Counter
from dataclasses import dataclass, field
from typing import Any, Protocol

from mahjong_harness.actions import LegalActions, act, legal_actions
from mahjong_harness.analysis import rank_actions
from mahjong_harness.bots import Bot
from mahjong_harness.decision_log import DecisionLog
from mahjong_harness.gate import BACKUP, NOTHING, SINGLE, gate
from mahjong_harness.run_control import RunControl
from mahjong_harness.state import SeatState
from mahjong_harness.tools import ledger_net


@dataclass(frozen=True)
class Choice:
    """What a decider returns: the `id` of a legal action, and notes for the log."""

    action_id: str
    detail: dict[str, Any] = field(default_factory=dict)
    # Set when the move did not come from the decider's own source: the
    # strength switch plays some steps itself (`strength.py`).
    source: str | None = None


class Decider(Protocol):
    """Chooses one action when there are two or more."""

    # Written to the decision log as `source`: "llm" or "bot".
    source: str
    # A short name for reports, such as "L1" or "LLM".
    name: str

    async def decide(self, state: SeatState, legal: LegalActions) -> Choice:
        """Return the chosen action. Raise any exception to fall back to backup."""
        ...


class BotDecider:
    """Lets a baseline bot play through the same path as the LLM agents."""

    source = "bot"

    def __init__(self, bot: Bot, rng: random.Random | None = None) -> None:
        self.bot = bot
        self.name = bot.name
        self.rng = rng or random.Random()

    async def decide(self, state: SeatState, legal: LegalActions) -> Choice:
        action = self.bot.choose(state, legal, self.rng)
        return Choice(action.id, {"bot": self.bot.name})


class Harness:
    """The decision system of one seat."""

    def __init__(
        self,
        decider: Decider,
        backup_policy: bool = True,
        log: DecisionLog | None = None,
        control: RunControl | None = None,
    ) -> None:
        self.decider = decider
        # True: play the backup move when the decider fails. False: send
        # nothing and let the server's timeout play (`BACKUP_POLICY`).
        self.backup_policy = backup_policy
        self.log = log
        # Money limits and the stop after repeated failures (may be shared by
        # several seats). Without it the LLM is always allowed.
        self.control = control
        self.state = SeatState()
        # Set to False to keep this seat from calling the LLM.
        self.llm_allowed = True
        # How many decisions each source made: gate, llm, bot, backup. Also
        # `server`: moves the server made for this seat when time ran out, and
        # `rejected`: messages the server refused.
        self.counts: Counter = Counter()
        # The decision this seat owes the server right now: its key and
        # whether an answer went out (see `_close_owed`).
        self._owed: dict[str, Any] | None = None
        # True until the first snapshot after the connection came back.
        self._reconnected = False
        self._hand: str | None = None
        self._decided: set[str] = set()
        self._last_record: dict[str, Any] | None = None
        # Numbers of the hand before, kept by username. Only this object uses
        # the names: to find where last hand's players sit now. They never
        # reach the state or a prompt.
        self._before: dict[str, Any] | None = None

    async def on_state(
        self, message: dict[str, Any], *, observe_only: bool = False
    ) -> dict[str, Any] | None:
        """Handle one `state` frame. Return the message to send, or None."""
        events = self.state.update(message)
        game = self.state.game
        self._close_owed(events)
        reconnected, self._reconnected = self._reconnected, False
        # The decider may have work beside the decisions (observer, plan).
        notify = getattr(self.decider, "on_snapshot", None)
        if game is None:
            if any(event["type"] == "finished" for event in events):
                self._remember_hand(message)
                self._finish_hand()
            if notify:
                notify(self.state, events)
            return None

        hand = game["key"].rsplit("/", 1)[0]
        if hand != self._hand:
            self._hand = hand
            self._decided = set()
            self._recall_hand(message)
            if self.log:
                room = (message.get("room") or {}).get("id", 0)
                self.log.start_hand(room, self.state.me or 0, game["version"])

        if notify:
            notify(self.state, events)
        # The offline tournament broadcasts the same public updates as the
        # arena, but requests simultaneous exchange/claim answers one at a time.
        if observe_only:
            return None
        legal = legal_actions(self.state)
        # Run control limits LLM seats only. A baseline bot costs nothing.
        limited = self.control is not None and self.decider.source == "llm"
        allowed = self.llm_allowed and (not limited or self.control.llm_allowed)
        verdict = gate(legal, allowed)
        if verdict == NOTHING:
            return None
        # One decision for each key. The server repeats a snapshot when
        # another seat connects, disconnects or answers the same claim.
        if legal.key in self._decided:
            return self._send_again(legal.key, reconnected)
        self._decided.add(legal.key)
        self._owed = {
            "key": legal.key,
            "seat": self.state.me,
            "situation": legal.situation,
            "answered": False,
        }

        started = time.perf_counter()
        record: dict[str, Any] = {
            "key": legal.key,
            "seat": self.state.me,
            "situation": legal.situation,
            "candidates": [
                {"id": a.id, "kind": a.kind, "label": a.label} for a in legal.actions
            ],
        }
        action_id: str | None = None
        # A step with a fixed rule is played by the code, with or without the LLM.
        rule = getattr(self.decider, "fixed_action", None)
        fixed = rule(self.state, legal) if rule and verdict != SINGLE else None
        if verdict == SINGLE:
            record.update(source="gate", reason="only one legal action")
            action_id = legal.actions[0].id
        elif fixed:
            action_id, reason = fixed
            record.update(source="gate", reason=reason)
        elif verdict == BACKUP:
            record.update(source="backup", reason="the LLM is turned off")
        else:
            try:
                choice = await self.decider.decide(self.state, legal)
                act(legal, choice.action_id)  # raises for an id not in the list
                source = choice.source or self.decider.source
                record.update(source=source, detail=choice.detail)
                action_id = choice.action_id
            except Exception as error:  # noqa: BLE001 - any failure means backup
                reason = f"{type(error).__name__}: {error}"
                record.update(source="backup", reason=reason)
                # What each agent returned before the failure, if known.
                if getattr(error, "detail", None):
                    record["detail"] = error.detail

        # While the decider worked, a newer snapshot may have arrived. An
        # answer for an old key must never be sent.
        now = self.state.game
        if now is None or now["key"] != legal.key:
            record.update(sent=None, stale=True)
            self._write(record, started)
            return None

        if action_id is None:
            if not self.backup_policy:
                record.update(sent=None, reason=record["reason"] + "; backup is off")
                self._write(record, started)
                return None
            # Backup: win when the server offers it, else the first action of
            # the internal ranking (which also puts a win first).
            ranked = rank_actions(self.state, legal)
            action_id = ranked[0].action.id
            record["internal"] = [
                {"id": r.action.id, "score": round(r.score, 3)} for r in ranked[:3]
            ]

        chosen = next(a for a in legal.actions if a.id == action_id)
        out = act(legal, action_id)
        record.update(chosen=action_id, sent=out, rejected=False)
        self._write(record, started)
        if self._owed and self._owed["key"] == legal.key:
            self._owed.update(answered=True, message=out)
        # A short note for later prompts, for example "passed a win".
        self.state.my_decisions.append(
            {
                "key": legal.key,
                "kind": chosen.kind,
                "tile": chosen.tile,
                "passed_win": chosen.kind != "win"
                and any(a.kind == "win" for a in legal.actions),
            }
        )
        return out

    def on_error(self, error: dict[str, Any]) -> None:
        """Record that the server refused the last message.

        The harness does not send again. It waits for the next snapshot.
        """
        self.counts["rejected"] += 1
        record = self._last_record
        if record is not None:
            record["rejected"] = True
            record["error"] = error.get("error")
            if self.log:
                self.log.save()
            if self._owed and self._owed["key"] == record["key"]:
                # A refused answer is never sent again.
                self._owed["refused"] = True
            if record.get("sent"):
                self._answer_lost(record)

    def on_unsent(self, key: str) -> None:
        """Record that an answer this harness returned was never sent.

        The connection calls this in two cases. The table moved on before the
        answer could go out (the connection may hold an answer back for a
        moment, see `pace_floor` in `arena.py`): then the server played. Or
        the connection was down: then the decision is still open, and the
        answer goes out again with the next snapshot of the same key.
        """
        record = self._last_record
        if record is not None and record.get("key") == key and record.get("sent"):
            record.update(sent=None, stale=True)
            if self.log:
                self.log.save()
            if self._owed and self._owed["key"] == key:
                self._owed["lost"] = True
            self._answer_lost(record)

    def on_reconnect(self) -> None:
        """The connection was lost and is back.

        An answer that was sent just before the connection broke may never
        have reached the server. The next snapshot shows it: when it still
        asks this seat for the same decision, the answer is sent again.
        """
        self._reconnected = True

    def _send_again(self, key: str, reconnected: bool) -> dict[str, Any] | None:
        """Return the answer for `key` once more if the first one was lost.

        Called for a repeated snapshot that still asks for a decision this
        harness has made. Normally the answer is on its way and nothing is
        sent. It is sent again only when it is known not to have gone out, or
        after a reconnect. No new decision is made and the LLM is not called.
        """
        owed = self._owed
        if owed is None or owed["key"] != key or owed.get("message") is None:
            return None
        if owed.get("refused") or not (owed.get("lost") or reconnected):
            return None
        # `resent`: the first copy went out but did not arrive. `sent_late`:
        # the first copy never left this machine.
        self.counts["sent_late" if owed.get("lost") else "resent"] += 1
        owed.update(answered=True, lost=False)
        record = self._last_record
        if record is not None and record.get("key") == key:
            record.update(sent=owed["message"], stale=False, resent=True)
            if self.log:
                self.log.save()
        return owed["message"]

    def _answer_lost(self, record: dict[str, Any]) -> None:
        """An answer that looked sent did not count: the server will play, or did."""
        if self._owed and self._owed["key"] == record["key"]:
            # The decision is still open. `_close_owed` reports it when the
            # server has played.
            self._owed["answered"] = False
        elif not record.get("served"):
            record["served"] = True
            self._served(record["key"], record["seat"], record["situation"], [])

    def _close_owed(self, events: list[dict[str, Any]]) -> None:
        """Notice a move that the server made for this seat.

        The server's engine waits until every seat that has something to
        decide has answered, or until the deadline. At the deadline it plays
        for the seats that are still waiting (`automatic()` in
        `game/lib/engine.js`). The decision key changes only then. So when the
        key moves on and no answer of this seat was accepted, the server
        played for it: a random discard, a pass, or its own choice of
        exchange tiles and missing suit.
        """
        owed = self._owed
        game = self.state.game
        if owed is None or (game is not None and game["key"] == owed["key"]):
            return
        self._owed = None
        if not owed["answered"]:
            self._served(owed["key"], owed["seat"], owed["situation"], events)

    def _served(
        self, key: str, seat: int | None, situation: str, events: list[dict[str, Any]]
    ) -> None:
        """Count and log one move that the server made for this seat."""
        self.counts["server"] += 1
        record: dict[str, Any] = {
            "key": key,
            "seat": seat,
            "situation": situation,
            "source": "server",
            "reason": "no accepted answer before the deadline: the server played",
            "sent": None,
        }
        # A discard is the one such move the seat can see in the events.
        for event in events:
            if event["type"] == "discard" and event.get("seat") == seat:
                record["played"] = {"kind": "discard", "tile": event["tile"]}
        if self.log:
            self.log.add(record)

    def _remember_hand(self, message: dict[str, Any]) -> None:
        """Keep the numbers of the finished hand, by username, for the next hand."""
        last = (message.get("room") or {}).get("last")
        if not last:
            return
        names = list(last.get("players", []))
        net = dict.fromkeys(names, 0)
        paid: dict[tuple[str, str], int] = {}
        for line in last.get("ledger", []):
            payer, receiver = line.get("from"), line.get("to")
            if payer in net and receiver in net:
                net[payer] -= line["amount"]
                net[receiver] += line["amount"]
                paid[(payer, receiver)] = (
                    paid.get((payer, receiver), 0) + line["amount"]
                )
        self._before = {"net": net, "paid": paid}

    def _recall_hand(self, message: dict[str, Any]) -> None:
        """Put last hand's numbers into the state, by today's seat numbers."""
        self.state.previous_hand = None
        if not self._before:
            return
        players = ((message.get("room") or {}).get("game") or {}).get("players", [])
        names = [player.get("name") for player in players]
        self.state.previous_hand = {
            "net": [self._before["net"].get(name) for name in names],
            "paid": [
                [self._before["paid"].get((a, b), 0) for b in names] for a in names
            ],
        }

    def _write(self, record: dict[str, Any], started: float) -> None:
        """Finish a decision record and put it into the log."""
        record["ms"] = round((time.perf_counter() - started) * 1000, 1)
        self.counts[record["source"]] += 1
        if self.control and self.decider.source == "llm":
            self.control.decision_done(record["source"], record.get("reason", ""))
        self._last_record = record
        if self.log:
            self.log.add(record)

    def _finish_hand(self) -> None:
        """Store the result of the hand in the log."""
        last = self.state.last
        self._hand = None
        if not self.log or not last:
            return
        self.log.finish_hand(
            {
                "end": last.get("endReason"),
                "scores": last.get("scores"),
                # Nominal points: full amounts, zero in total (decision D-16).
                "nominal": ledger_net(last.get("ledger", []), last.get("players", 0)),
                # Who paid whom and for what, by seat number. Every seat sees
                # this at the table. The diagnosis (`diagnosis.py`) reads it to
                # count, for example, how often this seat dealt into a win.
                "ledger": [
                    {
                        "type": line.get("type"),
                        "from": line.get("from"),
                        "to": line.get("to"),
                        "amount": line.get("amount"),
                        "reason": line.get("reason"),
                    }
                    for line in last.get("ledger", [])
                ],
            }
        )
