"""Play against the actual game server with temporary accounts and an isolated archive."""

import ast
from collections import Counter
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch
from urllib.request import urlopen

BOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BOT))
from websockets.sync.client import connect
from play import RoomClient, authenticate, read_password
from policy import FORCED_CLEAR_RULES, RULES, PublicTable, exchange, to_arena, to_ebony, unseen_counts


class AdapterTests(unittest.TestCase):
    def test_default_client_stays_seated_between_rounds(self):
        client = RoomClient("Bot", 1234, ["Bot"], 0)
        room = {"id": 1234, "seats": ["Owner", "Bot", None, None]}
        game = {"version": RULES, "players": [{"river": []}, {"river": []}],
                "key": "first/1", "redeals": 0, "options": []}
        room["game"] = game
        client.command({"room": room})
        client.sent["discard"] = 3
        room.update(game=None, last={"scores": [2, 1], "players": ["Owner", "Bot"]})
        with patch("builtins.print") as output:
            self.assertIsNone(client.command({"room": room}))
            self.assertIsNone(client.command({"room": room}))
            output.assert_called_once()
        self.assertFalse(client.done)
        self.assertFalse(client.sent)
        room["game"] = {**game, "key": "second/0"}
        client.command({"room": room})
        self.assertEqual(client.round_id, "second")

    def test_shared_password_and_per_bot_override(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp, "password.local")
            path.write_text("shared-test\n", encoding="utf-8")
            with patch("play.PASSWORD_FILE", path), patch.dict(os.environ, clear=True), \
                    patch("play.getpass", return_value="typed-test") as prompt:
                os.environ["MAHJONG_BOT_PASSWORD_2"] = "second-test"
                passwords = [read_password(f"Bot{i}", i, False) for i in range(1, 4)]
                self.assertEqual(passwords, ["shared-test", "second-test", "shared-test"])
                prompt.assert_not_called()
                path.unlink()
                self.assertEqual(read_password("Bot1", 1, False), "typed-test")
                prompt.assert_called_once()

    def test_seating_with_other_players_and_reconnect(self):
        names = ["Ebony1", "Ebony2"]
        first, second = [RoomClient(n, 1234, names, 2) for n in names]
        room = {"id": 1234, "seats": ["Friend", None, "Owner", None], "game": None}
        self.assertEqual(second.command({"room": room}), {"action": "seat", "seat": 3})
        room["seats"][3] = "Ebony2"
        self.assertIsNone(second.command({"room": room}))
        self.assertEqual(first.command({"room": room}), {"action": "seat", "seat": 1})
        room["seats"][1] = "AnotherFriend"
        with self.assertRaisesRegex(RuntimeError, "too few open seats"):
            first.command({"room": room})

    def test_empty_seats_have_no_tiles_or_turns(self):
        player = {"missing": 1, "count": 13, "river": []}
        game = {"phase": "discard", "remaining": 19, "version": RULES,
                "players": [player, player, {**player, "win": {"tile": 0}}]}
        table = PublicTable(game, [])
        self.assertEqual(4 - table.n_hu(), 2)
        self.assertEqual(table.dqc, [0, 0, 0, None])
        self.assertEqual(table.guess_color_distribution(3), [0, 0, 0])

    def test_off_suit_discard_can_leave_missing_tiles_in_v2(self):
        # This player declared dots missing, then discarded a character.
        player = {"missing": 2, "count": 13, "river": [0]}
        game = {"phase": "discard", "remaining": 32, "players": [player]}
        for version in (FORCED_CLEAR_RULES, RULES):
            with self.subTest(version=version):
                table = PublicTable({**game, "version": version}, [])
                estimate = table.guess_color_distribution(0)
                self.assertEqual(estimate[2] > 0, version == RULES)
                self.assertAlmostEqual(sum(estimate), player["count"])

    def test_suits_and_shared_win_tile(self):
        self.assertEqual([to_ebony(i) for i in (0, 9, 18)], [[1, 1], [0, 1], [2, 1]])
        self.assertEqual([to_arena(to_ebony(i)) for i in range(27)], list(range(27)))
        for event in ("rob", "discard"):
            with self.subTest(event=event):
                win = {"hand": [9, 22], "tile": 9, "eventId": 4, "event": event}
                seats = [{"hand": [18], "river": [9] if event == "discard" else [], "melds": []},
                         {"river": [], "melds": [{"size": 4, "concealed": True}]},
                         {"win": win, "river": [], "melds": []},
                         {"win": win, "river": [], "melds": []}]
                unseen = unseen_counts({"players": seats}, 0)
                self.assertEqual(unseen[0], 3)
                self.assertEqual(unseen[22], 2)

    def test_hidden_winning_hands_in_v3(self):
        # Under v3 another winner shows only the winning tile.
        mine = {"hand": [18], "river": [9], "melds": []}
        claimed = {"win": {"tile": 9, "eventId": 4, "event": "discard"}, "river": [], "melds": []}
        drawn = {"win": {"tile": 22, "eventId": 6, "event": "self"}, "river": [], "melds": []}
        unseen = unseen_counts({"players": [mine, claimed, drawn]}, 0)
        self.assertEqual(unseen[0], 3)  # tile 9: only the copy in the river
        self.assertEqual(unseen[22], 3)  # tile 22: the self-drawn copy

    def test_repeated_exchange_snapshot_and_collision(self):
        client = RoomClient("B", 1234, ["B"], 0)
        players = [{"name": n, "river": []} for n in ("A", "B", "C", "D")]
        players[1]["hand"] = [0, 0, 4, 9, 10, 11, 12, 13, 18, 18, 25, 26, 26]
        game = {"version": RULES, "players": players, "phase": "exchange",
                "redeals": 0, "options": ["exchange"], "key": "round/0"}
        state = {"room": {"id": 1234, "seats": list("ABCD"), "game": game}}
        first = client.command(state)
        self.assertEqual(sorted(first["tiles"]), [0, 0, 4])
        client.last = first
        self.assertIsNone(client.command(state))
        game.update(redeals=1, key="round/1")
        self.assertEqual(client.command(state)["key"], "round/1")

    def test_one_bot(self):
        self.play_local_round(1)

    def test_two_bots(self):
        self.play_local_round(2, rounds=2)

    def test_three_bots_by_default(self):
        self.play_local_round(3)

    def play_local_round(self, bot_count, rounds=1):
        names = [f"Ebony{i + 1}" for i in range(bot_count)]
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        base = f"http://127.0.0.1:{port}/mahjong"
        env = dict(os.environ, PORT=str(port), BASE_PATH="/mahjong",
                   TURN_SECONDS="30", CLAIM_SECONDS="20", DEBUG="0", SECURE_COOKIE="1",
                   PUBLIC_ORIGIN="https://mahjong.example.test",
                   JWT_SECRET="temporary-local-integration-secret-1234")
        with tempfile.TemporaryDirectory() as tmp:
            # The server requires a static entry page even for socket-only games.
            static_dir = Path(tmp, "out")
            static_dir.mkdir()
            (static_dir / "index.html").write_text("Test arena", encoding="utf-8")
            server = subprocess.Popen([os.environ.get("BUN_BIN", "bun"), BOT.parent / "game" / "server.js"],
                                      cwd=tmp, env=env, stdout=subprocess.DEVNULL)
            try:
                for _ in range(100):
                    if server.poll() is not None:
                        self.fail("Arena exited before accepting connections")
                    try:
                        with urlopen(base + "/", timeout=1):
                            break
                    except OSError:
                        time.sleep(0.1)
                cookie = authenticate(base, "Fourth", "test-password", True)
                with connect(base.replace("http:", "ws:") + "/ws",
                             additional_headers={"Cookie": cookie}, proxy=None) as ws:
                    ws.send(json.dumps({"action": "create"}))
                    room = None
                    while not room:
                        room = json.loads(ws.recv(timeout=5))["room"]
                    creds = {f"MAHJONG_BOT_PASSWORD_{i + 1}": "test-password" for i in range(bot_count)}
                    name_args = ["--names", *names] if bot_count < 3 else []
                    with tempfile.TemporaryFile(mode="w+") as log:
                        proc = subprocess.Popen([sys.executable, BOT / "play.py", "--url", base,
                                                 "--room", str(room["id"]), "--rounds", str(rounds),
                                                 "--signup", *name_args],
                                                env={**env, **creds}, stdout=log, stderr=log)
                        try:
                            self.drive_round(ws, proc, bot_count + 1, rounds)
                            self.assertEqual(proc.wait(15), 0)
                        finally:
                            if proc.poll() is None:
                                # Give children time to leave on a server shutdown.
                                server.terminate()
                                proc.wait(75)
                            log.seek(0)
                            output = log.read()
                            print(output)
                        self.assertEqual(output.count("policy fallbacks=0"), bot_count * rounds)
                        self.assertNotIn("server rejected", output)
                        archives = sorted(Path(tmp, ".data", "games").glob("*.json"))
                        self.assertEqual(len(archives), rounds)
                        for i, archive in enumerate(archives):
                            self.check_settlement(archive, names, output, i)
            finally:
                server.terminate()
                server.wait(10)

    def check_settlement(self, archive, names, output, round_index):
        game = json.loads(archive.read_text(encoding="utf-8"))["game"]
        self.assertEqual(game["version"], RULES)
        self.assertEqual([p["name"] for p in game["players"]], ["Fourth", *names])
        balances = Counter()
        for entry in game["ledger"]:
            balances[entry["from"]] -= entry["amount"]
            balances[entry["to"]] += entry["amount"]
        for player in game["players"]:
            self.assertEqual(player["score"], balances[player["name"]])
        self.assertEqual(sum(player["score"] for player in game["players"]), 0)
        for seat, name in enumerate(names, 1):
            reports = re.findall(rf"{name}: score=(-?\d+), actions sent=(\{{.*?\}})", output)
            score, sent = reports[round_index]
            self.assertEqual(int(score), balances[name])
            counts = ast.literal_eval(sent)
            if round_index == 0:
                self.assertEqual(counts.pop("join"), 1)
                self.assertEqual(counts.pop("seat"), 1)
            accepted = Counter(d["action"] for d in game["decisions"] if d["seat"] == seat)
            self.assertEqual(counts, dict(accepted))

    def drive_round(self, ws, proc, player_count, rounds):
        # The room owner uses the same protocol as a human or the team's agent.
        last = None
        settlements = set()
        end = time.monotonic() + 120 * rounds
        while time.monotonic() < end:
            msg = json.loads(ws.recv(timeout=30))
            self.assertEqual(msg["type"], "state")
            room = msg["room"]
            if room.get("last"):
                settlements.add(room["last"]["start"])
                if len(settlements) == rounds:
                    return
                self.assertTrue(all(m["online"] for m in room["members"]))
            self.assertIsNone(proc.poll(), "Bot launcher exited during the round")
            if sum(name is not None for name in room["seats"]) < player_count:
                continue
            game = room["game"]
            if not game:
                cmd = {"action": "start", "key": room["startKey"]}
            else:
                options = game["options"]
                if not options:
                    continue
                cmd = {"key": game["key"]}
                if "exchange" in options:
                    cmd.update(action="exchange", tiles=exchange(game["players"][0]["hand"]))
                elif "missing" in options:
                    cmd.update(action="missing", missing=0)
                elif "win" in options:
                    cmd.update(action="win")
                elif "pass" in options:
                    cmd.update(action="pass")
                else:
                    cmd.update(action="discard", tile=game["legalDiscards"][0])
            if cmd != last:
                ws.send(json.dumps(cmd))
                last = cmd
        self.fail("Round did not reach settlement")
