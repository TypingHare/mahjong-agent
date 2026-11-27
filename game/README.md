# Sichuan Mahjong · Blood River

From this directory, install Bun and a current Node.js release (Node runs the
Next.js production compiler). Run `bun install`, copy `.env.example` to `.env`,
and set a random JWT secret of at least 32 characters. Run `bun run build` and
`bun start`. Browse to the host’s LAN address and configured port from each
device. The listener serves one shared lobby. Use HTTPS in production, set
SECURE_COOKIE=1, and configure NGINX to preserve Host and forward WebSocket
Upgrade and Connection headers on /ws.

Register, create a room, and have the other players join and select seats. The
owner can start with two through four seated players. Pick three tiles of one
suit, confirm the exchange, then choose a missing suit. Select a tile and press
Discard on your turn. The lobby rulebook explains scoring. This table permits
free discards before the first win. Its scoring schedule is a house variant.
[Blood River rules reference (JJ Games)](https://www.jj.cn/news/320/20120925153300025557.shtml)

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
count, discards (river), melds, wins, missing suit and score. Spectators receive
all hands. The first winning hand locks its shape for later wins.

Send an action string in every message. Room commands are create, join (numeric
id), seat (zero-based seat), stand, leave and start. Play commands are exchange
(tiles array), missing (missing suit 0–2), discard (tile), pung, kong (tile on
own turn), win, and pass. For example, `{"action":"discard","tile":13}` discards
five bamboo. On errors the server sends
`{"type":"error","error":"invalidMove"}`. Wait for the next snapshot before
sending another move. Server deadlines continue across disconnects. Standard
WebSocket ping/pong checks connection health.

Run one server process with a persistent .data volume. It atomically replaces
users.json and rooms.json and archives each completed game under
games/YYYYMMDD-HHmmss_ID.json (UTC). Active rooms resume after restart.
Production needs write access here. DEBUG logs contain private hands.

After building, run `bun test` for engine and live WebSocket tests. Run
`CHROME_PATH=/path/to/chrome bun tests/browser.js` for two-browser play. Both
network checks use temporary accounts in isolated work directories.
