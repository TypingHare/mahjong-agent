"""The decision log: one JSON file for each hand of each seat.

See docs/architecture.zh.md, section 7.2. Files go into `.data/decisions/` in
the workspace, which git ignores. A file name has the server's form:
`YYYYMMDD-HHmmss_<room id>_<seat>.json`.

The log never holds a username or the API key. It does hold this seat's own
hand, so it must stay out of git and away from other players.
"""

from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any

DEFAULT_DIRECTORY = Path(".data") / "decisions"


class DecisionLog:
    """Collects the decisions of one seat and writes one file for each hand."""

    def __init__(self, directory: Path | str = DEFAULT_DIRECTORY) -> None:
        self.directory = Path(directory)
        self.path: Path | None = None
        self.hand: dict[str, Any] | None = None

    def start_hand(self, room: Any, seat: int, version: str) -> None:
        """Begin the file for a new hand."""
        stamp = time.strftime("%Y%m%d-%H%M%S")
        self.directory.mkdir(parents=True, exist_ok=True)
        self.path = self.directory / f"{stamp}_{room}_{seat}.json"
        # Two hands can start within one second, for example in a batch run.
        number = 2
        while self.path.exists():
            self.path = self.directory / f"{stamp}_{room}_{seat}_{number}.json"
            number += 1
        self.hand = {"room": room, "seat": seat, "version": version, "decisions": []}
        self._write()

    def add(self, record: dict[str, Any]) -> None:
        """Add one decision. The file is rewritten, so a crash loses nothing."""
        if self.hand is None:
            return
        self.hand["decisions"].append(record)
        self._write()

    def finish_hand(self, result: dict[str, Any]) -> None:
        """Store the result of the hand and close the file."""
        if self.hand is None:
            return
        self.hand["result"] = result
        self._write()
        self.hand = None

    def save(self) -> None:
        """Write the file again after a record was changed in place."""
        if self.hand is not None:
            self._write()

    def _write(self) -> None:
        """Write the whole hand: first to a side file, then swap it in."""
        assert self.path is not None and self.hand is not None
        side = self.path.with_suffix(".tmp")
        side.write_text(
            json.dumps(self.hand, ensure_ascii=False, indent=2), encoding="utf-8"
        )
        side.replace(self.path)
