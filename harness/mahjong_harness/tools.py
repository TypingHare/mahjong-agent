"""The harness tools: facts computed from one seat's state.

See docs/agent-tools.zh.md, section 4. Every function here only reads the
state and returns plain data. None of them sends anything, and none of them
ranks or recommends a move: they produce facts for the prompts.

Not in this file yet (later milestones): `danger()` and the internal ranking
(H2), `plan_check()` (H3).
"""

from __future__ import annotations

from collections.abc import Callable, Sequence
from itertools import combinations
from typing import Any

from mahjong_harness.scoring import evaluate
from mahjong_harness.shanten import (
    distance,
    pairs_distance,
    standard_distance,
    triplets_distance,
)
from mahjong_harness.state import SeatState
from mahjong_harness.tiles import TILE_KINDS, count_tiles, suit

# A function that measures how many draws a hand is from one kind of win.
_Measure = Callable[[Sequence[int]], int | None]


def my_player(state: SeatState) -> dict[str, Any]:
    """Return my own entry in `game["players"]`."""
    assert state.game is not None and state.me is not None
    return state.game["players"][state.me]


def active_opponents(state: SeatState) -> list[int]:
    """Return the seats of the other players who have not won yet."""
    assert state.game is not None
    return [
        seat
        for seat, player in enumerate(state.game["players"])
        if seat != state.me and not player.get("win")
    ]


def discards_by(state: SeatState, seat: int) -> list[int]:
    """Return every tile a seat has discarded in this hand, in order.

    A discard that another player claimed leaves the river, so the events are
    used. After a missed snapshot only the river is known.
    """
    assert state.game is not None
    if state.gap:
        return list(state.game["players"][seat]["river"])
    return [
        event["tile"]
        for event in state.events
        if event["type"] == "discard" and event["seat"] == seat
    ]


def draws_left(state: SeatState) -> int:
    """Return about how many more draws I get: the wall shared by the players left."""
    assert state.game is not None
    active = sum(1 for player in state.game["players"] if not player.get("win"))
    return state.game["remaining"] // max(active, 1)


def kong_tiles(state: SeatState) -> list[tuple[int, str]]:
    """Return the tiles I can kong on my own turn, each with its kind.

    The kind is "concealed" (four in hand) or "added" (a pung plus the fourth
    tile). The snapshot only says that a kong is possible, not which tile, so
    this repeats the server's rule (`kongs()` in `game/lib/engine.js`).
    """
    player = my_player(state)
    hand = player["hand"]
    counts = count_tiles(hand)
    found: list[tuple[int, str]] = []
    for tile in sorted(set(hand)):
        if suit(tile) == player["missing"]:
            continue
        if counts[tile] == 4:
            found.append((tile, "concealed"))
        elif any(m.get("tile") == tile and m["size"] == 3 for m in player["melds"]):
            found.append((tile, "added"))
    return found


def kong_shanten(state: SeatState, tile: int, kind: str) -> int:
    """Return my shanten number after a kong on my own turn.

    `kind` is "concealed" (four tiles leave the hand and become a meld) or
    "added" (one tile joins an existing pung). The replacement tile is unknown,
    so this is the number before it is drawn.
    """
    player = my_player(state)
    counts = count_tiles(player["hand"])
    melds = len(player["melds"])
    if kind == "concealed":
        counts[tile] -= 4
        melds += 1
    else:
        counts[tile] -= 1
    return distance(counts, melds, player["missing"]) - 1


def kong_payment(kind: str, opponents: int) -> int:
    """Gross credit for a completed kong, before a possible wall refund."""
    return {"exposed": 2, "concealed": 2 * opponents, "added": opponents}[kind]


def hand_outlook(state: SeatState, hand: list[int], melds: list[dict]) -> dict:
    """Measure a pre-draw shape using only copies visible from this seat."""
    missing = my_player(state)["missing"]
    counts = count_tiles(hand)
    sets = len(melds)

    def measure(c):
        return distance(c, sets, missing)

    steps = measure(counts) - 1
    seven = pairs_distance(counts, sets, missing)
    best_wait = useful = 0
    if steps == 0:
        player = {"missing": missing, "melds": melds}
        for tile in range(TILE_KINDS):
            win = evaluate(player, [*hand, tile])
            if win:
                # Wall settlement counts even a wait with no unseen copies.
                best_wait = max(best_wait, win["amount"])
                useful += state.unseen[tile]
    else:
        useful = sum(
            t["unseen"] for t in _needed(counts, measure, state.unseen, missing)
        )
    return {
        "shanten": steps,
        "useful": useful,
        "best_wait": best_wait,
        "pairs": None if seven is None else seven - 1,
        "dragon": seven is not None
        and any(n == 4 and suit(tile) != missing for tile, n in enumerate(counts)),
    }


def kong_outlook(state: SeatState, tile: int, kind: str) -> dict:
    """Project the successful declaration, leaving the replacement draw unknown."""
    player = my_player(state)
    hand = list(player["hand"])
    melds = [dict(m) for m in player["melds"]]
    if kind == "added":
        hand.remove(tile)
        next(m for m in melds if m["tile"] == tile and m["size"] == 3)["size"] = 4
    else:
        for _ in range({"concealed": 4, "exposed": 3}[kind]):
            hand.remove(tile)
        melds.append({"size": 4, "tile": tile})
    return hand_outlook(state, hand, melds)


def win_event(state: SeatState) -> tuple[str, bool]:
    """Return the win event that applies if I win now, and whether it is certain.

    The snapshot does not name the event, so it is worked out from the snapshot
    and the event history, following `selfEvent()` and `settle()` in the
    server's engine. After a missed snapshot the kong-related events
    (杠上花, 杠上炮) cannot be known for sure; then the second value is False.
    """
    game = state.game
    assert game is not None and state.me is not None
    certain = not state.gap
    if game["phase"] == "claim":
        if game["claimKind"] == "addedKong":
            return "rob", True
        discards = [e for e in state.events if e["type"] == "discard"]
        after_kong = bool(discards) and discards[-1]["afterKong"]
        return ("afterKong" if after_kong else "discard"), certain

    player = my_player(state)
    untouched = not player["river"] and not player["melds"]
    if state.me == game["dealer"] and untouched and game["drawn"] is None:
        return "heaven", True
    if state.replacement_seat == state.me:
        return "replacement", certain
    # 地胡: my first draw, and nobody has melded or won before it.
    quiet = all(not p["melds"] and not p.get("win") for p in game["players"])
    if state.me != game["dealer"] and untouched and quiet:
        return "earth", True
    return "self", certain


def score_win(
    state: SeatState, tile: int | None = None, event: str | None = None
) -> dict[str, Any] | None:
    """Score my hand as a win, or return None if it is not a legal win.

    `tile` is added to my hand first (a claimed tile, or a tile I hope for).
    `event` is the server's event name, or None to score the structure alone.

    Besides the server's fields, the result has:

    - `payers`: the seats that pay. One seat for a claimed tile, every other
      player who has not won for a self-drawn win. Empty when `event` is None.
    - `income`: what I receive. Each payer credits me the full `amount`.
    - `debits`: what the server takes from each payer's displayed `score`.
      That score cannot go below zero (rules version 2). The harness itself
      counts a loss as the full `amount`; see `nominal_scores()`.
    """
    game = state.game
    assert game is not None
    player = my_player(state)
    hand = list(player["hand"]) + ([tile] if tile is not None else [])
    result = evaluate(player, hand, event)
    if result is None:
        return None
    if event is None:
        payers: list[int] = []
    elif event in ("discard", "afterKong", "rob"):
        payers = [game["turn"]]
    else:
        payers = active_opponents(state)
    result["payers"] = payers
    result["income"] = result["amount"] * len(payers)
    result["debits"] = {
        seat: min(game["players"][seat]["score"], result["amount"]) for seat in payers
    }
    return result


def current_win(state: SeatState) -> dict[str, Any] | None:
    """Score the win that the server offers right now, or return None.

    Returns None unless the snapshot has `win` in `options`. The harness never
    decides on its own that a win is legal. The result also has `certain`:
    False when the event had to be guessed after a missed snapshot.
    """
    game = state.game
    if game is None or "win" not in game["options"]:
        return None
    event, certain = win_event(state)
    tile = game["claim"] if game["phase"] == "claim" else None
    result = score_win(state, tile, event)
    if result is not None:
        result["certain"] = certain
    return result


def waits(state: SeatState, hand: Sequence[int] | None = None) -> list[dict[str, Any]]:
    """Return every tile that completes the hand, with its score.

    `hand` defaults to my current hand; pass another one to ask "what if I
    discard this tile". Scores use no event, like the server's settlement at an
    exhausted wall. `unseen` is how many copies I cannot see; a wait with
    `unseen` 0 cannot arrive.
    """
    player = my_player(state)
    tiles = list(player["hand"] if hand is None else hand)
    found = []
    for tile in range(TILE_KINDS):
        result = evaluate(player, tiles + [tile])
        if result:
            found.append(
                {
                    "tile": tile,
                    "unseen": state.unseen[tile],
                    "pattern": result["pattern"],
                    "base": result["base"],
                    "roots": result["roots"],
                    "amount": result["amount"],
                }
            )
    return found


def _needed(
    counts: list[int], measure: _Measure, unseen: Sequence[int], missing: int | None
) -> list[dict[str, int]]:
    """Return the tiles that bring the hand one step closer, with unseen counts."""
    now = measure(counts)
    if now is None or now == 0:
        return []
    found = []
    for tile in range(TILE_KINDS):
        if suit(tile) == missing:
            continue
        counts[tile] += 1
        closer = measure(counts)
        counts[tile] -= 1
        if closer is not None and closer < now:
            found.append({"tile": tile, "unseen": unseen[tile]})
    return found


def pattern_paths(
    state: SeatState, hand: Sequence[int] | None = None
) -> list[dict[str, Any]]:
    """Return the patterns the hand can still become, and how far each one is.

    Each entry has the server's `pattern` name, its `base` multiplier, the
    `shanten` number for that pattern alone, and the `needed` tiles that bring
    it one step closer. A pure hand is listed once for each suit it could use.

    Covered: ordinary (平胡), triplets (对对胡), pairs (七对) and pure (清一色).
    The rarer patterns (terminals, 258, and the combined ones) are not listed.
    """
    player = my_player(state)
    missing = player["missing"]
    melds = player["melds"]
    meld_count = len(melds)
    counts = count_tiles(player["hand"] if hand is None else hand)

    options: list[tuple[str, int, int | None, _Measure]] = [
        ("ordinary", 1, None, lambda c: standard_distance(c, meld_count, missing)),
        ("triplets", 2, None, lambda c: triplets_distance(c, meld_count, missing)),
        ("pairs", 4, None, lambda c: pairs_distance(c, meld_count, missing)),
    ]
    for one in range(3):
        if one == missing or any(suit(m["tile"]) != one for m in melds):
            continue

        def pure(c: Sequence[int], one: int = one) -> int:
            best = standard_distance(c, meld_count, missing, only_suit=one)
            seven = pairs_distance(c, meld_count, missing, only_suit=one)
            return best if seven is None else min(best, seven)

        options.append(("pure", 4, one, pure))

    paths = []
    for pattern, base, one, measure in options:
        now = measure(counts)
        if now is None:
            continue
        # For a pure hand only tiles of that suit can help.
        blocked = missing if one is None else None
        needed = _needed(counts, measure, state.unseen, blocked)
        entry: dict[str, Any] = {
            "pattern": pattern,
            "base": base,
            "shanten": now - 1,
            "needed": needed,
        }
        if one is not None:
            entry["suit"] = one
        paths.append(entry)
    return paths


def discard_report(state: SeatState) -> list[dict[str, Any]]:
    """Return the facts about each tile I may discard now.

    For each tile in `legalDiscards` (each face once, in tile order):

    - `shanten_after`: the shanten number after the discard, and the same for
      the standard shape (`standard`) and seven pairs (`pairs`, or None).
    - `needed` and `needed_total`: the tiles that then bring the hand closer,
      and how many of them are unseen in total.
    - `waits`: when the hand is ready after the discard, the winning tiles.
    - `paths`: the patterns still possible after the discard.
    """
    game = state.game
    assert game is not None
    player = my_player(state)
    missing = player["missing"]
    meld_count = len(player["melds"])
    hand = list(player["hand"])
    counts = count_tiles(hand)

    def measure(c: Sequence[int]) -> int:
        return distance(c, meld_count, missing)

    report = []
    for tile in sorted(set(game["legalDiscards"])):
        rest = hand[:]
        rest.remove(tile)
        counts[tile] -= 1
        standard = standard_distance(counts, meld_count, missing) - 1
        seven = pairs_distance(counts, meld_count, missing)
        after = min(standard, seven - 1) if seven is not None else standard
        needed = _needed(counts, measure, state.unseen, missing)
        report.append(
            {
                "tile": tile,
                "shanten_after": after,
                "standard": standard,
                "pairs": None if seven is None else seven - 1,
                "needed": needed,
                "needed_total": sum(entry["unseen"] for entry in needed),
                "waits": waits(state, rest) if after == 0 else [],
                "paths": pattern_paths(state, rest),
            }
        )
        counts[tile] += 1
    return report


def plan_distance(
    counts: Sequence[int],
    melds: Sequence[dict[str, Any]],
    missing: int | None,
    target: str,
    one: int | None,
) -> int | None:
    """Return the shanten number along one plan, or None if the plan is impossible.

    `target` is "ordinary", "triplets", "pairs" or "pure"; `one` is the suit of
    a pure plan. Seven pairs is impossible after any meld, and a one-suit hand
    is impossible with a meld in another suit.
    """
    count = len(melds)
    if target == "triplets":
        return triplets_distance(counts, count, missing) - 1
    if target == "pairs":
        seven = pairs_distance(counts, count, missing)
        return None if seven is None else seven - 1
    if target == "pure":
        if one is None or one == missing:
            return None
        if any(suit(meld["tile"]) != one for meld in melds):
            return None
        best = standard_distance(counts, count, missing, only_suit=one)
        seven = pairs_distance(counts, count, missing, only_suit=one)
        return (best if seven is None else min(best, seven)) - 1
    return standard_distance(counts, count, missing) - 1


def claim_plan_report(state: SeatState) -> dict[str, Any]:
    """Return how far my plan is from ready now, after a pung, and after a kong.

    Each value is a shanten number along the plan, or None when that move makes
    the plan impossible (or the move is not possible). `possible_now` says
    whether the plan can still be made at all.
    """
    game = state.game
    plan = state.plan
    assert game is not None and plan is not None
    player = my_player(state)
    missing = player["missing"]
    counts = count_tiles(player["hand"])
    melds = list(player["melds"])
    tile = game["claim"]
    now = plan_distance(counts, melds, missing, plan.target, plan.suit)
    report: dict[str, Any] = {"now": now, "pung": None, "kong": None}
    if tile is None or suit(tile) == missing:
        return report
    for name, taken in (("pung", 2), ("kong", 3)):
        if counts[tile] < taken or (name == "kong" and counts[tile] != 3):
            continue
        counts[tile] -= taken
        after = melds + [{"tile": tile, "size": taken + 1}]
        report[name] = plan_distance(counts, after, missing, plan.target, plan.suit)
        counts[tile] += taken
    return report


def claim_report(state: SeatState) -> dict[str, Any]:
    """Return my shanten number now, after a pung, and after a kong of the claimed tile.

    Entries that do not apply are None. After a pung I still have to discard;
    the number given is the best I can reach with that discard.
    """
    game = state.game
    assert game is not None
    player = my_player(state)
    missing = player["missing"]
    meld_count = len(player["melds"])
    counts = count_tiles(player["hand"])
    tile = game["claim"]
    report: dict[str, Any] = {
        "tile": tile,
        "now": distance(counts, meld_count, missing) - 1,
        "pung": None,
        "kong": None,
    }
    if tile is None or suit(tile) == missing:
        return report
    if counts[tile] >= 2:
        counts[tile] -= 2
        report["pung"] = distance(counts, meld_count + 1, missing) - 1
        counts[tile] += 2
    if counts[tile] == 3:
        counts[tile] -= 3
        report["kong"] = distance(counts, meld_count + 1, missing) - 1
        counts[tile] += 3
    return report


def missing_options(state: SeatState) -> list[dict[str, Any]]:
    """Return the facts about each choice of missing suit.

    For each suit: the tiles of it that I hold and would have to discard
    (`clear`, and their number `to_clear`), how many tiles are left, the
    shanten number with that suit missing, and the tiles that would then
    bring the hand closer.

    `paths` says how far each kind of hand is with that suit missing: the
    ordinary hand, all triplets, seven pairs, and a pure hand in each of the
    two suits that stay. Each entry has `pattern`, `shanten`, and `suit` for a
    pure hand. These are facts for the agent that chooses; the code does not
    choose (owner decision, 2026-11-29; decision D-29).
    """
    player = my_player(state)
    hand = player["hand"]
    counts = count_tiles(hand)
    options = []
    for choice in range(3):
        to_clear = sum(1 for tile in hand if suit(tile) == choice)

        def measure(c: Sequence[int], choice: int = choice) -> int:
            return distance(c, 0, choice)

        paths: list[dict[str, Any]] = [
            {
                "pattern": "ordinary",
                "shanten": standard_distance(counts, 0, choice) - 1,
            },
            {
                "pattern": "triplets",
                "shanten": triplets_distance(counts, 0, choice) - 1,
            },
        ]
        seven = pairs_distance(counts, 0, choice)
        if seven is not None:
            paths.append({"pattern": "pairs", "shanten": seven - 1})
        for one in range(3):
            if one == choice:
                continue
            pure = standard_distance(counts, 0, choice, only_suit=one)
            pure_seven = pairs_distance(counts, 0, choice, only_suit=one)
            if pure_seven is not None:
                pure = min(pure, pure_seven)
            paths.append({"pattern": "pure", "suit": one, "shanten": pure - 1})

        options.append(
            {
                "missing": choice,
                "clear": [tile for tile in hand if suit(tile) == choice],
                "to_clear": to_clear,
                "left": len(hand) - to_clear,
                "shanten": measure(counts) - 1,
                "needed": _needed(counts, measure, state.unseen, choice),
                "paths": paths,
            }
        )
    return options


# How many exchange candidates to list for each suit (decision D-15, point 5).
EXCHANGE_CANDIDATES_PER_SUIT = 3


def exchange_options(state: SeatState) -> list[dict[str, Any]]:
    """Return a short list of three-tile sets to give away in the exchange.

    The full list of legal sets can be long, so the code keeps at most three
    for each suit: the ones that leave the remaining ten tiles closest to a
    win (with the best later choice of missing suit). This is the one place
    where code narrows the choices before the LLM sees them.

    Each entry has `tiles` (the three tiles), `suit`, `left_in_suit`, and
    `shanten_left` for the tiles that remain.

    Each entry also has the numbers a player would otherwise work out by hand
    (decision D-34), so that the agent compares instead of computing:

    - `then_missing`: the missing suit that leaves the rest nearest to a win.
      With a tie, the suit with fewer tiles to throw away.
    - `then_clear`: how many tiles of that suit are still in the hand.
    - `distance_left`: how many useful tiles the rest still needs to win,
      with that missing suit. The three tiles I receive are not counted.
    - `useful`: the tiles that would bring the rest one step closer, each
      with `tile` and `unseen` (copies I cannot see).
    """
    hand = my_player(state)["hand"]
    counts = count_tiles(hand)
    found = []
    for one in range(3):
        in_suit = [tile for tile in hand if suit(tile) == one]
        if len(in_suit) < 3:
            continue
        scored = []
        for give in sorted(set(combinations(in_suit, 3))):
            for tile in give:
                counts[tile] -= 1
            left = min(distance(counts, 0, later) for later in range(3)) - 1
            for tile in give:
                counts[tile] += 1
            scored.append((left, give))
        scored.sort()
        for left, give in scored[:EXCHANGE_CANDIDATES_PER_SUIT]:
            option = {
                "tiles": list(give),
                "suit": one,
                "left_in_suit": len(in_suit) - 3,
                "shanten_left": left,
            }
            for tile in give:
                counts[tile] -= 1
            option.update(_after_exchange(counts, state.unseen))
            for tile in give:
                counts[tile] += 1
            found.append(option)
    return found


def _after_exchange(counts: list[int], unseen: Sequence[int]) -> dict[str, Any]:
    """Return the numbers for the tiles that remain after giving three away.

    `counts` is the hand without the three tiles. See `exchange_options()`
    for the fields.
    """
    # The best later missing suit: nearest to a win, then fewest to clear.
    choices = []
    for later in range(3):
        to_clear = sum(counts[9 * later : 9 * later + 9])
        choices.append((distance(counts, 0, later), to_clear, later))
    far, to_clear, later = min(choices)

    def measure(c: Sequence[int]) -> int:
        return distance(c, 0, later)

    return {
        "then_missing": later,
        "then_clear": to_clear,
        "distance_left": far,
        "useful": _needed(counts, measure, unseen, later),
    }


def plan_check(state: SeatState, reviewed_at: int = 0) -> dict[str, Any]:
    """Return how my plan is doing, and which red lights are on.

    See docs/agent/agent-behavior.zh.md, section 6.7. The code only computes
    facts and lights; whether to change the plan is the planning agent's call.

    - `steps`: steps to ready along the plan (the shanten number of the plan's
      pattern), or None when the plan's pattern is no longer possible.
    - `draws`: about how many more draws I get.
    - `others`: the other patterns still possible, as in `pattern_paths()`.
    - `lights`: the red lights that are on: "late" (not enough draws left),
      "dead" (the tiles the plan needs are all gone), "changed" (someone has
      won since event `reviewed_at`, or the wall is nearly empty and I am not
      ready), "chance" (another pattern is two or more steps closer).
    """
    game = state.game
    plan = state.plan
    assert game is not None and plan is not None
    paths = pattern_paths(state)
    mine = next(
        (
            path
            for path in paths
            if path["pattern"] == plan.target and path.get("suit") == plan.suit
        ),
        None,
    )
    others = [path for path in paths if path is not mine]
    draws = draws_left(state)
    steps = None if mine is None else max(mine["shanten"], 0)
    lights = []
    if steps is None:
        lights.append("dead")
    else:
        if steps > 0 and steps >= draws:
            lights.append("late")
        if steps > 0 and sum(n["unseen"] for n in mine["needed"]) == 0:
            lights.append("dead")
        if any(max(path["shanten"], 0) <= steps - 2 for path in others):
            lights.append("chance")
    someone_won = any(
        event["type"] == "win" and event["n"] > reviewed_at for event in state.events
    )
    if someone_won or (game["remaining"] < 12 and (steps is None or steps > 0)):
        lights.append("changed")
    return {"steps": steps, "draws": draws, "others": others, "lights": lights}


def ledger_net(ledger: list[dict[str, Any]], seats: int) -> list[int]:
    """Return each seat's net points from ledger lines, at their full amounts.

    The lines must already use seat numbers in `from` and `to`.
    """
    net = [0] * seats
    for line in ledger:
        if line["from"] is not None:
            net[line["from"]] -= line["amount"]
        if line["to"] is not None:
            net[line["to"]] += line["amount"]
    return net


def nominal_scores(state: SeatState) -> list[int]:
    """Return each seat's net points in this hand, settled as at a real table.

    Every ledger line moves its full `amount` from the payer to the receiver.
    So the numbers can be negative, and they always add up to zero. The harness
    uses these numbers for wins and losses (owner decision, 2026-11-28; see
    decision D-16).

    The server's own `score` is different: since rules version 2 it starts
    every hand at zero and never goes below zero.
    """
    game = state.game
    assert game is not None
    return ledger_net(game["ledger"], len(game["players"]))


def flow_facts(state: SeatState) -> dict[str, Any]:
    """Return the numbers that matter if the wall runs out (RULES sections 8–10).

    - `is_pig`: I still hold tiles of my missing suit (花猪, 16 points to each
      player who has not won and is not a pig).
    - `is_ready`: my hand waits for at least one tile. Only meaningful when it
      is not my turn to discard.
    - `best_wait`: the largest `amount` among my waits (used for 查大叫).
    - `kong_income`: the kong points I received in this hand. I must pay them
      back if I am not ready at the end.
    """
    game = state.game
    assert game is not None
    player = my_player(state)
    hand = player["hand"]
    ready_size = len(hand) == 13 - 3 * len(player["melds"])
    my_waits = waits(state) if ready_size else []
    return {
        "is_pig": any(suit(tile) == player["missing"] for tile in hand),
        "is_ready": bool(my_waits),
        "best_wait": max((w["amount"] for w in my_waits), default=0),
        "kong_income": sum(
            line["amount"]
            for line in game["ledger"]
            if line["type"] == "kong" and line["to"] == state.me
        ),
    }
