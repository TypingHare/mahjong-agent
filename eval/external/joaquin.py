"""Seat-visible JSONL bridge to JiaQing-Joaquin's actual BaselineAI.choose."""

from collections import Counter
from itertools import combinations
import json
import sys
from types import SimpleNamespace
from sources import source_root

sys.path.insert(0, str(source_root("joaquin") / "src"))
from sichuan_mahjong.baseline import BaselineAI
from sichuan_mahjong.game import ActKind as K, Action


def tile_id(tile):
    """Swap bamboo and dots; the same mapping converts IDs in both directions."""
    return (0, 2, 1)[tile // 9] * 9 + tile % 9 if tile is not None else None


def choose(policy, view, seat):
    own = view["players"][seat]
    tiles = sorted(map(tile_id, own["hand"]))
    counts = Counter(tiles)
    players = []
    for index, row in enumerate(view["players"]):
        melds = [
            SimpleNamespace(size=m["size"], tile=tile_id(m.get("tile")))
            for m in row["melds"]
        ]
        players.append(
            SimpleNamespace(
                hand=[counts[t] for t in range(27)] if index == seat else None,
                melds=melds,
                discards=list(map(tile_id, row["river"])),
            )
        )
    actions = {}
    for option in view["options"]:
        if option == "exchange":
            for group in sorted(set(combinations(tiles, 3))):
                if group[0] // 9 == group[-1] // 9:
                    actions[Action(K.SWAP_THREE, tiles=group)] = dict(
                        action=option, tiles=list(map(tile_id, group))
                    )
        elif option == "missing":
            for suit in range(3):
                actions[Action(K.CHOOSE_MISSING, suit=suit)] = dict(
                    action=option, missing=(0, 2, 1)[suit]
                )
        elif option == "discard":
            # This policy normally receives only missing-suit discards while it holds any.
            available = sorted(set(view["legalDiscards"]))
            clearing = [t for t in available if t // 9 == own["missing"]]
            for tile in sorted(map(tile_id, clearing or available)):
                actions[Action(K.DISCARD, tile=tile)] = dict(
                    action=option, tile=tile_id(tile)
                )
        elif option == "win":
            actions[Action(K.HU_DISCARD if view["phase"] == "claim" else K.HU_SELF)] = (
                dict(action=option)
            )
        elif option in ("pung", "pass") or (
            option == "kong" and view["phase"] == "claim"
        ):
            kind = {"pung": K.PENG, "pass": K.PASS, "kong": K.MINGGANG}[option]
            actions[
                Action(
                    kind, tile=tile_id(view.get("claim")) if option != "pass" else None
                )
            ] = dict(action=option)
        elif option == "kong":
            for tile, count in sorted(counts.items()):
                arena_tile = tile_id(tile)
                if arena_tile // 9 == own["missing"]:
                    continue
                added = any(
                    m["size"] == 3 and m["tile"] == arena_tile for m in own["melds"]
                )
                if count == 4 or added:
                    actions[Action(K.ANKANG if count == 4 else K.BUKANG, tile=tile)] = (
                        dict(action=option, tile=arena_tile)
                    )
        else:
            raise ValueError(f"Unknown arena option {option}")
    selected = policy.choose(SimpleNamespace(players=players), seat, list(actions))
    return actions[selected]


if __name__ == "__main__":
    policy = BaselineAI(seed=0)
    for line in sys.stdin:
        request = json.loads(line)
        reply = {}
        if request["choose"]:
            reply = dict(
                move=choose(policy, request["view"], request["seat"]),
                usage=dict(costUsd=0, inputTokens=0, outputTokens=0),
            )
        print(json.dumps(reply), flush=True)
