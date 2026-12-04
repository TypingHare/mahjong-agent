"""Run the server's real rules engine on this machine, without the web server.

`EngineBridge` starts `engine_bridge.mjs` under Node.js. That script loads
`game/lib/engine.js` from the team repository and answers one JSON command on
each line. The local match runner and the tests use it.

It needs:

- Node.js on the PATH.
- The team repository's `game/` directory. Set the environment variable
  `MAHJONG_GAME_DIR` to its path. Without the variable, two places are tried:
  `../game` (this workspace sits inside the team repository) and
  `../mahjong-agent/game` (the team repository is cloned next to this folder).
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path
from typing import Any

BRIDGE_SCRIPT = Path(__file__).with_name("engine_bridge.mjs")
# mahjong_harness/local_engine.py -> the workspace root is one level up.
WORKSPACE_ROOT = Path(__file__).resolve().parents[1]


def find_game_dir() -> Path | None:
    """Return the team repository's `game/` directory, or None if it is not there."""
    configured = os.environ.get("MAHJONG_GAME_DIR")
    if configured:
        places = [Path(configured)]
    else:
        parent = WORKSPACE_ROOT.parent
        places = [parent / "game", parent / "mahjong-agent" / "game"]
    for path in places:
        if (path / "lib" / "engine.js").is_file():
            return path
    return None


def missing_requirement() -> str | None:
    """Return why the engine cannot run here, or None when it can."""
    if shutil.which("node") is None:
        return "Node.js is not installed"
    if find_game_dir() is None:
        return "the server code was not found; set MAHJONG_GAME_DIR to <team repo>/game"
    return None


class EngineBridge:
    """A running copy of the server's engine. Use it in a `with` block."""

    def __init__(self) -> None:
        reason = missing_requirement()
        if reason:
            raise RuntimeError(f"cannot start the engine: {reason}")
        directory = find_game_dir()
        assert directory is not None
        self.process = subprocess.Popen(
            ["node", str(BRIDGE_SCRIPT), str(directory / "lib" / "engine.js")],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
        )

    def __enter__(self) -> EngineBridge:
        return self

    def __exit__(self, *_: object) -> None:
        self.process.kill()
        self.process.wait()

    def send(self, command: dict[str, Any]) -> dict[str, Any]:
        """Send one command and return the engine's reply.

        Commands: `deal` (names, dealer), `act` (seat, message), and `probe`
        (seat, message), which tries an action on a copy of the game.
        """
        assert self.process.stdin and self.process.stdout
        self.process.stdin.write(json.dumps(command) + "\n")
        self.process.stdin.flush()
        return json.loads(self.process.stdout.readline())
