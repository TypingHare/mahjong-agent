"""State tracking for one seat (docs/agent-tools.zh.md, section 3).

The server sends a full snapshot after every change. `SeatState` keeps the
latest one and compares it with the one before to work out what happened
(the server sends no event list).

Rules that this file keeps (see CLAUDE.md, "Invariants"):

- The state always equals the latest snapshot. Nothing here is updated from an
  action the harness sent.
- The state never holds a username. Names are replaced by seat numbers as soon
  as a snapshot arrives. A seat number is the index in the server's `players`
  list.
- The state never holds another seat's concealed tiles. If a snapshot ever
  contains them, `update()` raises `LeakError` and the seat must stop.

Field names inside `game` keep the server's spelling, for example
`game["legalDiscards"]`.
"""

from __future__ import annotations

import copy
from dataclasses import dataclass, field
from typing import Any

from mahjong_harness.tiles import COPIES, TILE_KINDS

# The rules version this harness was written and tested against.
RULES_VERSION = "sichuan-blood-battle-2"

# Rules versions the harness plays under. Version 3 has the same moves as
# version 2. Two things differ. The snapshot's `score` may go below zero, so
# the four scores add up to zero; the harness never used that `score` for wins
# and losses, it uses the ledger's `amount`, which is the same in both versions
# (CLAUDE.md, invariant 11). And another winner's hand stays face down until
# the hand ends (see `count_seen`). Version 3 has been on the team repository's
# main branch since 2026-11-30; a server that was not updated still plays
# version 2.
ACCEPTED_RULES_VERSIONS = (RULES_VERSION, "sichuan-blood-battle-3")

# Win events where the winning tile came from another player. The winner's
# revealed hand includes that tile, so it must not be counted a second time.
_CLAIMED_WIN_EVENTS = ("discard", "afterKong", "rob")


class SnapshotError(Exception):
    """A snapshot cannot be used. The harness must not act on it."""


class LeakError(SnapshotError):
    """A snapshot shows information this seat must not see."""


@dataclass
class OpponentNote:
    """One impression of an opponent. Only the observer agent writes these."""

    seat: int  # the opponent's seat number
    kind: str  # "flush", "triplets" or "other"
    suit: int | None  # the suit of a flush; None otherwise
    text: str  # the impression itself, at most 40 characters
    since: int  # event number when it was written
    by: str  # "observer", or "checklist" for the code fallback


@dataclass
class Plan:
    """My plan for this hand. Only the planning agent writes it."""

    text: str  # the plan itself, at most 40 characters
    target: str  # target pattern: "ordinary", "triplets", "pairs" or "pure"
    suit: int | None  # the suit of a "pure" plan; None otherwise
    since: int  # event number when it was written
    reviews: int  # how many times it was reviewed in this hand


def _hand_id(key: str) -> str:
    """Return the part of a decision key that names the hand."""
    return key.rsplit("/", 1)[0]


def _step(key: str) -> int:
    """Return the step number of a decision key. It grows by one for each action."""
    return int(key.rsplit("/", 1)[1])


def _seat_of(names: list[str], name: Any) -> int | None:
    """Return the seat number of a username, or None if it is not at the table."""
    return names.index(name) if name in names else None


def _clean_ledger(ledger: list[dict[str, Any]], names: list[str]) -> None:
    """Replace the usernames in ledger lines by seat numbers, in place."""
    for line in ledger:
        line["from"] = _seat_of(names, line.get("from"))
        line["to"] = _seat_of(names, line.get("to"))


def clean_game(game: dict[str, Any], viewer: str) -> tuple[dict[str, Any], int]:
    """Return a copy of `room.game` without usernames, and my seat number.

    Raises `LeakError` if another seat's hand is in the snapshot, and
    `SnapshotError` if the viewer is not one of the players.
    """
    game = copy.deepcopy(game)
    names = [player["name"] for player in game["players"]]
    if viewer not in names:
        raise SnapshotError("this account is not a player in the game")
    me = names.index(viewer)
    for seat, player in enumerate(game["players"]):
        if seat != me and player.get("hand") is not None:
            raise LeakError(f"the snapshot contains the hand of seat {seat}")
        del player["name"]
    _clean_ledger(game.get("ledger", []), names)
    return game, me


def clean_record(record: dict[str, Any]) -> dict[str, Any]:
    """Return a copy of a finished hand's record (`room.last`) without usernames."""
    record = copy.deepcopy(record)
    names = list(record.get("players", []))
    record["players"] = len(names)
    record["winners"] = [_seat_of(names, name) for name in record.get("winners", [])]
    for result in record.get("results", []):
        result.pop("name", None)
    _clean_ledger(record.get("ledger", []), names)
    return record


def count_seen(game: dict[str, Any], me: int) -> list[int]:
    """Return how many copies of each tile this seat can see.

    Counted: my hand, every river, every meld whose tile is shown, and what the
    server shows of other winners. See docs/agent-tools.zh.md, section 3.3.
    Rules version 2 shows a winner's whole hand at once. Version 3 keeps it face
    down until the hand ends and shows only the winning tile, so a winner's
    other tiles stay uncounted, like any opponent's hand. Another player's
    concealed kong is hidden too, so up to four more tiles can be missing from
    the count. That is a known limit.
    """
    seen = [0] * TILE_KINDS
    robbed: set[tuple[Any, int]] = set()
    for seat, player in enumerate(game["players"]):
        for tile in player.get("river", []):
            seen[tile] += 1
        for meld in player.get("melds", []):
            if meld.get("tile") is not None:
                seen[meld["tile"]] += meld["size"]
        win = player.get("win")
        if seat == me:
            for tile in player.get("hand") or []:
                seen[tile] += 1
        elif win:
            claimed = win.get("event") in _CLAIMED_WIN_EVENTS
            if win.get("hand") is not None:
                for tile in win["hand"]:
                    seen[tile] += 1
                # A claimed winning tile is in the discarder's river (or was a
                # robbed kong tile, counted below), not an extra copy.
                if claimed and win.get("tile") is not None:
                    seen[win["tile"]] -= 1
            elif not claimed and win.get("tile") is not None:
                # The hand is face down. A self-drawn winning tile is shown.
                seen[win["tile"]] += 1
        # A robbed kong tile left its owner's hand and is in no river or meld.
        # Several players can win on the same one, so count each one once.
        if win and win.get("event") == "rob" and win.get("tile") is not None:
            robbed.add((win.get("eventId"), win["tile"]))
    for _, tile in robbed:
        seen[tile] += 1
    # While the others answer an added kong, its fourth tile is on the table:
    # no longer in the hand, and not yet in the meld.
    if game.get("claimKind") == "addedKong" and game.get("claim") is not None:
        seen[game["claim"]] += 1
    return seen


@dataclass
class SeatState:
    """Everything one seat knows. Reset at the start of every hand."""

    # Facts: the latest `room.game`, without usernames. None between hands.
    game: dict[str, Any] | None = None
    # Facts: my seat number in `game["players"]`.
    me: int | None = None
    # Facts: what happened in this hand, in order. Each event has a number `n`.
    events: list[dict[str, Any]] = field(default_factory=list)
    # Calculations: seen and unseen copies of each of the 27 tiles.
    seen: list[int] = field(default_factory=lambda: [0] * TILE_KINDS)
    unseen: list[int] = field(default_factory=lambda: [COPIES] * TILE_KINDS)
    # Opponent notes: only the observer agent may write these.
    notes: list[OpponentNote] = field(default_factory=list)
    # My plan: only the planning agent may write it.
    plan: Plan | None = None
    # Facts: True if a snapshot was missed, so the event order has a hole.
    gap: bool = False
    # Calculations: my shanten number at each of my turns in this hand.
    shanten_log: list[int] = field(default_factory=list)
    # Facts: short records of my own decisions in this hand.
    my_decisions: list[dict[str, Any]] = field(default_factory=list)
    # Facts: the seat that drew a replacement tile after a kong and has not
    # discarded yet. Needed to tell 杠上花 and 杠上炮 from ordinary wins.
    replacement_seat: int | None = None
    # Facts: the record of the last finished hand, without usernames.
    last: dict[str, Any] | None = None
    # Facts: numbers from the hand before this one, by today's seat numbers.
    # The harness fills it at the start of a hand; it is not cleared with the
    # hand. Keys: "net" (nominal points of each seat, None for a new player)
    # and "paid" (paid[a][b] is what seat a paid seat b in total).
    previous_hand: dict[str, Any] | None = None

    def _reset_hand(self) -> None:
        """Clear everything that belongs to one hand."""
        self.events = []
        self.notes = []
        self.plan = None
        self.gap = False
        self.shanten_log = []
        self.my_decisions = []
        self.replacement_seat = None

    def _add(
        self, new: list[dict[str, Any]], event_type: str, /, **fields: Any
    ) -> None:
        """Append one event to the hand's event list and to `new`."""
        event = {"n": len(self.events) + 1, "type": event_type, **fields}
        self.events.append(event)
        new.append(event)

    def update(self, message: dict[str, Any]) -> list[dict[str, Any]]:
        """Take one `state` message from the server and return the new events.

        `message` is the whole frame: `{"type": "state", "name": ..., "room": ...}`.
        A repeated snapshot (same `key`) produces no events.
        """
        room = message.get("room")
        game = room.get("game") if room else None
        new: list[dict[str, Any]] = []

        if game is None:
            if self.game is not None:
                last = room.get("last") if room else None
                self.last = clean_record(last) if last else None
                if self.last:
                    self._final_events(self.game, self.last, new)
                self._add(new, "finished")
                self.game = None
            return new

        game, me = clean_game(game, message["name"])
        if game.get("version") not in ACCEPTED_RULES_VERSIONS:
            raise SnapshotError(
                f"unknown rules version {game.get('version')!r}; "
                f"this harness knows {', '.join(ACCEPTED_RULES_VERSIONS)}"
            )

        before = self.game
        if before is None or _hand_id(before["key"]) != _hand_id(game["key"]):
            self._reset_hand()
            # Joining a hand that is already under way: earlier events are unknown.
            self.gap = not _is_fresh(game)
        elif game["redeals"] > before["redeals"]:
            self._reset_hand()
            self._add(new, "redeal", redeals=game["redeals"])
        elif game["key"] != before["key"]:
            if _step(game["key"]) - _step(before["key"]) > 1:
                self.gap = True
            self._compare(before, game, me, new)

        self.game = game
        self.me = me
        self.seen = count_seen(game, me)
        self.unseen = [COPIES - n for n in self.seen]
        self.clean_notes()
        return new

    def clean_notes(self) -> None:
        """Delete opponent notes that the rules now contradict.

        Only the observer agent writes notes. The code may only delete: a
        "flush" note when that opponent has a meld in another suit, and every
        note about an opponent who has won.
        """
        if self.game is None:
            return
        kept = []
        for note in self.notes:
            player = self.game["players"][note.seat]
            if player.get("win"):
                continue
            off_suit = any(
                meld.get("tile") is not None and meld["tile"] // 9 != note.suit
                for meld in player["melds"]
            )
            if note.kind == "flush" and off_suit:
                continue
            kept.append(note)
        self.notes = kept

    def _compare(
        self,
        before: dict[str, Any],
        game: dict[str, Any],
        me: int,
        new: list[dict[str, Any]],
    ) -> None:
        """Work out the events between two snapshots of the same hand."""
        if before["phase"] == "exchange" and game["phase"] != "exchange":
            self._add(
                new, "exchanged", sent=game.get("sent"), received=game.get("received")
            )
        if before["phase"] in ("exchange", "missing") and game["phase"] in (
            "discard",
            "claim",
        ):
            missing = [player["missing"] for player in game["players"]]
            self._add(new, "missingRevealed", missing=missing)

        pairs = list(zip(before["players"], game["players"], strict=True))

        # Discards: a river that grew. A claimed tile leaves the river again,
        # so a river that shrank is handled by the meld events below.
        for seat, (old, now) in enumerate(pairs):
            for tile in now["river"][len(old["river"]) :]:
                after_kong = self.replacement_seat == seat
                self.replacement_seat = None
                self._add(new, "discard", seat=seat, tile=tile, afterKong=after_kong)

        # Melds: a pung that became a kong, or a new meld.
        for seat, (old, now) in enumerate(pairs):
            for index, meld in enumerate(now["melds"]):
                if index < len(old["melds"]):
                    if meld["size"] == 4 and old["melds"][index]["size"] == 3:
                        self.replacement_seat = seat
                        self._add(new, "addedKong", seat=seat, tile=meld.get("tile"))
                elif meld.get("concealed"):
                    self.replacement_seat = seat
                    self._add(new, "concealedKong", seat=seat, tile=meld.get("tile"))
                else:
                    kind = "kong" if meld["size"] == 4 else "pung"
                    if kind == "kong":
                        self.replacement_seat = seat
                    self._add(
                        new, kind, seat=seat, tile=meld.get("tile"), source=meld["from"]
                    )

        for seat, (old, now) in enumerate(pairs):
            if now.get("win") and not old.get("win"):
                self._add_win(new, seat, now["win"])
        self._add_payments(new, game["ledger"][len(before["ledger"]) :])

        if game["remaining"] < before["remaining"] and game["phase"] == "discard":
            seat = game["turn"]
            tile = game.get("drawn") if seat == me else None
            self._add(new, "draw", seat=seat, tile=tile)

    def _add_win(
        self, new: list[dict[str, Any]], seat: int, win: dict[str, Any]
    ) -> None:
        """Add the event for one player's win."""
        if self.replacement_seat == seat:
            self.replacement_seat = None
        self._add(
            new,
            "win",
            seat=seat,
            event=win.get("event"),
            pattern=win.get("pattern"),
            amount=win.get("amount"),
            tile=win.get("tile"),
            source=win.get("source"),
        )

    def _add_payments(
        self, new: list[dict[str, Any]], lines: list[dict[str, Any]]
    ) -> None:
        """Add one event for each new ledger line.

        The ledger's own `type` (win, kong, refund, pig, ready) is stored as
        `kind`, because `type` is the event's type.
        """
        for line in lines:
            self._add(
                new,
                "payment",
                kind=line["type"],
                payer=line["from"],
                receiver=line["to"],
                amount=line["amount"],
                debit=line.get("debit"),
                credit=line.get("credit"),
                reason=line.get("reason"),
                refundOf=line.get("refundOf"),
            )

    def _final_events(
        self,
        before: dict[str, Any],
        record: dict[str, Any],
        new: list[dict[str, Any]],
    ) -> None:
        """Add the wins and payments of the last step of a hand.

        The last step ends the hand, so there is no new `game` to compare
        with. The finished record has the wins and the full ledger. It has no
        rivers, so a last discard that nobody won on produces no event.
        """
        for seat, result in enumerate(record.get("results", [])):
            if seat >= len(before["players"]):
                break
            if result.get("win") and not before["players"][seat].get("win"):
                self._add_win(new, seat, result["win"])
        self._add_payments(new, record.get("ledger", [])[len(before["ledger"]) :])


def _is_fresh(game: dict[str, Any]) -> bool:
    """Return True if the snapshot is the very start of a hand."""
    return (
        game["phase"] == "exchange"
        and not game["ledger"]
        and all(not player["river"] for player in game["players"])
    )
