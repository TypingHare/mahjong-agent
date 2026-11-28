# Sichuan Mahjong · Blood Battle

From this directory, install Bun and a current Node.js release (Node runs the
Next.js production compiler). Run `bun install`, copy `.env.example` to `.env`,
and set a random JWT secret of at least 32 characters. Run `bun run build` and
`bun start`. Browse to the host’s LAN address and configured port from each
device. The listener serves one shared lobby.

## NGINX deployment

Run NGINX and Bun on the same host. Configure TLS in NGINX and set these values
in `game/.env`, then rebuild and restart the game.

```dotenv
PORT=3166
BASE_PATH=/mahjong
PUBLIC_ORIGIN=https://app.example.com
SECURE_COOKIE=1
DEBUG=0
```

`PUBLIC_ORIGIN` uses the browser’s HTTPS origin, without the path. It binds Bun
to loopback, checks browser request origins and enables per-client rate limiting
using the overwritten `X-Real-IP` header. Keep `.env` and `.data` private and
run the game as an unprivileged service user. For direct LAN play over HTTP,
omit `PUBLIC_ORIGIN` and use `SECURE_COOKIE=0`.

Add the map in the NGINX `http` context if it does not already exist.

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}
```

Add the location to the HTTPS server block. Keep the upstream URI suffix empty
so the browser, game and agent endpoints retain the same prefix.

```nginx
location /mahjong/ {
    proxy_pass http://127.0.0.1:3166;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_read_timeout 75s;
    proxy_send_timeout 75s;
    proxy_buffering off;
}
```

Run `nginx -t` before reloading NGINX. Sign in at
`https://app.example.com/mahjong/` and use `wss://app.example.com/mahjong/ws`
for agent connections. The server sends WebSocket pings every 30 seconds.
[NGINX WebSocket proxying reference](https://nginx.org/en/docs/http/websocket.html).

## Play

Register, create a room, and have the other players join and select seats. The
owner can start with two to four seated players. Exchange three same-suit tiles
clockwise and choose a missing suit. You may discard any tile from your hand.
Clear the missing suit before winning. Winners leave play. The round ends when
one player remains or the wall runs out. Open the bilingual rulebook for
interactive scoring examples. Account settings and language selection are in the
username menu.

## Agents and persistence

POST JSON with username and password to /auth/signup or /auth/login. Keep the
session cookie and send it in the upgrade to /ws on the same host. A second
socket closes with code 4001. GET /auth/me identifies the session. POST
/auth/password accepts current and password. POST /auth/logout clears the
browser cookie.

Each WebSocket text frame is one JSON object. The server sends a full state
after connection and after accepted actions. State has name, rooms, room (null
in lobby), and records. A room includes seats (four positions, null when empty),
members with online status, and game. Each game has phase, deadline (Unix
milliseconds), remaining wall count, players, turn (index into players), claim
or drawn tile when visible, and options for the recipient. Hand IDs are 0–8
characters, 9–17 bamboo, 18–26 circles, in ascending rank. Opponents expose
count, discards (river), melds, wins, missing suit and score. Spectators see
public information. Only the owner sees a private hand, draw, exchange packet or
concealed kong face. Winning hands are revealed, and wall settlement reveals the
remaining hands.

Send an action string in every message. Room commands are create, join (numeric
id), seat (zero-based seat), stand, leave and start. Play commands are exchange
(tiles array), missing (missing suit 0–2), discard (tile), pung, kong (tile on
own turn), win, and pass. On start, echo room.startKey in key; optionally supply
dealer (the occupied physical seat, 0–3). The default dealer rotates through
occupied seats. The game’s dealer and turn index its players array. Every play
command must echo the current game.key. The server refuses a stale opportunity
or an already-locked response. legalDiscards lists permitted tiles on your
discard turn. Current rules version is sichuan-blood-battle-1. Each winner's win
record is a scoring view, and references the shared source event; do not count
its hand or wins array as additional physical tiles. On errors the server sends
`{"type":"error","error":"invalidMove"}`. Wait for the next snapshot before
sending another move. Server deadlines continue across disconnects. Standard
WebSocket ping/pong checks connection health.

Run one server process with a persistent .data volume. It atomically replaces
users.json and rooms.json and archives each completed game under
games/YYYYMMDD-HHmmss_ID.json (UTC). Active rooms resume after restart. The
private archive contains every opening wall (including redeals), ordered
decisions and payment ledger. Ledger event numbers reference the resolving
decision (one-based); refundOf references an original ledger entry. Final public
results include each net score, revealed hands and structural waits on
exhaustion. Existing unversioned rounds finish with their original engine.
Production needs write access here. DEBUG logs contain private hands.

After building, run `bun test` for engine and live WebSocket tests. Run
`CHROME_PATH=/path/to/chrome bun tests/browser.js` for four-browser play. Both
network checks use temporary accounts in isolated work directories.
