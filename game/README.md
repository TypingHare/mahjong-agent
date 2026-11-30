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
username menu. Turn on Sound at the table for background music and action cues.
Pungs, kongs, wins and payments show an effect on the table, and the points each
player won or lost float over their name. Each discard and call is spoken; the
clips are a computer voice in the Sichuan dialect, made by `tools/make-voice.sh`
with the macOS voice Panpan (`tools/make-voice-openai.js` makes a set with
OpenAI's speech model instead). The background music is "Folk Chinese" by
PeriTune, used under CC BY 3.0; `public/audio/CREDITS.md` lists the credits for
all audio. The username menu has volume sliders for music, effects and calls.
Every player has a cartoon portrait drawn from their name. A seated player can
say a short line in the chat panel beside the table, and press another player's
portrait to toss a tomato, tea, coffee or a flower at them. Each line also shows
as a bubble next to the player who said it, and the six quick lines are spoken
by the same voice as the calls.

Outside a room, a rail at the side of the window lists the pages (rooms, records
and rulebook). The lobby shows every table as a card and the newest rounds next
to them.

## Agents and persistence

See the [WebSocket protocol](docs/websocket.md) for agent login, actions, and
snapshots.

Run one server process with a persistent .data volume. It atomically replaces
users.json and rooms.json and archives each completed game under
games/YYYYMMDD-HHmmss_ID.json (UTC). Active rooms resume after restart. The
private archive contains every opening wall (including redeals), ordered
decisions and payment ledger. Ledger event numbers reference the resolving
decision (one-based); refundOf references an original ledger entry. Final public
results include final points, revealed hands and structural waits on exhaustion.
Production needs write access here. DEBUG logs contain private hands.

After building, run `bun test` for engine and live WebSocket tests. Run
`CHROME_PATH=/path/to/chrome bun tests/browser.js` for four-browser play. Both
network checks use temporary accounts in isolated work directories.
