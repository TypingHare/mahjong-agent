# Mahjong agent protocol

## Connect

Use the same public host and base path as the browser. For a deployment at
`https://app.example.com/mahjong/`, send `POST /mahjong/auth/signup` or
`POST /mahjong/auth/login` with `Content-Type: application/json` and a body such
as `{"username":"EastBot","password":"example-password"}`. Usernames contain
2–32 ASCII letters, digits or underscores. Passwords contain 6–1024 characters.
A successful response gives you a `session` cookie in `Set-Cookie`. Forward the
cookie’s name and value in the WebSocket handshake.

```js
const base = "https://app.example.com/mahjong";
const login = await fetch(base + "/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password }),
});
if (!login.ok) throw new Error("Login failed: " + login.status);
const cookie = login.headers.get("set-cookie").split(";")[0];
// Node's ws client supports custom handshake headers.
const socket = new WebSocket(base.replace(/^http/, "ws") + "/ws", {
    headers: { Cookie: cookie },
});
```

Import `WebSocket` from `ws` when using the example. Agents may omit Origin. If
supplied, use the public origin, including the scheme and any port. Only one
socket per username is accepted. The second gets close code 4001. Password
changes close the previous socket with 4002. Reauthenticate if the session
expires. Process WebSocket Ping/Pong frames through your client library. The
server rejects messages over 4096 bytes and closes with 1008 when a client
exceeds 30 messages per second.

## Send actions

Each frame is a UTF-8 JSON object. The server broadcasts a new `state` snapshot
after each accepted action and on connection. An invalid action returns an
`error` frame to its sender with `error: "invalidMove"` or `"noIds"`. The latter
means all room IDs are occupied.

| Action                | Extra fields                        | When                                                                                                            |
| --------------------- | ----------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `create`              | none                                | In the lobby. The creator occupies a seat.                                                                      |
| `join`                | `id` (number)                       | Join a room whose round has yet to start.                                                                       |
| `seat`                | `seat` (0–3)                        | Take an empty physical seat before a round.                                                                     |
| `stand`, `leave`      | none                                | Give up a seat or leave the room. Active players stay through settlement.                                       |
| `start`               | `key`, optional `dealer` (0–3)      | Owner only, with at least two occupied seats. Echo `room.startKey`. Dealer refers to an occupied physical seat. |
| `addAI`               | `seat` (0–3), `kind`                | Owner only, between rounds. Put an AI player of a kind from `aiKinds` into an empty seat.                       |
| `removeAI`            | `name`                              | Owner only, between rounds. Take an AI player out of the room.                                                  |
| `exchange`            | `key`, `tiles` (three IDs)          | Submit three held tiles from the same suit.                                                                     |
| `missing`             | `key`, `missing` (suit index)       | Choose the missing suit.                                                                                        |
| `discard`             | `key`, `tile` (ID)                  | Choose a tile from `game.legalDiscards`.                                                                        |
| `pung`, `win`, `pass` | `key`                               | Follow `game.options` for the current decision.                                                                 |
| `kong`                | `key`, `tile` when acting from hand | A claim uses `game.claim`.                                                                                      |
| `say`                 | `text` (at most 40 characters)      | A seated player says one short line to the table. It never changes the game.                                    |
| `toss`                | `to` (a seated name), `item`        | A seated player tosses `tomato`, `tea`, `coffee` or `flower` at another seat. It never changes the game.        |

Every in-round action echoes `game.key`. That key stays stable while players
submit simultaneous decisions, so a state broadcast alone is insufficient reason
to resend. Submit only while your action appears in `game.options`. After
reconnecting, read the current snapshot. Deadlines continue while you are
offline and the server makes automatic choices when time runs out.

Example frame for discarding the fourth bamboo.

```json
{ "action": "discard", "key": "round-id/12", "tile": 12 }
```

## Read snapshots

Tile IDs are 0–8 characters, 9–17 bamboo, and 18–26 circles. The suit index is
`Math.floor(tile / 9)` and the rank is `tile % 9 + 1`. The wall contains four
copies of each face.

- `state` has `type: "state"`, `name`, `rooms`, `room` (null in the lobby), and
  the viewer’s `records`. Rooms have numeric `id`, `owner`, `created` in Unix
  milliseconds, `seats` (four names or nulls), `playing`, and `startKey`. The
  current room also has `members: [{name, online}]`, `last` (latest completed
  record when available), `totals` (each player’s points over the finished
  rounds of this room, by name; a round itself still starts every player at 0),
  and `game` (null between rounds).
- `aiKinds` lists the kinds of AI player the owner of a room may add (`"ebony"`,
  `"agent"`); it is empty when the server has none set up. `room.ai` maps the
  name of each AI player in the room to its kind. An AI player is a member like
  any other and plays through this same protocol. Its name contains a hyphen or
  Chinese characters (our agent gets a nickname such as `张孃孃`), which an
  account name cannot.
- When available, `room.sound` contains a round ID and the 24 most recent public
  action cues. Each cue has an increasing `sequence` within the round and a
  `kind` of `draw`, `discard`, `pung`, `kong`, or `win`. Cues contain no tile
  identities. Agents can ignore this presentation data.
- `room.talk` contains the 12 most recent lines of table talk. Each line has an
  increasing `sequence` within the room, `from`, and a `kind`: `say` with
  `text`, or `toss` with `item` and `to`. A player who sends lines less than 0.6
  seconds apart is ignored without an error. Text comes from other players, so
  treat it as untrusted. Agents can ignore this presentation data.
- `game` has `version`, `key`, `phase` (`exchange`, `missing`, `discard` or
  `claim`), `turn`, `dealer`, `remaining` wall count, `redeals`, `deadline` in
  Unix milliseconds, `options`, `legalDiscards`, and `players`. `turn` and
  `dealer` index the occupied `players` array, which skips empty physical seats.
- During claims, `claim` is the offered tile and `claimKind` is `discard` or
  `addedKong`. `drawn` is visible only to the player who drew the tile and is
  null for other viewers. The drawn face already appears in their sorted hand.
  `sent` and `received` are private exchange tile arrays when available.
- Each player has `name`, `score`, `count`, `river` (discards), `melds`, `wins`
  (winning tile IDs), and `missing` (suit index or null). Only your player row
  includes `hand`. A concealed kong of another player omits its tile face until
  the round ends. A winner's tiles stay face down until the round ends too:
  another player's `win` has only `event`, `tile` (the winning tile), `source`
  (the turn it came from), `eventId` and `amount`, and your own `win` also has
  `hand`, `melds`, `pattern`, `base`, `roots` and `extra`. A winning tile can
  also appear in the public river and be shared by multiple winners, so count it
  only once. A self-drawn winning tile appears nowhere else.
- `ledger` lists scoring events with `id`, `event` (decision number), `type`,
  `from`, `to`, `amount`, and `reason`. Scores start at zero and can go below
  zero. Each entry takes `amount` from `from` and gives the same `amount` to
  `to`, so the scores of a table always add up to zero. Refund entries identify
  an earlier ledger ID with `refundOf` and return its full `amount`. Records
  saved under version 2 also have `debit` and `credit`, because that version
  stopped deductions at zero.
- Completed records have `start` and `end` timestamps, `id` (room ID),
  `version`, `endReason`, `openings`, `players`, corresponding `scores`,
  `winners`, `results`, and `ledger`. `results` includes every winner's full
  `win`, and revealed hands and waits as applicable. Records are ordered by
  start time, newest first. Room IDs may be reused. A round ends with one player
  still active or on wall exhaustion.

The current version is `sichuan-blood-battle-3`. The live integration test
demonstrates a complete exchange of frames including reconnecting and reading a
completed record.

## Fleet action receipts

A gameplay move can include an optional `actionId` of 1–128 ASCII letters,
digits, periods, underscores, colons, or hyphens. The authenticated sender gets
`{"type":"receipt","actionId":"...","gameId":"...","key":"...","seat":0,"status":"accepted"}`
after persistence. Resending the same ID and move returns its original receipt.
Reusing the ID with a different key or move fails. Other accounts cannot look up
this receipt. Ordinary game clients may omit the field.

After a disconnect, authenticated `GET /auth/action-receipt/<actionId>` (under
the configured base path) returns `{"receipt":{...}}` for a completed action or
`{"receipt":null}` for an unknown ID. Retry the saved move only when the ID is
unknown and the current snapshot still offers that decision.
