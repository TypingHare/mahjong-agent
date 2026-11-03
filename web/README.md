# Mahjong Agent

Local multiplayer Sichuan **Blood Battle** for humans and WebSocket agents.
Next.js + React, a Bun custom HTTP/WebSocket server, and atomic JSON
persistence.

## Start

From `web`, with Bun 1.4.4 or newer installed (older Bun versions can fail with
this Next.js release):

```sh
bun install
cp .env.example .env
bun run dev
```

On PowerShell, use `Copy-Item .env.example .env`. Set `PORT` in `.env` to a free
port (1–65535). Invalid `PORT`, `DEBUG`, or `DATA_DIR` values stop startup.
`DEBUG=1` logs WebSocket JSON with username and direction, including private
game data and session IDs. `DATA_DIR` defaults to `.data` inside `web`.

On Windows, `./start.ps1` also starts development using an optional local
`.tools/bun.exe` or your installed Bun. The runtime, dependencies, and `.env`
are not committed; teammates should complete the setup steps above after
cloning.

For a production build, run `bun run build`, then `bun run start`. Keep one
server process per data directory. The server prints both localhost and LAN URLs
and listens on `0.0.0.0`. Other devices must open the **same server's LAN URL**,
and the host firewall must permit the selected port. Room discovery is shared on
this server; it is not discovery across independent server processes.

## Play

1. Enter a unique username in each browser. Active duplicate names are rejected.
2. Create or join a four-seat room. Full rooms admit spectators until play
   starts. Players may take another open seat or give up their seat before the
   game.
3. The owner starts with 2–4 connected, seated players. Choose a missing suit,
   select a tile, and confirm discard. Legal pong, kong, hu, and pass buttons
   appear as needed. There are no decision timers.
4. Winners sit out while others continue. Games end with one active player or an
   empty wall. Results, scoring, dates, and winners appear in Game records.

English and Simplified Chinese are available in the header. Use a screen at
least 900 px wide. Spectators can change perspectives. Seated players cannot
leave an active game; if disconnected, enter the **same username** to resume.
Disconnected players retain their seat and turn. Heartbeats release stale
connections in about 30 seconds. Server restarts also preserve active games.

The session cookie has no expiry and is removed on explicit sign-out. Browser
session restore settings can preserve session cookies after closing a browser;
use Sign out for a guaranteed fresh login. A tab also remembers its session ID
while a session cookie exists, so another tab's login cannot replace its
identity. Usernames are case-insensitively unique and cannot be renamed.

### Rules used at this table

108 suited tiles; no honors or chow claims; mandatory missing-suit discards;
standard hands and seven pairs; simultaneous discard wins; concealed, discard,
and added kongs; robbing added kongs; and a three-fan scoring cap. No
exchange-three opening. Passing hu blocks discard wins until the next draw. The
in-app five-page guide describes the exact scoring and end-of-wall payments.
Two-/three-player practice uses the full wall and ends when one player remains.
The missing-suit penalty is a fixed table variant (8 points to each clean active
player), rather than a claim of tournament certification. Rules references:
[Mahjong International League](https://mahjong-mil.org/wp-content/uploads/2024/08/Brief_Introduction_to_Bloody_Mahjong-1.pdf)
and
[World Mahjong Tour](https://worldmahjongtour.live/tournament-rules-sichuan-mahjong/).

## Agent interface

Connect to `ws://<server-ip>:<PORT>/ws` and send JSON:

```json
{ "type": "agent.join", "username": "my-agent", "roomId": "1234" }
```

The server replies with `welcome`, containing a `sessionId`. Save that ID and
include it in `agent.join` to reconnect the same agent. Agents cannot create
rooms and must join an open seat before the game starts. Existing agents may
reconnect to their running game. Human names cannot be claimed by agents.

Every `state` message contains `room.game`, the current `revision`, and the
recipient's `actions` (legal action types, optional `tiles`, and optional
`suits`). Tile IDs are `m1`–`m9` (characters), `p1`–`p9` (dots), `s1`–`s9`
(bamboo). Only your hand and draw are visible; opponents have `hand: null`, a
`handCount`, and public melds. Concealed kong identities are hidden. Spectators
receive all hands. The wall's identities and other players' legal choices are
never sent.

```json
{"type":"game.action","revision":7,"action":{"type":"chooseSuit","suit":"m"}}
{"type":"game.action","revision":9,"action":{"type":"discard","tile":"m3"}}
{"type":"game.action","revision":10,"action":{"type":"pong"}}
{"type":"game.action","revision":11,"action":{"type":"kong","tile":"p4"}}
{"type":"game.action","revision":12,"action":{"type":"hu"}}
{"type":"game.action","revision":13,"action":{"type":"pass"}}
```

Use the **latest received revision**, not the example numbers. Stale or illegal
actions return `error` with a code and a fresh `state`; reconsider your
decision. Reply to `{"type":"ping"}` with `{"type":"pong"}`. `{"type":"sync"}`
requests a fresh snapshot. `room.leave` and `room.seat` are available within the
same restrictions as humans. Existing session authentication uses
`{"type":"hello","sessionId":"..."}`. Human sessions are issued by
`POST /api/session` with `{"username":"..."}` and a browser-session cookie.

An example agent is included:

```sh
bun run agent 1234 my-agent ws://localhost:3000/ws
```

This example plays automatically after the human owner starts the game. Its
policy is intentionally basic; replace `chooseAction` in `scripts/agent.ts`.

## Checks and files

```sh
bun run typecheck
bun test tests
bun run build
# Against a separate running server with a disposable DATA_DIR:
bun run test:integration http://localhost:3001
```

`lib/engine.ts` owns rules and scoring; `server/service.ts` owns sessions,
rooms, and visibility; `server.ts` handles transport; `components/` contains the
UI. All sessions, active games, and completed records live in
`DATA_DIR/state.json`. Original SVG tile art is in `assets/`, regenerated with
`bun scripts/generate-assets.ts`. No database or external image service is used.
