"""Build chat context from the server's seat-scoped game view.

Use an explicit list of fields: the same view contains legal moves, exchange
tiles and winning-hand details that can reveal a concealed hand.
"""

import json

from mahjong_harness.tiles import tile_name, tiles_text


def table_context(room: dict, name: str, show_hand: bool) -> str:
    """Describe the board in seat order; keep discard order and duplicate tiles."""
    game = room.get("game")
    if not game:
        return "尚未开局。"
    players = game.get("players") or []
    seats = {player["name"]: i for i, player in enumerate(players)}
    board = {
        k: game[k]
        for k in (
            "phase",
            "dealer",
            "turn",
            "remaining",
            "redeals",
            "claimKind",
            "version",
            "deadline",
        )
        if k in game
    }
    board["你的座位"] = seats.get(name)
    if game.get("claim") is not None:
        board["待响应牌"] = tile_name(game["claim"])
    totals = room.get("totals") or {}
    rows = []
    for i, player in enumerate(players):
        own_private = show_hand and i == seats.get(name)
        row = {k: player[k] for k in ("count", "score", "missing") if k in player}
        if not own_private and game.get("phase") == "missing":
            row.pop("missing", None)
        row["弃牌（从早到晚）"] = [tile_name(t) for t in player.get("river", [])]
        row["副露"] = []
        for meld in player.get("melds", []):
            concealed = meld.get("concealed", False)
            kind = "暗杠" if concealed else "明杠" if meld.get("size") == 4 else "碰"
            group = {"类型": kind}
            if (not concealed or own_private) and meld.get("tile") is not None:
                group["牌"] = tile_name(meld["tile"])
            if "from" in meld:
                group["来源座位"] = meld["from"]
            row["副露"].append(group)
        row["胡牌牌张"] = [tile_name(t) for t in player.get("wins", [])]
        win = player.get("win")
        if win:
            public = {
                k: win[k] for k in ("event", "source", "amount", "eventId") if k in win
            }
            if win.get("tile") is not None:
                public["牌"] = tile_name(win["tile"])
            if own_private:
                public.update(
                    {
                        k: win[k]
                        for k in ("pattern", "roots", "base", "extra")
                        if k in win
                    }
                )
            row["胡牌"] = public
        if own_private:
            if "hand" in player:
                row["你的手牌"] = tiles_text(player["hand"])
            if game.get("drawn") is not None:
                row["刚摸到"] = tile_name(game["drawn"])
            for key in ("sent", "received"):
                if game.get(key):
                    row[key] = tiles_text(game[key])
            if game.get("legalDiscards"):
                row["可打牌"] = tiles_text(sorted(set(game["legalDiscards"])))
            if "options" in game:
                row["可选操作"] = game["options"]
        if player["name"] in totals:
            row["累计分数"] = totals[player["name"]]
        rows.append(row)
    board["座位（从0开始）"] = rows
    payments = []
    for entry in game.get("ledger", []):
        payment = {
            k: entry[k]
            for k in ("id", "event", "type", "reason", "amount", "refundOf")
            if k in entry
        }
        payment.update({k: seats.get(entry.get(k)) for k in ("from", "to")})
        payments.append(payment)
    board["收支"] = payments
    if room.get("sound"):
        board["近期事件"] = [cue["kind"] for cue in room["sound"].get("cues", [])]
    return "桌面快照（missing 0/1/2 为缺万/条/筒）：\n" + json.dumps(
        board, ensure_ascii=False, separators=(",", ":")
    )
