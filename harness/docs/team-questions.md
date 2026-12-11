# 8 Questions for Teammates

**Status:** Not sent

**Date:** 2026-11-28

**Source:** [architecture.md](architecture.md) Sections 5.4 and 5.5

**Basis:** Team repository `game/`, commit `9340dfa` (2026-11-28), rules version
`sichuan-blood-battle-2`.

**Update (2026-11-28 evening):** The server upgraded to rules version 2.
Question 2 was revised: I can already run local matches by executing `engine.js`
directly with Node (`mahjong_harness/local_match.py`), so a batch-match entry
point is no longer needed. Question 4 now includes two more discrepancies (c and
d). The table and message below have been updated.

## For the Server Owner (James)

| #   | Question                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Why It Is Needed                                                                                                                                                                                             | Latest Needed By |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------- |
| 1   | Can `deal(names, dealer)` accept an optional wall parameter?                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Evaluation rotates the tested agent across all 4 seats on the same wall to cancel out luck. Currently the wall is randomly shuffled every time. **This is the most important item.**                         | H5 (Dec 3)       |
| 2   | Can the snapshot-building code in `server.js` (the `game` portion inside `snapshot()`) be exported as a function?                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | I am already running local matches by calling `engine.js` directly with Node, and it works. However, I copied the snapshot format from `server.js`, so if the server changes I won't notice. **Not urgent.** | H5 (Dec 3)       |
| 3   | Can `kongs()` be exported, or can `legalKongs` be added to the snapshot (like `legalDiscards`)?                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | The snapshot only says "kong is allowed" without listing which tiles can be konged. Computing it inside the harness risks diverging from the server's judgment.                                              | H1 (Nov 30)      |
| 4   | There are four differences between `RULES.zh.md` and the code (version 2)—which side is authoritative? a) Pung is disallowed when the wall is empty (the rules only disallow kong). b) Games can start with 2–3 players (the rules specify 4 players). c) The rules require discarding missing-suit tiles first if held, whereas the code now allows discarding any tile. d) The rules require scores to sum to 0, whereas the code currently floors scores at 0. Is that display-only, or do losing players genuinely not lose points? The harness currently calculates full zero-sum wins and losses. | I am following the code for now. The rules document needs to be updated by the rules author, otherwise docs and evaluation will be out of sync.                                                              | ASAP             |

## For the Adapter Owner

I am assuming Vincent owns the adapter because James wrote the server. This has
not been verified.

| #   | Question                                                                                                                         | Why It Is Needed                                                                                                            |
| --- | -------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| 5   | What language will the adapter be written in?                                                                                    | If Python, it can call `on_state(state)` directly in the same process. Otherwise, we need to agree on how to exchange JSON. |
| 6   | Where should the agent accounts' usernames and passwords be stored?                                                              | I suggest keeping them in the adapter's own `.env`, so the harness never touches them.                                      |
| 7   | Should agent usernames share a uniform prefix (e.g., `bot_`)?                                                                    | So human players can tell which seats are AI. The team design document requires AI players to be clearly labeled.           |
| 8   | Can the adapter handle reconnection (close codes 4001, 4002) and pass the first post-reconnect snapshot to the harness as usual? | Clarifies which side owns reconnection handling.                                                                            |

## Ready-to-Copy Message

```text
@James @Vincent I've updated the harness design docs to match the game/ protocol (snapshot in, one action message out, tiles as integers 0–26, actions carrying game.key). The harness is in Python, and the state tracker and tools are already implemented for rules version 2. Win checking and scoring have been cross-checked against scoring.js over 100,000 random hands with matching results. I have 8 questions to confirm with you:

[For James: Server]

1. Can deal(names, dealer) accept an optional wall parameter?
   For evaluation I want to rotate the tested agent across all 4 seats on the same wall to cancel out luck. Currently the wall is randomly shuffled every time. This one is the most important.

2. Can the snapshot-building code in server.js (the game section of snapshot()) be exported as a function?
   I'm currently running local matches by calling engine.js directly with Node and it works, but I copied the snapshot format from server.js, so I won't know if you change it. Not urgent.

3. Can kongs() be exported, or can legalKongs be added to the snapshot (like legalDiscards)?
   Right now the snapshot only tells me "kong is allowed" without saying which tile, so I have to compute it myself and risk diverging from the server.

4. There are four differences between RULES.zh.md and the code (version 2). I'm following the code for now, and the rules doc needs an update:
   a) Pung is disallowed when the wall is empty (the rules only disallow kong)
   b) Games can start with 2–3 players (the rules specify 4 players)
   c) The rules require discarding missing-suit tiles first if held, while the code allows discarding any tile
   d) The rules require scores to sum to 0, while the code floors scores at 0. Is that only to hide negative numbers in the UI, or do losing players genuinely not lose points? I'm calculating full wins and losses for now.
   My evaluation will only use 4-player tables.

[For Vincent: Adapter]

5. What language will the adapter use?
   If it's Python, it can call my on_state(state) directly in the same process. Otherwise, we'll need to agree on how to pass JSON.

6. Where should the agent accounts' usernames and passwords live?
   I suggest putting them in the adapter's own .env so the harness doesn't touch them at all.

7. Should agent usernames use a consistent prefix (e.g., bot_)?
   That way human players can tell which seats are AI, as required by the design doc.

8. Can the adapter handle reconnection (close codes 4001, 4002) and pass the first snapshot after reconnecting to the harness as usual?

Also a quick note: James's game/tests/network.test.js has ~40 lines of login + WebSocket client code that could serve as a reference for the adapter.
```

## Response Log

Fill in responses here once received, and update
[architecture.md](architecture.md) Section 5.

| #   | Response | Date |
| --- | -------- | ---- |
| 1   |          |      |
| 2   |          |      |
| 3   |          |      |
| 4   |          |      |
| 5   |          |      |
| 6   |          |      |
| 7   |          |      |
| 8   |          |      |
