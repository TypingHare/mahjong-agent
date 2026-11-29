"""Seat three independent Ebony clients in an existing four-player room."""

import argparse
from collections import Counter
from getpass import getpass
from http.cookies import SimpleCookie
import json
import multiprocessing
import os
import re
import sys
import time
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

from websockets.exceptions import ConnectionClosed, InvalidHandshake
from websockets.sync.client import connect

from policy import Policy, SUPPORTED_RULES

DEFAULT_URL = "https://app.jameschen.life/mahjong"


def read_password(name, position, signup):
    """Check the same UTF-16 length that the arena's JavaScript server checks."""
    variable = f"MAHJONG_BOT_PASSWORD_{position}"
    supplied = os.environ.get(variable)
    prompt = "Choose or enter" if signup else "Enter"
    while True:
        password = supplied if supplied is not None else getpass(
            f"{prompt} password for {name} (6-1024 characters, typing is hidden): "
        )
        if 6 <= len(password.encode("utf-16-le", errors="surrogatepass")) // 2 <= 1024:
            return password
        if supplied is not None:
            raise ValueError(f"{variable} for {name} must contain 6-1024 characters.")
        print("The arena requires 6-1024 characters. Please enter the password again.",
              file=sys.stderr)


def authenticate(base, name, password, signup):
    """Return this account's session cookie. Sign up only when explicitly requested."""
    for endpoint in (["signup", "login"] if signup else ["login"]):
        req = Request(f"{base}/auth/{endpoint}",
                      data=json.dumps({"username": name, "password": password}).encode(),
                      headers={"Content-Type": "application/json"}, method="POST")
        try:
            with urlopen(req, timeout=15) as response:
                cookie = SimpleCookie(response.headers["Set-Cookie"])
                if json.load(response).get("name") != name or "session" not in cookie:
                    raise RuntimeError("Unexpected login response")
                return "session=" + cookie["session"].value
        except HTTPError as exc:
            try:
                reason = json.load(exc).get("error")
            except ValueError:
                reason = None
            if endpoint == "signup" and reason == "unavailable":
                continue
            if reason == "credentials":
                if endpoint == "login" and signup:
                    raise RuntimeError(f"{name} already exists. Use its existing password.") from None
                if endpoint == "login":
                    raise RuntimeError(f"Login rejected for {name}. Check its name and password.") from None
                raise RuntimeError(f"The arena rejected the signup credentials for {name} "
                                   "(HTTP 400). Check the hosted sign-up form's requirements.") from None
            raise RuntimeError(f"{endpoint} failed for {name} (HTTP {exc.code}, {reason})") from None


class RoomClient:
    def __init__(self, name, room_id, seat):
        self.name, self.room_id, self.seat = name, room_id, seat
        self.policy = Policy()
        self.last = None
        self.playing = False
        self.done = False
        self.sent = Counter()
        self.announced_seat = False

    def command(self, state):
        room = state["room"]
        if not room:
            if not any(r["id"] == self.room_id for r in state["rooms"]):
                raise RuntimeError(f"Room {self.room_id} is unavailable")
            return {"action": "join", "id": self.room_id}
        if room["id"] != self.room_id:
            raise RuntimeError(f"{self.name} is already in room {room['id']}")
        occupant = room["seats"][self.seat]
        if occupant != self.name:
            if occupant or room["game"]:
                raise RuntimeError(f"Seat {self.seat} is unavailable for {self.name}")
            return {"action": "seat", "seat": self.seat}
        if not self.announced_seat:
            print(f"{self.name} seated in room {self.room_id}, seat {self.seat}", flush=True)
            self.announced_seat = True
        game = room["game"]
        if not game:
            if self.playing and room.get("last"):
                result = room["last"]
                score = result["scores"][result["players"].index(self.name)]
                print(f"{self.name}: score={score}, actions sent={dict(self.sent)}, "
                      f"policy fallbacks={self.policy.fallbacks}", flush=True)
                self.done = True
            return None
        if game.get("version") not in SUPPORTED_RULES:
            raise RuntimeError(f"Unsupported arena rules {game.get('version')!r}. "
                               f"Supported versions: {', '.join(SUPPORTED_RULES)}")
        if len(game["players"]) != 4:
            raise RuntimeError("This bot requires four occupied seats")
        self.playing = True
        self.policy.observe(game)
        if not game["options"] or (self.last and self.last.get("key") == game["key"]):
            return None
        index = next(i for i, p in enumerate(game["players"]) if p["name"] == self.name)
        return {**self.policy.decide(game, index), "key": game["key"]}

    def play(self, url, cookie):
        failures = 0
        while not self.done:
            try:
                with connect(url, additional_headers={"Cookie": cookie},
                             proxy=None, open_timeout=12, close_timeout=2,
                             max_size=16 * 1024 * 1024) as ws:
                    self.last = None
                    self.policy.rivers = []
                    while not self.done:
                        message = json.loads(ws.recv())
                        if message["type"] == "error":
                            # A late command can lose a race with the server deadline.
                            # Make the rejection visible and wait for its next opportunity.
                            if not self.playing:
                                raise RuntimeError(f"Lobby command rejected: {message['error']}")
                            print(f"{self.name}: server rejected {self.last}: {message['error']}",
                                  file=sys.stderr, flush=True)
                            continue
                        if message["type"] != "state":
                            continue
                        failures = 0
                        cmd = self.command(message)
                        if cmd is not None and cmd != self.last:
                            ws.send(json.dumps(cmd))
                            self.last = cmd
                            self.sent[cmd["action"]] += 1
            except (OSError, ConnectionClosed, InvalidHandshake) as exc:
                if isinstance(exc, ConnectionClosed) and exc.rcvd and exc.rcvd.code in (4001, 4002):
                    raise RuntimeError(f"Account session refused ({exc.rcvd.code})") from None
                failures += 1
                if failures > 5:
                    raise RuntimeError(f"Could not reconnect to {url}") from exc
                time.sleep(min(2 ** (failures - 1), 8))


def play_seat(base, name, password, signup, room, seat):
    try:
        cookie = authenticate(base, name, password, signup)
        socket_url = ("wss" if base.startswith("https:") else "ws") + base[base.index(":"):] + "/ws"
        RoomClient(name, room, seat).play(socket_url, cookie)
    except (OSError, RuntimeError) as exc:
        print(f"{name}: {exc}", file=sys.stderr, flush=True)
        raise SystemExit(1)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--room", type=int, required=True, help="room ID created by the fourth player")
    parser.add_argument("--url", default=DEFAULT_URL, help="arena HTTP(S) base URL, including its prefix")
    parser.add_argument("--names", nargs=3, default=["Ebony1", "Ebony2", "Ebony3"])
    parser.add_argument("--agent-seat", type=int, choices=range(4), default=0,
                        help="physical seat reserved for your own agent (0-3)")
    parser.add_argument("--signup", action="store_true", help="register missing bot accounts")
    args = parser.parse_args()
    base = args.url.rstrip("/")
    url = urlsplit(base)
    if url.scheme not in ("http", "https") or not url.hostname or url.username or url.query or url.fragment:
        parser.error("Use an HTTP(S) base URL without credentials, query, or fragment")
    if len(set(args.names)) != 3 or not all(re.fullmatch(r"[A-Za-z0-9_]{2,32}", n) for n in args.names):
        parser.error("Use three different account names of 2-32 letters, digits, or underscores")
    if not 1000 <= args.room <= 9999:
        parser.error("Room ID must have four digits")
    seats = [s for s in range(4) if s != args.agent_seat]
    print(f"Connecting to {base}/ for room {args.room}.", flush=True)
    try:
        passwords = [read_password(name, i, args.signup) for i, name in enumerate(args.names, 1)]
    except (EOFError, ValueError) as exc:
        parser.exit(2, f"Unable to read bot passwords: {exc}\n")
    jobs = []
    try:
        for name, seat, password in zip(args.names, seats, passwords):
            job = multiprocessing.Process(target=play_seat,
                                          args=(base, name, password, args.signup, args.room, seat))
            job.start()
            jobs.append(job)
        while any(j.is_alive() for j in jobs):
            if any(j.exitcode not in (None, 0) for j in jobs):
                return 1
            time.sleep(0.2)
        return int(any(j.exitcode != 0 for j in jobs))
    except KeyboardInterrupt:
        return 130
    finally:
        for job in jobs:
            if job.is_alive():
                job.terminate()
            job.join()


if __name__ == "__main__":
    raise SystemExit(main())
