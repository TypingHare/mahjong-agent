# Architecture: Sichuan Mahjong Agent Harness

**Status:** Proposal v0.4

**Date:** 2026-11-28

**Decisions:** [decisions.md](decisions.md)

**Rules:** `RULES.zh.md` at the team repository root (local mirror:
[RULES.md](RULES.md))

**Team design documents and specifications:** Course repository
`final-project/design/` (2026-11-12). This document references them using FR,
NFR, and AC IDs.

## Changes Since v0.3

- Updated the interface to match the server's real protocol: state snapshots,
  integer tile codes, and `game.key` (D-11).
- Chose Python for the harness (D-12). Win checking and scoring are ported from
  the server's `scoring.js` and verified with differential testing.
- Incorporated the team repository's development conventions (D-13).
- Updated latency, budget, and concurrency numbers to match the team
  specification (D-14).
- Three of the previous five interface questions have been answered; four new
  questions for the server owner have been added (Section 5.4).

## 1. Goal

Build an LLM agent that plays Sichuan Mahjong (Blood Battle to the End · Swap
Three). It understands the rules, remembers the hand, reads opponents, and
selects strong actions. Humans and agents can play at the same table, or four
agents can play against one another.

This repository covers only the **harness**—the internal decision-making system
of the agent. The web client, game server, and adapter are owned by teammates
(D-08).

## 2. Requirements

### 2.1 Functional Requirements

| ID  | Requirement                                                                                                                                                                                    | Team Spec    |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| F1  | Handle all decisions within a hand: Swap Three, choosing the missing suit, own turn, responding to another player's discard, and responding to an added kong.                                  | FR-2, FR-3   |
| F2  | Obtain all legal actions and required metrics (multiplier, roots, shanten, waits, danger) through tools.                                                                                       | FR-2         |
| F3  | The Gate only intercepts cases with no choice (`options` is empty or there is only one legal action) without calling the LLM. All other decisions go to the LLM, including whether to win.     | D-09         |
| F4  | When the LLM is needed, call up to 2 small agents in parallel. If their top choices differ, a lead agent (one LLM call) chooses the final action.                                              | FR-8         |
| F5  | Remember table state: discards, melds, missing suits, scores, remaining wall count, and who has already won. Recover after reconnecting.                                                       | FR-4         |
| F6  | Read opponents: the observer agent writes each opponent's traits into hand memory; code removes traits contradicted by the rules.                                                              | FR-5, FR-6   |
| F7  | Log every decision for evaluation and debugging.                                                                                                                                               | FR-10, NFR-7 |
| F8  | Properly handle non-decision events: suit-collision redeal, canceled actions, duplicate snapshots, already won, and hand end.                                                                  | FR-9         |
| F9  | Track the cost of every LLM call and stop calling once the budget is exceeded. Notify the operator on consecutive failures.                                                                    | FR-11        |
| F10 | Control playing strength with three tiers (D-35 to D-37). Agents added by the room owner on the web page adjust by only one tier between hands (D-40). The ten-level design is shelved (D-04). | Not in spec  |
| F11 | Maintain a "My Plan" note: set the direction when choosing the missing suit, and review it when a red flag triggers.                                                                           | FR-3         |

### 2.2 Non-Functional Requirements

| ID  | Requirement                | Target                                                                                                                                                                          | Team Spec   |
| --- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| N1  | Legality                   | 0 illegal actions and 0 invalid win declarations across all games.                                                                                                              | AC-2, AC-7  |
| N2  | Rule consistency           | Legal actions come directly from snapshots. The Python `evaluate()` matches the server's `scoring.js` hand-for-hand in differential testing; estimated payments match `ledger`. | NFR-1       |
| N3  | Reproducibility            | The same wall and the same sequence of actions produce the same hand.                                                                                                           | NFR-4       |
| N4  | Latency                    | 95% of decisions complete within 10 seconds. After 15 seconds, fall back to the backup policy. Decisions without LLM calls complete within 50 ms (to be measured).              | NFR-2       |
| N5  | Cost                       | 1 USD per hand, 20 USD per test batch (initial values). These are hard caps.                                                                                                    | NFR-3       |
| N6  | Information security       | Each seat sees only its own perspective. Prompts contain no other players' hidden tiles, player names, or chat messages.                                                        | FR-7, NFR-5 |
| N7  | Idempotency                | For a given `game.key`, decide once and send once.                                                                                                                              | FR-9        |
| N8  | Decoupled from game source | Code that connects to the server (the adapter) is separate from decision logic.                                                                                                 | NFR-6       |

### 2.3 Constraints

- At most 3 students, primarily developing with coding agents.
- Integration sprint on 2026-12-04; demo on 2026-12-11.
- LLM: an inexpensive GPT model (the exact model will be selected after
  small-scale trial runs).
- Language: Python 3.12 (D-12). Because the server is written in JavaScript, the
  harness cannot import its rule code directly.
- Development conventions: `AGENTS.md` and `.prettierrc.json` in the team
  repository (D-13).
- Course evaluation focus: feedback loops, context management, multi-agent
  collaboration, evaluation, and safety.

## 3. Overview

```mermaid
flowchart LR
    subgraph Game["game workspace (completed)"]
        UI["Web client"]
        SRV["Server: engine.js, scoring.js"]
    end
    AD["Adapter: login, WebSocket, room commands"]
    subgraph H["harness workspace (one per seat)"]
        TRK["State tracker + tools"]
        GATE{"Gate"}
        AN["Analyzer"]
        AG["Playing small agents: planner, attack, defense, pung/kong"]
        OBS["Observer agent"]
        MEM[("Hand memory: opponent impressions, my plan")]
        DEC["Lead agent: decides when top picks differ"]
        VAL["Validator"]
    end
    LLM["LLM API"]
    LOG[("Decision logs .data/")]

    UI <--> SRV
    SRV <-- "WebSocket: snapshots and actions" --> AD
    AD -- "room.game snapshot" --> TRK
    TRK --> GATE
    GATE -- "Two or more legal actions" --> AN
    GATE -- "Only one legal action" --> VAL
    AN --> AG
    AG <--> LLM
    TRK --> OBS
    OBS <--> LLM
    OBS -- "Writes opponent impressions" --> MEM
    AG -- "Planner writes plan" --> MEM
    MEM -- "Read-only" --> AG
    AG --> DEC
    DEC --> VAL
    VAL -- "One action message" --> AD
    VAL --> LOG
    SRV -. "Differential test verifies evaluate()" .-> TRK
```

**Key convention:** The harness's state always equals the latest snapshot sent
by the server. A submitted action does not take effect until confirmed by the
next snapshot, because it can be canceled by another player's win (RULES Section
8).

## 4. Components

| Component             | Responsibility                                                                                                                                                                                               | Location                      |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------- |
| Web client            | Interface for human players.                                                                                                                                                                                 | `game/app/`                   |
| Game server           | Dealing, Swap Three, choosing missing suit, adjudication, settlement, and match logs.                                                                                                                        | `game/server.js`, `game/lib/` |
| Adapter               | Register or log in, maintain WebSocket connection, send room commands, pass snapshots to the harness, and send harness messages to the server.                                                               | Adapter owner                 |
| State tracker & tools | Store the latest snapshot, diff snapshots to derive events, and provide the tools in [agent-tools.md](agent-tools.md).                                                                                       | harness                       |
| Gate                  | Check whether there is an actual choice. Skip the LLM when there is no choice.                                                                                                                               | harness                       |
| Analyzer              | Run all tools on behalf of the small agents, assemble facts, decide which small agents to invoke, and keep an internal ranking for backup actions.                                                           | harness                       |
| Playing small agents  | Planner, attack, defense, and pung/kong. Each answers one narrow question and returns a small JSON payload.                                                                                                  | harness                       |
| Observer agent        | Does not play tiles. Observes once per round and records what each opponent appears to be building.                                                                                                          | harness                       |
| Hand memory           | Two whiteboards: opponent impressions (writable only by the observer agent; code may only delete entries) and my plan (writable only by the planner). Other agents have read-only access. Cleared each hand. | harness                       |
| Lead agent            | Makes the final trade-off (one LLM call) when two small agents disagree on their top choice. If it fails, code sums the rankings.                                                                            | harness                       |
| Validator             | Checks format and legality only. Falls back to the backup action on invalid output, timeout, or total failure.                                                                                               | harness                       |
| Runtime control       | Budget tracking, failure counting, and operator notifications.                                                                                                                                               | harness                       |
| Strength control      | Three-tier switch (D-37); room agents automatically adjust tier between hands (D-40).                                                                                                                        | harness                       |
| Baseline bots         | Server auto-play, tile-efficiency-only, and full analyzer (no LLM).                                                                                                                                          | harness                       |

Detailed behavior of each component is specified in
[agent-behavior.md](agent/agent-behavior.md).

## 5. Harness Interfaces with Server and Adapter

The server code is the source of truth for the interface (D-11). Full field
descriptions are in [agent-tools.md](agent-tools.md).

### 5.1 What the Adapter Passes to the Harness

Each time a message with `type` equal to `state` arrives, the adapter calls:

```python
async def on_state(state: dict) -> dict | None:
    """Process a complete snapshot sent by the server.

    Return the action message to send to the server, or None if no action is needed.
    """
```

The harness reads only `state["room"]["game"]` (this seat's perspective) and
`state["room"]["last"]` (the previous hand's settlement). It does not read names
in `state["name"]`, `rooms`, or `members` for decision-making.

If the adapter is also written in Python, this is an in-process function call.
If the adapter uses another language, the two sides exchange newline-delimited
JSON over a local channel: the adapter sends a snapshot, and the harness replies
with an action message or `null`.

### 5.2 What the Harness Returns to the Adapter

A single server message, for example
`{ "action": "discard", "tile": 13, "key": "<game.key>" }`. The adapter forwards
it verbatim.

When the server rejects a move, it sends
`{ "type": "error", "error": "invalidMove" }`. The adapter passes this to the
harness for logging. The harness waits for the next snapshot and does not
resend.

### 5.3 Questions Already Answered by the Code

| Previous Question                                             | Answer                                                                                                                                                                                                                                                                                                                                                                                                          | Evidence                                  |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| Are pung and the post-pung discard one decision or two?       | Two. After a successful pung, the game enters the `discard` phase, where `options` contains only `discard`.                                                                                                                                                                                                                                                                                                     | `settle()` and `options()` in `engine.js` |
| Do I still receive messages when I have no available actions? | Yes. A snapshot is sent on every state change, with an empty `options`.                                                                                                                                                                                                                                                                                                                                         | `broadcast()` in `server.js`              |
| What are the time limits, and what happens on timeout?        | Swap Three, choosing missing suit, and own turn: 60 seconds; responses: 20 seconds (configurable in `.env`). Snapshot `deadline` gives the cutoff timestamp. On timeout, the server auto-plays: Swap Three picks a random suit with at least 3 tiles; missing suit picks the suit with the fewest tiles; responses always `pass`; own turn discards a random legal tile. It never wins or kongs on your behalf. | `automatic()` in `engine.js`              |
| What is the tile encoding?                                    | Integers 0–26 (D-11).                                                                                                                                                                                                                                                                                                                                                                                           | `scoring.js`                              |
| Can the harness call the rule module directly?                | No, they are in different languages. Legal actions do not need it (they are already in the snapshot). Win checking and scoring are ported to Python as `evaluate()` and verified via differential testing.                                                                                                                                                                                                      | D-12                                      |

### 5.4 New Questions for the Server Owner

**Update (2026-11-28 evening):** The server upgraded to rules version 2 (D-16).
The latest wording of these questions is in
[team-questions.md](team-questions.md): Q2 is no longer urgent, and Q4 now has
two additional discrepancies.

| ID  | Question                                                                                                                              | Why It Is Needed                                                                                                                                         |
| --- | ------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q1  | Can `deal(names, dealer)` accept an optional wall parameter?                                                                          | Evaluation rotates the tested agent through all 4 seats on the same wall (NFR-4, AC-6). Currently the wall is always shuffled randomly.                  |
| Q2  | Can you provide a headless batch-match entry point (e.g., a script that starts a table, deals, and outputs each seat's view as JSON)? | Because the harness is in Python, it cannot drive `engine.js` in-process. Local batch games currently have to go through the real server, which is slow. |
| Q3  | Can `kongs()` be exported, or can `legalKongs` be added to the snapshot?                                                              | Currently the harness computes which tiles can be konged on its own, which may diverge from the server's judgment.                                       |
| Q4  | Pung is disallowed when the wall is empty, and games can start with 2–3 players. Are both intentional?                                | `RULES.zh.md` only states "no kong when no replacement tile remains" and "four players". Evaluation uses 4-player tables only.                           |

### 5.5 Questions for the Adapter Owner

1. What language will the adapter use? If Python, it calls `on_state()` directly
   in the same process. Otherwise, both sides need to agree on the local channel
   described in Section 5.1.
2. Where are the agent account usernames and passwords stored? Proposal: keep
   them in the adapter's `.env`, completely untouched by the harness.
3. Should agent usernames share a common prefix (e.g., `bot_`) so human players
   can identify them? The team design document requires AI players to be clearly
   labeled.
4. Reconnection (close codes 4001, 4002) is handled by the adapter. The first
   snapshot after reconnecting is passed to the harness as usual.

## 6. Security and Fairness

| Risk                               | Control                                                                                                                                                            |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Hidden information leaked to agent | The harness receives only seat-perspective snapshots. The server omits other players' hands, concealed kong tile faces, and wall order. Test T7 checks this.       |
| Debug log leakage                  | Server `DEBUG=1` prints private hands. Neither the harness nor small agents read server logs or `game/.data/`.                                                     |
| Spectator view leakage             | Agents connect only as seated players, never as spectators.                                                                                                        |
| Illegal action or invalid win      | Agents may choose only from `legal_actions()`. The Validator falls back to the backup action on failure. The server validates again.                               |
| Prompt injection                   | Prompts include only seat indices—no usernames or chat text. Model-generated text is treated strictly as data, never as instructions.                              |
| Collusion between agent seats      | Each agent seat has its own harness instance, memory, and LLM context, with nothing shared.                                                                        |
| Excessive small-agent privileges   | Small agents have no tool, file, network, or action-sending privileges. Only the Validator can produce an action message.                                          |
| Unfair strength adjustment         | The controller adjusts only the agent's overall tier, never targets an individual player, and adjusts only between hands; evaluation uses fixed tiers only (D-40). |
| Credential leakage                 | The LLM API key is read only from `.env` and never enters prompts, logs, or git. Game account passwords stay inside the adapter only.                              |
| Duplicate actions                  | At most one message is sent per `game.key`. The server also rejects stale `key` values.                                                                            |

## 7. Configuration, Logging, and Reproducibility

### 7.1 Configuration

Following `game/`'s practice: use `python-dotenv` to read `.env` at the
workspace root, document every variable in `.env.example`, validate on startup,
and exit with an error if any variable is invalid.

| Variable (Proposed)                                               | Meaning                                                                                                                               |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `OPENAI_API_KEY`                                                  | LLM API key                                                                                                                           |
| `MODEL`                                                           | Model name                                                                                                                            |
| `REASONING_EFFORT`                                                | Reasoning effort: `none`, `minimal`, `low`, `medium`, `high`, or blank to omit the parameter. Initial value `none` (measured in D-20) |
| `INPUT_PRICE_USD_PER_MTOK`                                        | Model input price in USD per 1M tokens, used for budget accounting                                                                    |
| `OUTPUT_PRICE_USD_PER_MTOK`                                       | Model output price in USD per 1M tokens                                                                                               |
| `LEAD_MODEL`                                                      | Stronger model used for the lead agent and "win or wait" decisions (D-23)                                                             |
| `LEAD_REASONING_EFFORT`                                           | Reasoning effort for `LEAD_MODEL`; initial value `low`                                                                                |
| `LEAD_CALL_TIMEOUT_MS`                                            | Single-call timeout for `LEAD_MODEL`; initial value `5000`                                                                            |
| `LEAD_INPUT_PRICE_USD_PER_MTOK`, `LEAD_OUTPUT_PRICE_USD_PER_MTOK` | Token pricing for `LEAD_MODEL`                                                                                                        |
| `CALL_TIMEOUT_MS`                                                 | Single LLM call timeout; initial value `3000`                                                                                         |
| `DECISION_BUDGET_MS`                                              | Total time limit for one decision; initial value `10000`                                                                              |
| `GAME_BUDGET_USD`                                                 | Cost cap per hand; initial value `1`                                                                                                  |
| `BATCH_BUDGET_USD`                                                | Cost cap per test batch; initial value `20`                                                                                           |
| `BACKUP_POLICY`                                                   | `1` allows using the backup action; `0` takes no action and lets the server time out and auto-play                                    |
| `ENVIRONMENT`                                                     | `1` includes the `[Environment]` section in prompts; `0` omits it for evaluation ablations                                            |
| `OBSERVER`                                                        | `1` uses the observer agent to write opponent impressions; `0` substitutes a two-line checklist                                       |
| `STRENGTH`                                                        | Strength tier: `top`, `senior`, `novice`; defaults to `top` if omitted (D-37)                                                         |
| `STRENGTH_OWN_ERROR`                                              | The agent's own error share relative to L1 (in `[0, 1)`); the switch adds only the remaining gap; defaults to `0` if omitted          |
| `CHAT`                                                            | Table chat mode: `fixed` preset lines (default, zero cost), `llm` chat agent generated by a model (D-41), or `off` silent             |
| `CHAT_HAND_BUDGET_USD`                                            | Per-hand chat cost cap when `CHAT=llm`; defaults to `0.05` if omitted                                                                 |

### 7.2 Logging

- **Match logs:** Saved by the server in `game/.data/games/`, containing each
  deal's wall, all decisions, and payment ledgers. Read only by evaluation
  scripts after the match ends.
- **Decision logs:** Written by the harness in its own workspace under
  `.data/decisions/`, one JSON file per hand using the server's naming format
  `YYYYMMDD-HHmmss_<room_id>_<seat>.json`. One record per decision:
    - `key`, rules version, seat index, decision type, and input hash
    - `source`: `gate` (Gate rule), `llm` (small agents, plus lead agent when
      top choices differ), `backup` (backup action), or `bot` (baseline bot)
    - Analyzer candidates and metrics
    - Each small agent's prompt ID, raw output, parsed result, latency, token
      counts, and cost
    - `decided_by` (`single`, `agree`, `lead`, `rank_sum`), validation result,
      final outgoing message, and whether the server accepted it
- `.data/` is excluded from git.

### 7.3 Reproducibility

Replaying the same wall with the same sequence of actions yields the same hand
and identical scores. Fresh LLM calls may choose different actions (NFR-4). This
depends on Q1 in Section 5.4.

Local matches already achieve this (H5, D-32): `engine_bridge.mjs` accepts a
seed when dealing, so the same seed and dealer always deal the same wall, making
full baseline-bot hands replayable. Evaluation results are stored in
`.data/evaluation/`, one JSON file per run containing the seed, per-hand
results, and summary. The online server still depends on Q1.

## 8. Deferred Questions

- Who owns optional chat (FR-12) and the "off-the-shelf production harness
  comparison run" (FR-8) from the team specification. They are outside the scope
  of this document.
- Which parts must be swapped to support other Mahjong variants (the rules
  module and Analyzer; the Gate, lead agent, and Validator should remain
  reusable).
