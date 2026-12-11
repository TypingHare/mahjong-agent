# Agent Tool Interface: Every Legal Action, Every Number

**Status:** Proposal v0.4. The fields in Section 2 come from the server code and
are facts; Sections 3 through 5 are the harness design and are proposals.

**Date:** 2026-11-28

**Reference:** Team repo `game/`, commit `9340dfa` (2026-11-28). Rules version
`sichuan-blood-battle-2` (D-16). The official protocol specification is in the
team repo at `game/docs/websocket.md`.

**Rules:** `RULES.zh.md` at the team repo root (local mirror:
[RULES.md](RULES.md))

This document explains what the harness receives from the server, what it can
send back, and what tools it provides on top of that. Goal: the agent can see
and select **every** legal action, and it is impossible for it to emit an
illegal action.

## 1. Principles

1. **Code computes, LLMs judge.** Legal actions, multiples, roots, shanten
   counts, and tile counts are all computed by deterministic code. LLMs only
   choose among legal actions.
2. **One single source of actions.** `legal_actions()` is the sole source of
   actions. The agent picks an `id` from it and never constructs messages
   itself.
3. **No false wins.** "Win" only appears in the list when the server includes
   `win` in `options`.
4. **Rules match the server.** Legal actions come directly from the snapshot.
   Win validation and scoring are a Python port of `evaluate()` from
   `game/lib/scoring.js`, verified hand-by-hand via differential test T14
   (D-12).
5. **State equals snapshot.** The harness's state is always the latest snapshot
   sent by the server; it is never updated optimistically from submitted
   actions.
6. **Use server naming.** Tile codes, field names, and action names match the
   server (D-11)—no parallel naming scheme.
7. **Fast and side-effect-free.** Except for `act()`, every tool has no side
   effects and returns in milliseconds.

## 2. Data Provided by the Server (Facts)

### 2.1 Tiles and Suits

```python
Tile = int  # Integer 0–26. Characters 0–8, Bamboo 9–17, Dots 18–26, ascending by rank within each suit.
Suit = int  # 0 Characters, 1 Bamboo, 2 Dots. suit(t) = t // 9
# Rank = t % 9 + 1. Example: 13 is 5-Bamboo, 26 is 9-Dot.
```

In prompts, tiles are written in Chinese (e.g., `"五条"` / 5-Bamboo), because
cheaper models read Chinese tile names more reliably than numbers. Values sent
back to the server are always integers.

### 2.2 `room.game` in Snapshots

Whenever anything changes, the server sends every connection a complete
snapshot. `room.game` is the view from this seat's perspective:

| Field              | Meaning                                                                                                                          |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `version`          | Rules version, currently `sichuan-blood-battle-2`                                                                                |
| `key`              | Identifier for the current decision opportunity. Every action message must include it.                                           |
| `phase`            | `exchange` (Three-Tile Exchange), `missing` (Choose Missing Suit), `discard` (someone's turn), `claim` (awaiting responses)      |
| `turn`             | Index in `players` of the active player                                                                                          |
| `dealer`           | Index in `players` of the dealer                                                                                                 |
| `remaining`        | Number of tiles remaining in the wall                                                                                            |
| `deadline`         | Decision deadline in Unix milliseconds                                                                                           |
| `drawn`            | The tile I just drew. Visible only on my turn; `null` otherwise. Also `null` after a pung and on the dealer's first turn.        |
| `claim`            | The tile currently awaiting claim responses                                                                                      |
| `claimKind`        | `discard` (opponent discard) or `addedKong` (opponent requesting an added kong); `null` outside claim phase                      |
| `redeals`          | Number of redeals in this hand caused by four-way tile collision                                                                 |
| `ledger`           | All payments so far in this hand; see Section 2.4                                                                                |
| `sent`, `received` | The three tiles I passed and the three tiles I received                                                                          |
| `options`          | Action names currently available to me; may be empty                                                                             |
| `legalDiscards`    | Tiles I may discard on my turn—i.e., my entire hand. Starting in v2, discarding missing-suit tiles first is no longer mandatory. |
| `players`          | Public information for each player; see Section 2.3                                                                              |

When a hand ends, `room.game` becomes `null` and `room.last` holds the
settlement record for that hand.

### 2.3 `players[j]`

| Field     | Meaning                                                                                                                                                                                                                                     |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`    | Username. The harness uses it only to map names in `ledger` to seat indices, and never puts it in prompts.                                                                                                                                  |
| `hand`    | Hand tiles. Visible only for myself; `undefined` for others.                                                                                                                                                                                |
| `count`   | Number of tiles in hand                                                                                                                                                                                                                     |
| `river`   | Discards in chronological order. Tiles claimed by pung or exposed kong are removed from here; tiles won on remain here.                                                                                                                     |
| `melds`   | Melds. Pung: `{ size: 3, tile, from }`. Exposed kong: `{ size: 4, tile, from }`. Added kong: the original pung becomes `size: 4`. Concealed kong: `{ size: 4, tile, concealed: true }`; others' concealed kongs omit `tile` until they win. |
| `missing` | Missing suit. `null` for others during the Choose Missing Suit phase; revealed once all players have chosen.                                                                                                                                |
| `score`   | Current score in this hand                                                                                                                                                                                                                  |
| `win`     | Win record: `pattern`, `base`, `roots`, `extra`, `amount`, `event`, `hand`, `melds`, `tile`, `source`. Absent if not yet won.                                                                                                               |
| `wins`    | The winning tile(s). Record only, not extra physical tiles.                                                                                                                                                                                 |

### 2.4 `ledger` (Payment Ledger)

Each entry:
`{ id, event, type, from, to, amount, debit, credit, reason, refundOf }`.

`amount` is the nominal point value. Starting in v2, displayed scores floor at
0: `debit` is the amount actually deducted from the payer (capped at reaching
0), and `credit` is the amount actually received by the payee (full amount for
wins and kongs; for refunds, the amount originally deducted).

| `type`   | Meaning            | `reason`                                                                                                                                                   |
| -------- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `win`    | Win payment        | Win event: `self`, `discard`, `replacement` (win on kong replacement), `afterKong` (win on post-kong discard), `rob` (robbing the kong), `heaven`, `earth` |
| `kong`   | Kong payment       | `exposed` (exposed kong, 2 pts), `added` (added kong, 1 pt each), `concealed` (concealed kong, 2 pts each)                                                 |
| `refund` | Kong refund        | The `reason` of the original kong payment; `refundOf` points to it                                                                                         |
| `pig`    | Flower Pig, 16 pts | `missingSuit`                                                                                                                                              |
| `ready`  | Ready-Hand Check   | `bestWait`                                                                                                                                                 |

### 2.5 Pattern Names in `evaluate()`

| Server `pattern`  | Rules Name (Chinese)                 | Base Multiple `base` |
| ----------------- | ------------------------------------ | -------------------: |
| `ordinary`        | Ordinary Hand (平胡)                 |                    1 |
| `triplets`        | All Triplets (对对胡)                |                    2 |
| `pure`            | Pure Suit (清一色)                   |                    4 |
| `terminals`       | All Terminals (带幺九)               |                    4 |
| `pairs`           | Seven Pairs (七对)                   |                    4 |
| `pureTriplets`    | Pure All Triplets (清对)             |                    8 |
| `258`             | 2-5-8 All Triplets (将对)            |                    8 |
| `dragon`          | Dragon Seven Pairs (龙七对)          |                   16 |
| `purePairs`       | Pure Seven Pairs (清七对)            |                   16 |
| `pureTerminals`   | Pure Terminals (清幺九)              |                   16 |
| `pureDragon`      | Pure Dragon Seven Pairs (清龙七对)   |                   32 |
| `heaven`, `earth` | Heavenly / Earthly Hand (天胡、地胡) |                   32 |

`amount = base × 2^(roots + extra)`, corresponding to `S = B × 2^(G + E)` in
RULES Section 6. `roots` already excludes the one root baked into Dragon Seven
Pairs.

### 2.6 Messages That Can Be Sent Back

Every message is a JSON object and must include `action` and the current `key`.

| `action`   | Additional Fields                                                                            | When Available          |
| ---------- | -------------------------------------------------------------------------------------------- | ----------------------- |
| `exchange` | `tiles`: three tiles of the same suit that I actually hold                                   | `exchange` in `options` |
| `missing`  | `missing`: 0, 1, or 2                                                                        | `missing` in `options`  |
| `discard`  | `tile`: one tile from `legalDiscards`                                                        | `discard` in `options`  |
| `kong`     | On my turn: `tile` is the tile to concealed-kong or added-kong. In claim phase: omit `tile`. | `kong` in `options`     |
| `pung`     | None                                                                                         | `pung` in `options`     |
| `win`      | None                                                                                         | `win` in `options`      |
| `pass`     | None                                                                                         | `pass` in `options`     |

When the server rejects a move, it replies with
`{ "type": "error", "error": "invalidMove" }`. Wait for the next snapshot before
acting again.

## 3. State Tracking (Proposal)

### 3.1 `SeatState`

```python
@dataclass
class SeatState:
    """All information known to one seat. Stored in three layers (per the team design doc)."""

    game: dict                 # Fact: latest room.game snapshot, stored with usernames stripped
    me: int                    # Fact: my index in game["players"]
    events: list[dict]         # Fact: events derived by diffing snapshots, numbered sequentially
    seen: list[int]            # Computed: visible count for each of the 27 tile types
    unseen: list[int]          # Computed: unseen count for each of the 27 tile types
    notes: list[OpponentNote]  # Opponent notes: writable only by the observer agent (agent-behavior Sec 6.6)
    plan: Plan | None          # My plan: writable only by the planner agent (agent-behavior Sec 6.7)
    gap: bool                  # Fact: whether any snapshot was missed (incomplete event sequence)
    shanten_log: list[int]     # Computed: my shanten on each turn this hand (used by [Environment])
    my_decisions: list[dict]   # Fact: summary of decisions I made this hand, e.g., passing on a win
    replacement_seat: int | None  # Fact: who just drew a kong replacement and hasn't discarded yet (for replacement/afterKong)
    last: dict | None          # Fact: previous hand's settlement record, stored with usernames stripped
```

`SeatState` stores only information visible to this seat. It never stores
others' hidden tiles, wall order, or usernames. As soon as a snapshot arrives,
usernames are replaced with seat indices (indices in `players`), including names
inside the ledger.

```python
@dataclass
class OpponentNote:
    """One note about an opponent. Writable only by the observer agent (agent-behavior Sec 6.6)."""

    seat: int                 # Opponent's seat index
    kind: str                 # "flush" (Pure Suit), "triplets" (All Triplets), or "other"
    suit: int | None          # Suit for Pure Suit; None otherwise
    text: str                 # Note text, at most 40 Chinese characters
    since: int                # Event number when written
    by: str                   # "observer", or fallback "checklist"


@dataclass
class Plan:
    """My plan. Writable only by the planner agent (agent-behavior Sec 6.7)."""

    text: str                 # Plan text, at most 40 Chinese characters
    target: str               # Target pattern using server naming, e.g., "pure"
    suit: int | None          # Suit for a Pure Suit plan; None otherwise
    since: int                # Event number when written
    reviews: int              # How many times this plan has been reviewed in this hand
```

Field names inside snapshots preserve the server's casing (e.g.,
`game["legalDiscards"]`) rather than converting to snake_case.

### 3.2 Deriving Events from Snapshots

Snapshots do not include an event list. The harness diffs consecutive snapshots
to generate events:

| Event             | Detection Criteria                                                                                               |
| ----------------- | ---------------------------------------------------------------------------------------------------------------- |
| `redeal`          | `redeals` increased. Clear this hand's events, counts, and inferences.                                           |
| `exchanged`       | `phase` changed from `exchange` to `missing`. `sent` and `received` are now available.                           |
| `missingRevealed` | `phase` changed from `missing` to `discard`. Everyone's `missing` is now visible.                                |
| `draw`            | `remaining` decreased by 1, and someone's `count` increased by 1                                                 |
| `discard`         | Someone's `river` gained a tile                                                                                  |
| `pung`, `kong`    | Someone's `melds` gained a set with `from`; `from`'s `river` lost its last tile                                  |
| `addedKong`       | Someone's existing pung changed from `size: 3` to `size: 4`                                                      |
| `concealedKong`   | Someone's `melds` gained a `concealed` set                                                                       |
| `win`             | Someone's `win` appeared. Event type and payer come from `win.event` and `win.source`.                           |
| `payment`         | `ledger` gained an entry. Stored with names replaced by seat indices.                                            |
| `finished`        | `room.game` became `null` and `room.last` appeared                                                               |
| `gap`             | A transition cannot be explained by a single step above (e.g., reconnect after disconnect). Set `gap` to `true`. |

Duplicate snapshots with an unchanged `key` (e.g., broadcasts triggered by
someone disconnecting) do not generate events.

When a `gap` occurs, `river`, `melds`, and `ledger` remain complete, so tile
counts are unaffected. Only order-dependent inferences (such as "someone passed
on a certain tile") are affected and must have their confidence lowered.

### 3.3 Visible Tile Counting Algorithm

```
seen(t) = count in my hand
        + count in all players' rivers
        + count in all melds that have a tile (counted by size)
        + count in other won players' win.hand
        − adjustment
unseen(t) = 4 − seen(t)
```

Adjustment: when another player's `win.event` is `discard` or `afterKong`, the
winning tile still sits in the discarder's `river`, so subtract one `win.tile`
from `win.hand` to avoid double-counting. The `wins` array is never counted.

Other players' concealed kongs do not reveal their tile face before they win, so
`unseen` may overestimate by 4 copies. This is a known inaccuracy.

In rules version 3 (proposed; see [decisions.md](decisions.md) D-11), winning
players' hands are not revealed until the end of the hand. In that case, others'
`win` entries in the snapshot lack `hand`, `pattern`, and `melds`, and concealed
kong tiles stay hidden. The formula changes to: on another player's self-draw,
count only `win.tile` as 1 copy; on discard win, post-kong discard win, or
robbing the kong, that tile is already in the river or counted via the robbed
kong and is not added again. The rest of the winner's hand is treated as unseen
just like other opponents' hands.

Two additional fixes were discovered during H1 testing:

- While an added kong is awaiting claim responses, that tile is neither in hand
  nor in melds. Count `claim` as +1 during this window.
- A robbed kong tile appears only in the winner's `win.hand`. If multiple
  players rob the same kong, count it only once.

### 3.4 Cross-Hand Settlement Summary

`SeatState` is cleared after every hand. Because [Environment] in prompts still
needs numbers from the previous hand, the harness maintains a separate
settlement summary:

```python
@dataclass
class HandSummary:
    """Settlement figures from the previous hand. Stores only numbers and usernames, never tiles."""

    net: dict[str, int]              # Net score per username
    rank: dict[str, int]             # Rank per username
    paid: dict[tuple[str, str], int] # (payer, payee) -> total amount
```

- Source: `room.last` (`scores`, `players`, `ledger`) in the snapshot when a
  hand ends.
- Usernames are used strictly inside code to map to current seat indices and
  never enter prompts.
- Keeps only the most recent hand. Cleared when switching tables or opponents.

## 4. Tools (Proposal)

Tools are Python functions named in snake_case. Server field names, action
names, and event names are kept as-is.

| No. | Tool                     | Returns                                                                                                                                                                                           | Implementation                                                                             |
| --- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| 1   | `observe()`              | `SeatState`                                                                                                                                                                                       | Section 3                                                                                  |
| 2   | `legal_actions()`        | All currently legal actions (Section 5), each with an `id`, a Chinese label, and the message to send back                                                                                         | Expanded from `options` and `legalDiscards`                                                |
| 3   | `exchange_options()`     | Three-Tile Exchange candidates: for each suit with at least 3 tiles, the most suitable 3-tile groups to pass and post-exchange hand evaluation                                                    | harness                                                                                    |
| 4   | `missing_options()`      | Choose Missing Suit candidates: tile count, proto-meld count, and post-selection shanten for each suit                                                                                            | harness                                                                                    |
| 5   | `score_win(tile, event)` | Whether the win is legal, `pattern`, `base`, `roots`, `extra`, `amount`, and who pays                                                                                                             | Python port of `evaluate()`, returning the same field names as the server                  |
| 6   | `discard_report()`       | For each discardable tile: post-discard shanten (standard and Seven Pairs), useful tiles and unseen counts; if ready after discarding, winning tiles and `amount`; patterns still reachable       | harness; shanten excludes missing-suit tiles                                               |
| 7   | `waits()`                | When ready: each winning tile, unseen count, and corresponding `amount`                                                                                                                           | Calls `evaluate()` across all 27 tile types, matching server draw-settlement               |
| 8   | `pattern_paths()`        | Still-reachable patterns: their multiples, steps remaining to ready, and missing tiles                                                                                                            | harness search + `evaluate()`                                                              |
| 9   | `danger(tile)`           | Danger level and reasons for discarding this tile against each un-won opponent                                                                                                                    | Opponent model; see [agent-behavior.md](agent/agent-behavior.md) Section 5.3               |
| 10  | `act(id)`                | The message to send to the server (with current `key`)                                                                                                                                            | First verifies `id` is in `legal_actions()`                                                |
| 11  | `claim_report()`         | Shanten and needed tiles right now (at 13 tiles), after punging, and after konging; also covers concealed/added kongs on my turn                                                                  | harness; used by the pung/kong agent                                                       |
| 12  | `plan_check()`           | Minimum steps to ready under the current plan, approximate draws remaining, steps for alternative directions, and which red lights triggered                                                      | harness; used by the planner agent                                                         |
| 13  | `win_chances(actions)`   | Estimated win probability after each action: overall probability of eventually winning, and the self-draw share. Covers discard, pass, pung, and all three kongs; excludes win, exchange, missing | Monte Carlo simulation, `chance.py`; called by the lead agent via tool `win_chance` (D-30) |

### 4.1 Events for `score_win`

`event` uses server naming: `self` (self-draw), `discard` (discard win),
`replacement` (win on kong replacement), `afterKong` (win on post-kong discard),
`rob` (robbing the kong), `heaven` (Heavenly Hand), `earth` (Earthly Hand). When
estimating wait values, pass `null` to exclude event bonuses, matching the
server's Ready-Hand Check algorithm.

Payers: only the discarder for discard win and robbing the kong; every other
un-won player for self-draw, win on kong replacement, Heavenly Hand, and Earthly
Hand.

### 4.2 Exhaustive-Draw Figures

When the wall is running low, the analyzer also needs:

- `is_ready`: whether I am currently ready, i.e., `waits()` is non-empty.
- `best_wait`: the maximum `amount` I can win when ready (for Ready-Hand Check).
- `kong_income`: total kong payments I have received in `ledger` this hand (must
  be refunded if not ready).
- `is_pig`: whether I still hold missing-suit tiles (Flower Pig—pays 16 points
  to every un-won non-Flower-Pig player).

## 5. Complete Action Space

### 5.1 By Situation

| Situation                          | Snapshot Indicators                              | Legal Actions           | Conditions                                                         |
| ---------------------------------- | ------------------------------------------------ | ----------------------- | ------------------------------------------------------------------ |
| **Three-Tile Exchange**            | `phase: exchange`, `options: [exchange]`         | `exchange`              | Three tiles of the same suit that I actually hold                  |
| **Choose Missing Suit**            | `phase: missing`, `options: [missing]`           | `missing` 0, 1, 2       | Any suit; may choose a suit not held in hand                       |
| **My Turn**                        | `phase: discard`, `turn` is me                   | `win`                   | Deemed legal by server                                             |
|                                    |                                                  | `discard`               | Any tile in `legalDiscards`                                        |
|                                    |                                                  | `kong` (concealed kong) | Hold 4 identical non-missing-suit tiles, and wall is non-empty     |
|                                    |                                                  | `kong` (added kong)     | Have a pung of this tile, hold the 4th copy, and wall is non-empty |
| **After My Pung**                  | Same as above, but `options` is `[discard]` only | `discard`               | Cannot win or kong on this turn                                    |
| **Opponent Discard**               | `phase: claim`, `claimKind: discard`             | `pass`                  | Always available when other options exist                          |
|                                    |                                                  | `win`                   | Deemed legal by server                                             |
|                                    |                                                  | `kong` (exposed kong)   | Non-missing-suit tile, hold 3 copies, and wall is non-empty        |
|                                    |                                                  | `pung`                  | Non-missing-suit tile, hold 2+ copies, and wall is non-empty       |
| **Opponent Requesting Added Kong** | `phase: claim`, `claimKind: addedKong`           | `win` (rob), `pass`     | Deemed legal by server                                             |
| **I Already Won, or Not My Turn**  | `options` is empty                               | None                    | Send no message                                                    |

Notes:

- There is no chow.
- Starting in v2, players holding missing-suit tiles may still discard other
  suits, and may pung or kong other suits.
- When the wall is empty, only `win` or `pass` is allowed on a discard. The
  server also disallows pung in this case (see
  [architecture.md](architecture.md) Section 5.4 Q4).
- Multi-player claims are arbitrated centrally by the server: win > kong > pung.
  A pung or kong I submit may be canceled by someone else's win.
- Which tiles can be konged on my turn is not listed directly in the snapshot.
  The harness expands them using the conditions in the table above (Q3).

### 5.2 Output of `legal_actions()`

```json
{
    "key": "5f0c…/42",
    "situation": "claim.discard",
    "deadline": 1795800000000,
    "actions": [
        { "id": "a0", "label": "过", "message": { "action": "pass" } },
        { "id": "a1", "label": "碰 五条", "message": { "action": "pung" } },
        { "id": "a2", "label": "直杠 五条", "message": { "action": "kong" } }
    ]
}
```

- `situation` values: `exchange`, `missing`, `discard`, `discard.afterPung`,
  `claim.discard`, `claim.addedKong`.
- Each `id` is valid only within this single `key`.
- `act(id)` returns `message` plus `key`.
- Three-Tile Exchange can have many legal combinations. `legal_actions()` lists
  only the candidates chosen by `exchange_options()` (at most 3 groups per
  suit). This is the only case where the list is incomplete. Each candidate
  carries `then_missing`, `then_clear`, `distance_left`, and `useful`: which
  missing suit is closest after passing, how many tiles of that suit must still
  be discarded, how many tiles away from winning, and which tiles are useful
  (D-34).
- When the same `key` arrives again, the harness makes no new decision and sends
  nothing.

## 6. How Agents Use Tools

- **Precomputation (Approach A).** On each decision, the analyzer calls the
  tools first and places the resulting facts into each sub-agent's prompt.
  Sub-agents do not count tiles or compute scores themselves. Prompts never
  include code-computed rankings or composite scores.
- **LLMs cannot call `act()`.** Only the validator calls `act()`.
- **Sub-agents have no tools.** They receive text only and return JSON only.

## 7. Non-Decision Situations the Harness Must Handle

| Situation                                           | Snapshot Behavior                                          | Handling                                                           |
| --------------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------ |
| Four-way tile collision redeal                      | `redeals` increases; `phase` returns to `exchange`         | Clear this hand's events, counts, inferences, and cached decisions |
| My submitted action is canceled                     | Next snapshot omits my pung/kong; another player has `win` | State equals snapshot; no extra handling needed                    |
| Duplicate snapshot                                  | Same `key` as previous snapshot                            | Do not decide; do not send                                         |
| Server rejection                                    | Receive `error: invalidMove`                               | Log it, wait for next snapshot, do not resend                      |
| Timed out and auto-played by server                 | New snapshot shows an action I did not choose              | Record as `timeout`, count as failure                              |
| Others' discards, pungs, kongs, wins, score changes | Corresponding events                                       | Update state only                                                  |
| After I have won (including draw-time kong refunds) | `options` is empty; `ledger` keeps growing                 | Update state and scores only                                       |
| Hand ends                                           | `room.game` is `null`; `room.last` appears                 | Save settlement, clear per-hand memory, update run control         |
| Table with fewer than four players                  | `players` has fewer than 4 entries                         | All calculations use actual `len(players)`, never hardcode 4       |

## 8. Tests Tools Must Pass

Tests are run with `pytest`. T14 also requires Node or Bun to execute the
server's `scoring.js`.

| ID  | Test                                                                                                                                                                                                                                                                                     | Pass Criteria                                      |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| T1  | Rule verification cases: every case in RULES Section 11, run through `score_win` and `ledger`                                                                                                                                                                                            | All match expected results                         |
| T2  | Legal-list soundness: across random legal games, the server accepts every action in the list                                                                                                                                                                                             | 0 `invalidMove` across 10,000 hands                |
| T3  | Legal-list completeness: action-name set in list equals snapshot `options`; discardable tiles equal `legalDiscards`                                                                                                                                                                      | 100% match                                         |
| T4  | Ledger reconciliation: win payments predicted by the harness match subsequent `ledger` amounts                                                                                                                                                                                           | 0 mismatches                                       |
| T5  | Shanten stability: repeated computations on the same hand return identical results, and missing-suit tiles are never counted toward melds                                                                                                                                                | 0 discrepancies                                    |
| T6  | No false wins: "Win" appears in the list only when `win` is in `options`                                                                                                                                                                                                                 | 0 violations                                       |
| T7  | `SeatState` and prompts never contain others' hidden tiles, others' exchanged tiles, wall order, or usernames                                                                                                                                                                            | Property test on random games                      |
| T8  | Speed: `legal_actions()` + `discard_report()`                                                                                                                                                                                                                                            | p95 < 50 ms (target, to be measured)               |
| T9  | Scores: nominal scores (ledger `amount`) sum to 0 across the table; server-displayed `score` is never negative and table sum equals sum of `credit − debit` in the ledger                                                                                                                | 0 mismatches                                       |
| T10 | Idempotency: duplicate snapshots with the same `key` trigger at most one decision and one send                                                                                                                                                                                           | 0 duplicate LLM calls                              |
| T11 | Tile conservation: `seen ≤ 4` for every tile type; at hand end, verify `seen` against server archive                                                                                                                                                                                     | 0 mismatches                                       |
| T12 | Event reconstruction: replaying archived games as snapshot sequences yields events matching the archived decision order                                                                                                                                                                  | 0 mismatches                                       |
| T13 | Dropped snapshots: randomly dropping a subset of snapshots still produces accurate tile counts and sets `gap` to `true`                                                                                                                                                                  | 0 mismatches                                       |
| T14 | Differential test: 100,000 randomly generated hands (with melds and missing suits), comparing Python version hand-by-hand against server `scoring.js` `evaluate()`; RULES Section 11 cases also included                                                                                 | 0 mismatches. Re-run whenever `game/lib/` changes. |
| T15 | Win probability estimation: deterministic on the same snapshot; keeping ready scores higher than breaking ready; 0 when wall is empty; higher with more tiles left; never below exact fixed-wait self-draw probability; opponents always discard their missing suit; stops at time limit | Fixed test cases                                   |

## 9. Implementation Status (H1, 2026-11-28)

| Component                                                                                         | File (under `mahjong_harness/`)                          | Status                                                                                                                                          |
| ------------------------------------------------------------------------------------------------- | -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Tile utilities, Chinese tile names                                                                | `tiles.py`                                               | Done                                                                                                                                            |
| Port of `evaluate()`                                                                              | `scoring.py`                                             | Done, T14 passing                                                                                                                               |
| Shanten                                                                                           | `shanten.py`                                             | Done                                                                                                                                            |
| `SeatState`, events, visible tile counts                                                          | `state.py`                                               | Done                                                                                                                                            |
| `legal_actions()`, `act()`                                                                        | `actions.py`                                             | Done                                                                                                                                            |
| Tools 3–8, 11, and Section 4.2 figures                                                            | `tools.py`                                               | Done. `pattern_paths()` lists only Ordinary Hand, All Triplets, Seven Pairs, and Pure Suit                                                      |
| `danger()` (Tool 9), internal ranking                                                             | `analysis.py`                                            | Done (H2). Used only for fallback actions and baseline bots                                                                                     |
| `win_chances()` (Tool 13)                                                                         | `chance.py`                                              | Done (2026-11-29). Assumptions in D-30                                                                                                          |
| Gate                                                                                              | `gate.py`                                                | Done (H2)                                                                                                                                       |
| Validator                                                                                         | `validator.py`                                           | Done (H2). Actually exercised once H3 sub-agents are wired in                                                                                   |
| Main flow, fallback actions                                                                       | `harness.py`                                             | Done (H2). `Harness.on_state()` is the adapter entry point                                                                                      |
| Decision log                                                                                      | `decision_log.py`                                        | Done (H2)                                                                                                                                       |
| Baseline bots L0, L1, L2                                                                          | `bots.py`                                                | Done (H2)                                                                                                                                       |
| Local matches                                                                                     | `local_engine.py`, `local_match.py`, `engine_bridge.mjs` | Done (H2). Requires Node and team repo `game/`                                                                                                  |
| `plan_check()` (Tool 12)                                                                          | `tools.py`                                               | Done (H3)                                                                                                                                       |
| LLM client                                                                                        | `llm.py`                                                 | Done (H3). Real API not yet called                                                                                                              |
| Prompts                                                                                           | `prompts.py`                                             | Done (H3). All nine call types, with version numbers                                                                                            |
| Sub-agent orchestration, lead agent, rank summation, observer agent, plan review                  | `agents.py`                                              | Done (H3). Tested only with fake LLMs                                                                                                           |
| Cross-hand settlement summary (Section 3.4)                                                       | `harness.py`, `state.py`                                 | Done (H3). Implemented as `SeatState.previous_hand`, storing previous hand's net scores and who paid whom indexed by current seat               |
| Run control                                                                                       | `run_control.py`, `harness.py`                           | Budget cap and disabling LLM after 2 consecutive failures are done. Server auto-play on timeout is detected and logged (`source: server`, D-28) |
| Server connection (login, join room, send/receive, reconnect)                                     | `arena.py`, `factory.py`                                 | Done (D-27, D-28). Played full matches on both local and live servers; reconnect tested on a mock server                                        |
| Evaluation runner: seat rotation on same wall, per-group 95% CI, paired config comparison, pass^3 | `evaluation.py`, CLI in `tools/evaluate.py`              | Done (H5, D-32). On real models, only config A baseline (10 groups) has been run; B, D, and pass^3 have not been run yet                        |
| Evaluation configs B, D, "A without lead agent", and "A without defense advisor"                  | `variants.py`                                            | Done (H5, D-32). Tested only with fake LLMs                                                                                                     |
| Fixed wall dealing (with seed)                                                                    | `engine_bridge.mjs`, `local_match.py`                    | Done (H5). Local matches only; teammates' engine untouched                                                                                      |

`score_win()` returns three additional fields beyond the table: `payers` (who
pays), `income` (how much I receive), and `debits` (actual deduction per payer,
floored at 0 starting in v2).

`nominal_scores()` computes each seat's nominal net score for the current hand
from the ledger: every entry is counted in full by `amount`, may be negative,
and sums to 0 across the table. Prompts and [Environment] use this rather than
snapshot `score` (D-16).

Test results (local machine, 2026-11-28):

| Test                                      | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T1                                        | Scoring cases pass. Cases involving engine settlement are covered by the server's own tests.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| T2                                        | All 97,294 actions listed across 150 hands were accepted by the real engine. Another 1,000 hands played by baseline bots through the full harness (66,823 decisions) had 0 engine rejections. Not yet run to 10,000 hands.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| T9                                        | Every snapshot verified that nominal scores sum to 0; every hand end verified displayed scores are non-negative                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| T10                                       | Pass (duplicate snapshots trigger only one decision)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| T12                                       | Across 3 recorded hands, event sequences reconstructed independently by all four seats matched exactly; in live games, reconstructed play order matched the engine's accepted play order. Not replayed from server archives.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| T13, H-AC13                               | Randomly dropping one-third of snapshots in recorded games: every skipped step was flagged with `gap`, and visible tile counts matched the non-dropped run                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| H-AC11, H-AC12, H-AC17                    | Fixed test cases pass                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Server auto-play (D-28)                   | Real server with 1 s turn limit and one seat delayed 3 s per move: 21 auto-played moves, all detected; action counts across all four seats reconciled                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| H-AC14, H-AC22 to H-AC26                  | Pass with fake LLMs. Also played 60 hands with four seats using random-response fake LLMs: 4,366 decisions, 0 engine rejections                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| T3, T6, T7, T11                           | Verified on every snapshot across 150 hands; all pass                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| T4                                        | Event, amount, and payers matched the ledger across 236 wins: 167 discard wins, 59 self-draws, 6 post-kong discard wins, 3 robbed kongs, 1 win on kong replacement. Heavenly and Earthly Hand did not occur in play (covered by unit tests only).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| T5                                        | Pass                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| T8                                        | Median 7.5 ms, p95 14.8 ms (233 decisions)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| T14                                       | 100,000 random hands, 0 mismatches                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| H-AC18, H-AC19 (H5, 2026-11-29)           | Runner itself passes: 24 test decisions for baseline bot L1 and 20 for fake LLM, each answered 3 times—all legal, on time, zero fallbacks; intentionally buggy and intentionally slow deciders correctly flagged as failures. Real model: 374 decisions in config A baseline had median 4.0 s, 95th percentile 7.9 s, max 10.7 s—H-AC19 met on this sample. **Real-model pass^3 has not been tested yet**, so H-AC18 has no verdict yet for LLM agents                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Same wall (H5)                            | Dealing twice with the same seed yields identical four-player hands and wall; different seeds differ; omitting seed stays random. When the tested seat and opponents use the same bot, the four-hand group mean score is exactly 0                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Configs B, D (H5)                         | Fake LLM: B queries once per step; D queries twice, sums rankings when top picks differ, and never calls the lead agent; full agent's lead prompt includes both advisors' facts for each candidate. Six LLM configs each played 16 hands: 0 engine rejections, 0 fallback actions                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| H-AC28 (strength switch, D-37)            | Fixed test cases pass: switched moves never pick L1's top choice, are always legal, and do not call the model; wins are never altered; missing-suit tiles are still discarded first; deterministic for the same seed. Baseline bots `L1@senior` and `L1@novice` each played 48 hands with 0 engine rejections and progressively lower scores                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| H-AC29 (in-room auto-tiering, D-40, D-45) | Fixed test cases pass: human 10-hand mean rank ≥ 3.0 steps down one tier; ≤ 2.0 steps up one tier; 2.9 and 2.1 stay put; only the last 10 hands count; counter resets after crossing a threshold; mixed wins/losses stay put; 2 or 3 humans use narrower thresholds; counter resets if player count changes; hands with no humans are excluded; stops moving at tier boundaries (D-45). Room seat changes tier between hands and logs one line; ignores other AIs' chat. Daily spend cap aggregates costs across processes, disables LLM upon hitting the cap, and resets next day. `tests/test_room_seat.py` (15 tests), using fake deciders only, no real models                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| H-AC30 (chat agent, D-41)                 | Fixed test cases pass: messages > 30 chars, instruction-like text, or tile-probing questions skip the model and return canned lines; same message with two different hands produces a byte-identical prompt; self-hand commentary prompts contain nobody else's messages; no prompt contains tile names or usernames; model outputs with tile names, excessive length, links, prompt copying, or invalid format fall back to canned lines; regardless of model output, only `say` is sent; stops calling after per-hand cost cap; model failures never affect gameplay; replies to every human message and never to other AIs; messages naming a seat or player are answered only by that seat, otherwise AIs take turns (D-42). Alternate tile spellings (pinyin, English, symbol-separated, formal Chinese numerals) and rephrased instructions are also blocked (D-43). Normal chat replies all hand; if one person spams or repeats the same message, replies once with "leave me alone", then "I'm getting mad", then ignores them until they slow down; others unaffected; multiple AIs won't pile onto the same person (D-44). `tests/test_chat.py` (97 tests), fake models only |
| H-AC31 (adaptation evaluation, D-45)      | Fixed test cases pass: default schedule shifts one tier at a time; report counts hands needed to catch up after each shift, misses, and 0 hands when already at target tier; rank metrics exclude the first few hands of each segment; shifts leaving the stand-in tier are counted separately; comparison against fixed-tier controls uses distance from 2.5. On the real engine: same seed reproduces identical results; no tier shift before 10 hands; controls never shift; shortening the window triggers shifts. `tests/test_adaptation.py` (9 tests), bots only, zero API cost                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

Games in these tests were played by simple code-driven strategies, not by LLMs.
