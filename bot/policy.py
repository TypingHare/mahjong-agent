"""Adapt ebony72's advanced Sichuan Mahjong policy to one arena seat."""

from collections import Counter
from dataclasses import dataclass
from pathlib import Path
import logging
import sys

# Upstream uses flat imports (hytreekong and utils.*).
sys.path.insert(0, str(Path(__file__).resolve().parent / "vendor" / "ebony72"))
import strategyz0614 as ebony
from utils.daque import daquex

RULES = "sichuan-blood-battle-3"
# Version 2 has the same moves as version 3. Only its scoring differs: it
# stopped deductions at zero. The bot does not use scores to choose a move.
ZERO_FLOOR_RULES = "sichuan-blood-battle-2"
FORCED_CLEAR_RULES = "sichuan-blood-battle-1"
SUPPORTED_RULES = (FORCED_CLEAR_RULES, ZERO_FLOOR_RULES, RULES)
# Arena suits: characters, bamboo, dots. Ebony suits: bamboo, characters, dots.
SUITS = (1, 0, 2)


def to_ebony(tile):
    return [SUITS[tile // 9], tile % 9 + 1]


def to_arena(card):
    suit, rank = card
    return 9 * SUITS[suit] + rank - 1


def exchange(hand):
    """Send three tiles from the shortest eligible suit, keeping connected tiles."""
    suits = [[t for t in hand if t // 9 == suit] for suit in range(3)]
    group = min((g for g in suits if len(g) >= 3), key=len)
    counts = Counter(group)

    def usefulness(t):
        neighbors = sum(counts[n] for n in (t - 1, t + 1))
        return (counts[t], neighbors, -abs(t % 9 - 4), t)

    return sorted(group, key=usefulness)[:3]


@dataclass
class PublicSeat:
    player_id: int
    pile: list


class OwnSeat(PublicSeat):
    """The small player API used by the vendored strategy. Only this seat has a hand."""

    def __init__(self, index, piles, hand, missing, unseen):
        super().__init__(index, piles)
        self.hand = [to_ebony(t) for t in hand]
        self.daque_color = SUITS[missing]
        self.unseen = unseen

    def kgbase(self, dealer, players):
        return self.unseen.copy()

    def get_dominant_color(self):
        colors = {meld[0][0] for meld in self.pile}
        for suit in range(3):
            if suit == self.daque_color or colors - {suit}:
                continue
            if self._suit_strength(suit) > 8:
                return suit
        return None

    def _suit_strength(self, suit):
        return sum(c[0] == suit for c in self.hand) + 3 * len(self.pile)

    def get_pure_color_index(self):
        suit = self.get_dominant_color()
        return self._suit_strength(suit) if suit is not None else 0

    def ankong_list(self):
        return [list(c) for c, n in Counter(map(tuple, self.hand)).items()
                if n == 4 and c[0] != self.daque_color]

    def jiakong_list(self):
        return [m[0] for m in self.pile if len(m) == 3 and m[0] in self.hand
                and m[0][0] != self.daque_color]


def unseen_counts(game, index):
    """Count physical copies once, even if several scoring hands share a win tile."""
    seen = Counter(game["players"][index]["hand"])
    robbed_events = set()
    for seat in game["players"]:
        seen.update(seat["river"])
        for meld in seat["melds"]:
            if meld.get("tile") is not None:
                seen[meld["tile"]] += meld["size"]
        win = seat.get("win")
        if win:
            claimed = win["event"] in ("discard", "afterKong", "rob")
            if win["event"] == "rob" and win["eventId"] not in robbed_events:
                seen[win["tile"]] += 1
                robbed_events.add(win["eventId"])
            if "hand" in win:
                # v1 and v2 show a winner's whole hand at once.
                concealed = list(win["hand"])
                if claimed:
                    concealed.remove(win["tile"])
                seen.update(concealed)
            elif not claimed:
                # v3 keeps another winner's hand face down until the round ends. Only a
                # self-drawn winning tile is shown; a claimed one is already
                # counted in a river or as the robbed kong tile.
                seen[win["tile"]] += 1
    if game.get("claimKind") == "addedKong":
        seen[game["claim"]] += 1
    return [4 - seen[to_arena([s, r])] for s in range(3) for r in range(1, 10)]


class PublicTable:
    def __init__(self, game, recent):
        self.seats = game["players"]
        self.must_discard_missing = game["version"] == FORCED_CLEAR_RULES
        # Ebony looks up all four positions. Empty seats hold no tiles and declare no suit.
        self.dqc = [SUITS[p["missing"]] for p in self.seats] + [None] * (4 - len(self.seats))
        self.numWl = game["remaining"]
        self.table = [to_ebony(t) for t in recent]
        if game["phase"] == "claim" and game.get("claim") is not None:
            # Upstream reads the offered tile from table[-1].
            if not self.table or self.table[-1] != to_ebony(game["claim"]):
                self.table.append(to_ebony(game["claim"]))

    def n_hu(self):
        # Ebony uses 4 - n_hu() as the number of players still taking turns.
        return 4 - sum(not seat.get("win") for seat in self.seats)

    def guess_color_distribution(self, index):
        """Estimate concealed suit counts from visible discards and declared missing suit."""
        if index >= len(self.seats) or self.seats[index].get("win"):
            return [0, 0, 0]
        seat = self.seats[index]
        discarded = Counter(SUITS[t // 9] for t in seat["river"])
        missing = self.dqc[index]
        weights = [1 / (1 + discarded[s]) for s in range(3)]
        # Both versions require clearing the missing suit to win. Only v1 makes
        # an off-suit discard evidence that the player had cleared it at that turn.
        weights[missing] *= 0.5
        if self.must_discard_missing and any(s != missing for s in discarded):
            weights[missing] = 0
        scale = seat["count"] / sum(weights)
        return [w * scale for w in weights]


class Policy:
    def __init__(self):
        self.round = None
        self.rivers = []
        self.recent = []
        self.fallbacks = 0

    def observe(self, game):
        """Remember the order of newly visible discards. Reconnect from a fresh snapshot."""
        round_id = (game["key"].split("/")[0], game["redeals"])
        rivers = [tuple(p["river"]) for p in game["players"]]
        if self.round != round_id or not self.rivers:
            self.round, self.rivers, self.recent = round_id, rivers, []
            return
        self.recent = [(i, n, t) for i, n, t in self.recent
                       if n < len(rivers[i]) and rivers[i][n] == t]
        for i, river in enumerate(rivers):
            for n in range(len(self.rivers[i]), len(river)):
                self.recent.append((i, n, river[n]))
        self.rivers = rivers

    def decide(self, game, index):
        options = game["options"]
        hand = game["players"][index]["hand"]
        if "exchange" in options:
            return {"action": "exchange", "tiles": exchange(hand)}
        if "missing" in options:
            return {"action": "missing", "missing": SUITS[daquex([to_ebony(t) for t in hand])]}
        # This table's scoring differs from upstream's win-decline calculation.
        if "win" in options:
            return {"action": "win"}
        if options == ["pass"]:
            return {"action": "pass"}

        players = []
        for i, seat in enumerate(game["players"]):
            pile = [[to_ebony(m["tile"])] * m["size"] for m in seat["melds"]
                    if m.get("tile") is not None]
            players.append(PublicSeat(i, pile))
        me = OwnSeat(index, players[index].pile, hand, game["players"][index]["missing"],
                     unseen_counts(game, index))
        players[index] = me
        dealer = PublicTable(game, [t for _, _, t in self.recent])
        try:
            if game["phase"] == "claim":
                if "kong" in options:
                    choice = ebony.check_kong(me, dealer, players)
                else:
                    choice = ebony.check_pong(me, dealer, players)
                action = {"pong": "pung", "kong": "kong", "stand": "pass"}[choice]
                if action in options:
                    return {"action": action}
                raise ValueError("upstream returned an unavailable claim")
            if "kong" in options:
                kind, card = ebony.check_zikong(me, dealer, players)
                if kind in ("ankong", "jiakong") and card in me.ankong_list() + me.jiakong_list():
                    return {"action": "kong", "tile": to_arena(card)}
            tile = to_arena(ebony.select_a_card_to_discard(me, dealer, players))
            if tile not in game["legalDiscards"]:
                raise ValueError("upstream selected an unavailable discard")
            return {"action": "discard", "tile": tile}
        except (IndexError, TypeError, ValueError, KeyError, ZeroDivisionError) as error:
            self.fallbacks += 1
            logging.warning("Seat %s strategy fallback on %s (%s)", index, game["key"], error)
            if "pass" in options:
                return {"action": "pass"}
            return {"action": "discard", "tile": min(game["legalDiscards"])}
