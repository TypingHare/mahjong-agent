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
from urllib.request import urlopen

BOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BOT))
from websockets.sync.client import connect
from play import RoomClient, authenticate
from policy import FORCED_CLEAR_RULES, RULES, PublicTable, exchange, to_arena, to_ebony, unseen_counts


class AdapterTests(unittest.TestCase):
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
        client = RoomClient("B", 1234, 1)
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

    def test_three_bots_and_fourth_client(self):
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
                    creds = {f"MAHJONG_BOT_PASSWORD_{i}": "test-password" for i in range(1, 4)}
                    with tempfile.TemporaryFile(mode="w+") as log:
                        proc = subprocess.Popen([sys.executable, BOT / "play.py", "--url", base,
                                                 "--room", str(room["id"]), "--signup"],
                                                env={**env, **creds}, stdout=log, stderr=log)
                        try:
                            self.drive_round(ws, proc)
                            self.assertEqual(proc.wait(15), 0)
                        finally:
                            if proc.poll() is None:
                                # Give children time to leave on a server shutdown.
                                server.terminate()
                                proc.wait(75)
                            log.seek(0)
                            output = log.read()
                            print(output)
                        self.assertEqual(output.count("policy fallbacks=0"), 3)
                        self.assertNotIn("server rejected", output)
                        # Detect turn timeouts even when the game completed successfully.
                        archive, = Path(tmp, ".data", "games").glob("*.json")
                        game = json.loads(archive.read_text(encoding="utf-8"))["game"]
                        self.assertEqual(game["version"], RULES)
                        balances = Counter()
                        # Under v3 a payment takes from the payer exactly what it gives.
                        for entry in game["ledger"]:
                            balances[entry["from"]] -= entry["amount"]
                            balances[entry["to"]] += entry["amount"]
                        for player in game["players"]:
                            self.assertEqual(player["score"], balances[player["name"]])
                        self.assertEqual(sum(player["score"] for player in game["players"]), 0)
                        for i in range(1, 4):
                            score = balances[f"Ebony{i}"]
                            match = re.search(rf"Ebony{i}: score={score}, actions sent=(\{{.*?\}})", output)
                            self.assertIsNotNone(match, f"Missing settlement for Ebony{i}")
                            counts = ast.literal_eval(match.group(1))
                            for cmd in ("join", "seat"):
                                counts.pop(cmd)
                            accepted = Counter(d["action"] for d in game["decisions"] if d["seat"] == i)
                            self.assertEqual(counts, dict(accepted))
            finally:
                server.terminate()
                server.wait(10)

    def drive_round(self, ws, proc):
        # A cheap fourth-seat stand-in exercises the same protocol as the team's agent.
        last = None
        end = time.monotonic() + 120
        while time.monotonic() < end:
            msg = json.loads(ws.recv(timeout=30))
            self.assertEqual(msg["type"], "state")
            room = msg["room"]
            if room.get("last"):
                return
            self.assertIsNone(proc.poll(), "Bot launcher exited during the round")
            if None in room["seats"]:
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
