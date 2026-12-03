"""An AI seat that the game server starts for a room.

The owner of a room adds an AI player on the web page. The game server then
starts one process for that seat (`tools/room_agent.py`) and gives it a session
of its own. This module holds what such a seat needs on top of `ArenaClient`:

- `RoomSeat`: plays until the server stops the process, moves the strength
  tier between hands (decisions D-40 and D-45), and knows which other seats are AI
  players, so that the agents do not keep each other talking.
- `DailyBudget`: one money limit for all room agents on this machine. The
  budgets in `.env` are counted for each process, and every seat is a process
  of its own, so those alone would not limit a public server.
- `people_ranks`: the places, in one hand, of the seats that are not AI
  players.

Which seats are AI players comes from the room's `ai` field (a name for each
AI player). The names are used here only to tell seats apart. They never reach
the harness state or a prompt (invariant 4).
"""

from __future__ import annotations

import json
from collections.abc import Callable
from datetime import date
from pathlib import Path
from typing import Any

from mahjong_harness.arena import ArenaClient
from mahjong_harness.run_control import RunControl
from mahjong_harness.strength import AdaptiveStrength, StrengthDecider, hand_ranks

# Why the LLM is off when the day's money is spent. `RunControl.stopped` holds
# this text, and the seat turns the LLM on again only if it reads the same.
DAILY_BUDGET_REASON = "the daily budget of the room agents is used up"
# A room seat has no number of hands to play: it stays until it is stopped.
NO_LIMIT = 10**9


def people_ranks(last: dict[str, Any] | None, ai_names: set[str]) -> list[float]:
    """Return the places in one finished hand of the seats that are people.

    `last` is the hand's record from the server: `players` holds the names in
    seat order and `scores` the score of each for this hand. A place is 1 for
    the most points and 4 for the fewest, among all four seats; seats with the
    same score share the mean of their places. A record that is not complete
    gives an empty list.
    """
    if not last:
        return []
    players, scores = last.get("players", []), last.get("scores", [])
    if len(players) != len(scores) or not all(
        isinstance(score, (int, float)) for score in scores
    ):
        return []
    places = hand_ranks([float(score) for score in scores])
    return [
        place
        for name, place in zip(players, places, strict=True)
        if name not in ai_names
    ]


class DailyBudget:
    """Adds up what all room agents on this machine spent today.

    Every process writes its own small file into the folder of the day, and
    the total is the sum of the files. No file is shared for writing, so no
    lock is needed.
    """

    def __init__(
        self,
        folder: Path,
        limit_usd: float,
        key: str,
        today: Callable[[], str] = lambda: date.today().isoformat(),
    ) -> None:
        if limit_usd < 0:
            raise ValueError("the daily budget must not be negative")
        self.folder = folder
        self.limit_usd = limit_usd
        # Names this process's file; must differ between processes.
        self.key = key
        self.today = today
        # The day the numbers below belong to, and what this process had
        # spent in total when that day began.
        self._day = today()
        self._start = 0.0
        self._last = 0.0

    def record(self, spent_so_far: float) -> None:
        """Write what this process spent today. `spent_so_far` never shrinks."""
        day = self.today()
        if day != self._day:
            # Past midnight: what was spent until now belongs to yesterday.
            self._day, self._start = day, self._last
        self._last = spent_so_far
        folder = self.folder / day
        folder.mkdir(parents=True, exist_ok=True)
        path = folder / f"{self.key}.json"
        path.write_text(json.dumps({"usd": round(spent_so_far - self._start, 6)}))

    def total(self) -> float:
        """Return what all processes spent today."""
        total = 0.0
        for path in (self.folder / self.today()).glob("*.json"):
            try:
                total += float(json.loads(path.read_text())["usd"])
            except (OSError, ValueError, KeyError, TypeError):
                # Another process is writing this file right now: skip it.
                continue
        return total

    @property
    def used_up(self) -> bool:
        return self.total() >= self.limit_usd


class RoomSeat(ArenaClient):
    """One AI seat in a room with people. Stays until the process is stopped."""

    def __init__(
        self,
        *args: Any,
        switch: StrengthDecider | None = None,
        adaptive: AdaptiveStrength | None = None,
        control: RunControl | None = None,
        budget: DailyBudget | None = None,
        **kwargs: Any,
    ) -> None:
        kwargs.setdefault("hands", NO_LIMIT)
        super().__init__(*args, **kwargs)
        # The strength switch around the decider and the controller that
        # moves its tier. Both None: the tier is fixed.
        self.switch = switch
        self.adaptive = adaptive
        # The money limits of this process, and the limit shared with the
        # other room agents. Both None for a seat that costs nothing.
        self.control = control
        self.budget = budget
        # The names of the AI players in the room, from the newest snapshot.
        self.ai_names: set[str] = set()
        self._check_budget()

    def before_state(self, state: dict[str, Any]) -> None:
        room = state.get("room") or {}
        self.ai_names = set(room.get("ai") or {})
        if self.talk:
            # Agents answer people, not each other.
            self.talk.peers = self.ai_names - {self.name}

    def after_hand(self, room: dict[str, Any] | None) -> None:
        if self.adaptive and self.switch:
            before = self.switch.tier
            ranks = people_ranks((room or {}).get("last"), self.ai_names)
            tier = self.adaptive.after_hand(ranks)
            if tier != before:
                self.switch.set_tier(tier)
                self.report(f"{self.name}: strength {before} -> {tier}")
        self._check_budget()

    def _check_budget(self) -> None:
        """Record the spending; turn the LLM off or on by the day's total."""
        if not (self.control and self.budget):
            return
        self.budget.record(self.control.batch_spent)
        if self.budget.used_up:
            if not self.control.stopped:
                self.control.stop(DAILY_BUDGET_REASON)
        elif self.control.stopped == DAILY_BUDGET_REASON:
            # A new day began.
            self.control.resume()
