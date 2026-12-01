"""Seat one to three independent Ebony bots in an existing arena room."""

import argparse
from collections import Counter
from getpass import getpass
from http.cookies import SimpleCookie
import json
import multiprocessing
import os
from pathlib import Path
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
PASSWORD_FILE = Path(__file__).resolve().with_name("password.local")


def read_password(name, position, signup):
    """Use the per-bot override, then the shared local password, then a prompt."""
    source = f"MAHJONG_BOT_PASSWORD_{position}"
    supplied = os.environ.get(source)
    if supplied is None:
        source = PASSWORD_FILE.name
        try:
            supplied = PASSWORD_FILE.read_text(encoding="utf-8-sig").removesuffix("\n")
        except FileNotFoundError:
            pass
        if supplied is not None and "\n" in supplied:
            raise ValueError(f"{source} must contain a single password on one line.")
    prompt = "Choose or enter" if signup else "Enter"
    while True:
        password = supplied if supplied is not None else getpass(
            f"{prompt} password for {name} (6-1024 characters, typing is hidden): "
        )
        if 6 <= len(password.encode("utf-16-le", errors="surrogatepass")) // 2 <= 1024:
            return password
        if supplied is not None:
            raise ValueError(f"{source} for {name} must contain 6-1024 characters.")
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
    def __init__(self, name, room_id, bot_names, agent_seat, rounds=None):
        self.name, self.room_id = name, room_id
        self.bot_names, self.agent_seat = bot_names, agent_seat
        self.policy = Policy()
        self.last = None
        self.round_id = None
        self.rounds_left = rounds
        self.done = False
        self.sent = Counter()
        self.announced_seat = False

    def finish_round(self):
        """Clear the previous hand's state while keeping the socket and seat."""
        self.round_id = None
        self.last = None
        self.sent.clear()
        self.policy = Policy()
        if self.rounds_left is not None:
            self.rounds_left -= 1
            self.done = self.rounds_left == 0

    def command(self, state):
        room = state["room"]
        if not room:
            if not any(r["id"] == self.room_id for r in state["rooms"]):
                raise RuntimeError(f"Room {self.room_id} is unavailable")
            return {"action": "join", "id": self.room_id}
        if room["id"] != self.room_id:
            raise RuntimeError(f"{self.name} is already in room {room['id']}")
        seats = room["seats"]
        if self.name not in seats:
            if room["game"]:
                raise RuntimeError(f"The round started before {self.name} was seated")
            # All launched clients use the same order, even if they log in out of order.
            waiting = [name for name in self.bot_names if name not in seats]
            available = [i for i, name in enumerate(seats) if name is None and i != self.agent_seat]
            if len(available) < len(waiting):
                raise RuntimeError(f"Room {self.room_id} has too few open seats for the requested bots")
            return {"action": "seat", "seat": available[waiting.index(self.name)]}
        seat = seats.index(self.name)
        if seat == self.agent_seat:
            raise RuntimeError(f"{self.name} occupies reserved seat {seat}. Check --agent-seat.")
        if not self.announced_seat:
            print(f"{self.name} seated in room {self.room_id}, seat {seat}", flush=True)
            self.announced_seat = True
        game = room["game"]
        if not game:
            if self.round_id is not None and room.get("last"):
                result = room["last"]
                score = result["scores"][result["players"].index(self.name)]
                print(f"{self.name}: score={score}, actions sent={dict(self.sent)}, "
                      f"policy fallbacks={self.policy.fallbacks}", flush=True)
                self.finish_round()
            return None
        if game.get("version") not in SUPPORTED_RULES:
            raise RuntimeError(f"Unsupported arena rules {game.get('version')!r}. "
                               f"Supported versions: {', '.join(SUPPORTED_RULES)}")
        round_id = game["key"].split("/", 1)[0]
        if self.round_id is not None and self.round_id != round_id:
            # A reconnect can skip the lobby snapshot between two rounds.
            print(f"{self.name}: missed the previous round's settlement while disconnected.", flush=True)
            self.finish_round()
            if self.done:
                return None
        self.round_id = round_id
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
                            # Another player may take the seat first. Their state broadcast
                            # lets us recompute the open seats even if it precedes this error.
                            if self.last and self.last["action"] == "seat" and message["error"] == "invalidMove":
                                continue
                            # A late command can lose a race with the server deadline.
                            # Make the rejection visible and wait for its next opportunity.
                            if self.last and self.last["action"] in ("join", "seat"):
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


def play_seat(base, name, password, signup, room, bot_names, agent_seat, rounds):
    try:
        cookie = authenticate(base, name, password, signup)
        socket_url = ("wss" if base.startswith("https:") else "ws") + base[base.index(":"):] + "/ws"
        RoomClient(name, room, bot_names, agent_seat, rounds).play(socket_url, cookie)
    except KeyboardInterrupt:
        return
    except (OSError, RuntimeError) as exc:
        print(f"{name}: {exc}", file=sys.stderr, flush=True)
        raise SystemExit(1)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--room", type=int, required=True, help="four-digit room ID")
    parser.add_argument("--url", default=DEFAULT_URL, help="arena HTTP(S) base URL, including its prefix")
    parser.add_argument("--names", nargs="+", metavar="NAME", default=["Ebony1", "Ebony2", "Ebony3"],
                        help="one to three bot accounts (default: Ebony1 Ebony2 Ebony3)")
    parser.add_argument("--agent-seat", type=int, choices=range(4), default=0,
                        help="physical seat reserved for your own agent (0-3)")
    parser.add_argument("--signup", action="store_true", help="register missing bot accounts")
    parser.add_argument("--rounds", type=int, help="exit after this many rounds (default: stay until Ctrl+C)")
    args = parser.parse_args()
    base = args.url.rstrip("/")
    url = urlsplit(base)
    if url.scheme not in ("http", "https") or not url.hostname or url.username or url.query or url.fragment:
        parser.error("Use an HTTP(S) base URL without credentials, query, or fragment")
    if not 1 <= len(args.names) <= 3:
        parser.error("--names accepts one to three bot accounts")
    if len(set(args.names)) != len(args.names) or not all(re.fullmatch(r"[A-Za-z0-9_]{2,32}", n) for n in args.names):
        parser.error("Use different account names of 2-32 letters, digits, or underscores")
    if not 1000 <= args.room <= 9999:
        parser.error("Room ID must have four digits")
    if args.rounds is not None and args.rounds < 1:
        parser.error("--rounds must be at least 1")
    print(f"Connecting to {base}/ for room {args.room}.", flush=True)
    try:
        passwords = [read_password(name, i, args.signup) for i, name in enumerate(args.names, 1)]
    except (EOFError, OSError, ValueError) as exc:
        parser.exit(2, f"Unable to read bot passwords: {exc}\n")
    jobs = []
    try:
        for name, password in zip(args.names, passwords):
            job = multiprocessing.Process(target=play_seat,
                                          args=(base, name, password, args.signup, args.room,
                                                args.names, args.agent_seat, args.rounds))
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
