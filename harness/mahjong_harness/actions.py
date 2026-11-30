"""The list of legal actions, and the only way to build a message for the server.

See docs/agent-tools.zh.md, section 5, and CLAUDE.md, invariants 1 and 2:

- The agent chooses only an `id` from `legal_actions()`.
- `act()` is the only function that builds a message, and it accepts only an
  `id` from that list.
- 胡 (`win`) is in the list only when the server's snapshot has `win` in
  `options`.

The list comes straight from the snapshot's `options` and `legalDiscards`. Two
things are expanded by the harness, because the snapshot does not list them:
which tile a kong on my own turn uses, and which three tiles to exchange.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from mahjong_harness.state import SeatState, SnapshotError
from mahjong_harness.tiles import SUIT_NAMES, tile_name, tiles_text
from mahjong_harness.tools import exchange_options, kong_tiles


@dataclass(frozen=True)
class Action:
    """One legal action."""

    id: str  # valid only for one decision key, for example "a3"
    kind: str  # exchange, missing, discard, kong.concealed, kong.added,
    #            kong.exposed, pung, win, or pass
    label: str  # Chinese text for the prompt, for example "弃 五条"
    message: dict[str, Any]  # what to send to the server, without the key
    tile: int | None = None  # the tile this action is about, if any


@dataclass(frozen=True)
class LegalActions:
    """Every action this seat may take for one decision key."""

    key: str  # the server's decision key; every message must echo it
    situation: str  # exchange, missing, discard, discard.afterPung,
    #                 claim.discard, claim.addedKong, or none
    deadline: int | None  # Unix milliseconds
    actions: list[Action] = field(default_factory=list)


def _build(state: SeatState) -> tuple[str, list[tuple[str, str, dict, int | None]]]:
    """Return the situation and the actions as (kind, label, message, tile)."""
    game = state.game
    assert game is not None and state.me is not None
    options = game["options"]
    player = game["players"][state.me]
    found: list[tuple[str, str, dict, int | None]] = []
    if not options:
        return "none", found

    if "exchange" in options:
        for option in exchange_options(state):
            tiles = option["tiles"]
            label = "换出 " + tiles_text(tiles)
            found.append(
                ("exchange", label, {"action": "exchange", "tiles": tiles}, None)
            )
        return "exchange", found

    if "missing" in options:
        for choice in range(3):
            message = {"action": "missing", "missing": choice}
            found.append(("missing", "缺" + SUIT_NAMES[choice], message, None))
        return "missing", found

    if game["phase"] == "claim":
        tile = game["claim"]
        name = tile_name(tile)
        if "pass" in options:
            found.append(("pass", "过", {"action": "pass"}, None))
        if "pung" in options:
            found.append(("pung", "碰 " + name, {"action": "pung"}, tile))
        if "kong" in options:
            found.append(("kong.exposed", "直杠 " + name, {"action": "kong"}, tile))
        if "win" in options:
            found.append(("win", "胡 " + name, {"action": "win"}, tile))
        return "claim." + game["claimKind"], found

    # My own turn.
    if "discard" in options:
        for tile in sorted(set(game["legalDiscards"])):
            message = {"action": "discard", "tile": tile}
            found.append(("discard", "弃 " + tile_name(tile), message, tile))
    if "kong" in options:
        for tile, kind in kong_tiles(state):
            word = "暗杠 " if kind == "concealed" else "补杠 "
            message = {"action": "kong", "tile": tile}
            found.append(("kong." + kind, word + tile_name(tile), message, tile))
    if "win" in options:
        found.append(("win", "胡", {"action": "win"}, None))
    # After a pung the server gives no drawn tile and allows only a discard.
    after_pung = game["drawn"] is None and bool(player["melds"])
    return ("discard.afterPung" if after_pung else "discard"), found


def legal_actions(state: SeatState) -> LegalActions:
    """Return every legal action for the current snapshot.

    Raises `SnapshotError` if the expanded list does not cover exactly the
    action names in the snapshot's `options`. That would mean the harness and
    the server disagree about the rules, and the harness must not guess.
    """
    game = state.game
    if game is None:
        return LegalActions(key="", situation="none", deadline=None)
    situation, found = _build(state)
    names = {message["action"] for _, _, message, _ in found}
    if names != set(game["options"]):
        raise SnapshotError(
            f"legal actions {sorted(names)} do not match the server's options "
            f"{sorted(game['options'])}"
        )
    actions = [
        Action(id=f"a{index}", kind=kind, label=label, message=message, tile=tile)
        for index, (kind, label, message, tile) in enumerate(found)
    ]
    return LegalActions(
        key=game["key"],
        situation=situation,
        deadline=game.get("deadline"),
        actions=actions,
    )


def act(legal: LegalActions, action_id: str) -> dict[str, Any]:
    """Return the message for one legal action, with the decision key added.

    Raises `ValueError` for an `id` that is not in the list. No other code may
    build a message for the server.
    """
    for action in legal.actions:
        if action.id == action_id:
            return {**action.message, "key": legal.key}
    raise ValueError(f"{action_id!r} is not a legal action for key {legal.key!r}")
