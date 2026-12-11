# Design Doc: AIsMaster Sichuan Mahjong Agent and Harness

**Team:** Vincent Lai, Jamie (Chengming) Ye, and James (Zhuojian) Chen

**Status:** Final revised design, December 10, 2026 (updated from the November
12, 2026 draft to reflect the implemented architecture, protocols, and
evaluation results)

**Requirements and acceptance criteria:** [Specification](spec-template.md)

## Context and scope

We built and evaluated a **multi-agent Sichuan Mahjong decision system and
harness** for Sichuan Blood Battle with opening tile exchange
(_血战到底·换三张_, rules version `sichuan-blood-battle-3`). The agent observes
only its own concealed hand and public table state, computes deterministic hand
features, consults specialized LLM advisors, validates every output against an
allowlist of legal moves, and submits verified actions within real-time
deadlines and strict spending limits.

The repository is organized into six workspaces (plus human-maintained `docs/`):

- [`game/`][game-readme] — Playable Next.js + Node/Bun WebSocket Mahjong arena
  (`game/server.js`), canonical rules engine (`game/lib/engine.js`,
  `game/lib/scoring.js`), seat-scoped state projection
  (`game/lib/player-view.js`), and idempotent action receipts
  (`game/lib/action-receipts.js`).
- [`harness/`][harness-claude] — Our Python 3.12 multi-agent decision harness
  (`harness/mahjong_harness/`), WebSocket adapter (`arena.py`, `room_seat.py`),
  adaptive strength controller (`strength.py`, `adaptation.py`), isolated chat
  agent (`chat.py`), and decision-level `pass@k` evaluator
  (`harness/tools/evaluate.py`).
- [`harness_baseline/`][baseline-readme] — Minimal single-agent LLM baselines
  (rules-only and clear-first) used to measure the full harness's net effect on
  matched 100-game runs.
- [`bot/`][bot-readme] — Rule-based benchmark opponents (`Simple`, `To-G`,
  `Joaquin`, `Ebony`) connected over the same WebSocket/engine interfaces.
- [`eval/`][eval-readme] — Duplicate-deal tournament runner
  (`eval/tournament.mjs`), independent replay verifier (`eval/evaluate.mjs`),
  Ebony action-agreement replay (`eval/agreement.mjs`), 12-case red-team suite
  (`eval/red_team_suite.py`), and published run records (`eval/results/`,
  `eval/demo/`, `eval/red-team/`).
- [`prompt-injection-eval/`][pi-report] — 100-position live `gpt-5.4-nano` chat
  prompt-injection replay study and automated chat security checks.

## Goals and non-goals

**Goals**

- Play `sichuan-blood-battle-3` accurately with zero illegal moves and exact
  scoring parity between the JS game server and Python harness.
- Separate deterministic computation (legal moves, shanten, live waits, scoring,
  fixed void-suit clearing) from LLM strategic judgment.
- Combine specialized offensive and defensive reasoning through a multi-agent
  hierarchy with semantic Lead arbitration and background opponent modeling.
- Run identically in the live browser arena and headless evaluation harnesses
  under strict latency (< 10 s p95, 15 s cap) and budget guards.
- Verify performance honestly through separated eval/test splits, cross-model
  `pass@1`/`pass@5`/`pass^5`, architecture ablations, anti-cheating replay, and
  automated red-teaming.
- Offer optional Sichuan-dialect table chat and adaptive difficulty tiers
  without compromising gameplay integrity or private state.

**Non-goals**

- Supporting Mahjong variants outside `sichuan-blood-battle-3`.
- Training new foundation models or claiming superhuman play over specialized
  rule engines (Ebony).
- Running a separate Claude Code CLI production-harness evaluation arm
  (evaluated direct multi-model OpenAI API harnesses and ablations instead).
- Giving any LLM worker access to hidden opponent hands, future wall tiles,
  shell/filesystem tools, or gameplay submission credentials.
- Multi-machine cloud orchestration, payments, or large-scale external human
  studies.

## The actual design

The system separates **game ownership** (`game/`), **deterministic seat state &
rules tooling** (`state.py`, `actions.py`, `shanten.py`, `scoring.py`,
`tools.py`, `gate.py`), **multi-agent LLM reasoning** (`agents.py`,
`prompts.py`, `variants.py`, `chance.py`), **safety/cost control**
(`validator.py`, `run_control.py`), and **optional table talk** (`chat.py`,
`table_talk.py`).

Unlike our November 12 draft—which proposed two identical complete workers
combined by rank-sum—the implemented primary architecture (**Configuration `A`,
prompt version `h3.8`**) uses **role-specialized parallel advisors plus a
stronger semantic Lead arbitrator**, supported by two non-blocking background
memory writers (`observer` and `review`). We retained the homogeneous
single-agent (`B`), two-copy rank-sum (`D`), and no-lead rank-sum (`A-lead`)
architectures in `variants.py` for controlled ablations.

### System-context diagram

```mermaid
flowchart LR
    U["Human Player (Browser)"] <--> G["Game Server (game/server.js)"]
    E["Offline Eval & Tournaments (eval/ & evaluate.py)"] <--> AD["Seat Adapter / EngineBridge"]
    G <-->|WebSocket + Cookie Auth + actionId Receipts| AD

    AD -->|playerView only| ST["SeatState + LeakError Guard"]
    ST --> LA["legal_actions() + Gate + Fixed Clear-First"]
    LA -->|0 or 1 option / void clear| ACT["act() Allowlist Builder"]
    LA -->|>= 2 strategic choices| STR["StrengthDecider / AdaptiveStrength"]

    STR -->|Normal turn| DEC["LLMDecider (Config A, h3.8)"]
    ST -.->|Async background| OBS["Observer Agent (Opponent Notes)"]
    ST -.->|Async red-light trigger| REV["Planner Review (Hand Plan)"]
    OBS -.-> ST
    REV -.-> ST

    DEC -->|Opening / Win| ONE["Single Role: exchange / missing / win"]
    DEC -->|Discard or Claim| ATK["Attack / Claim Advisor"]
    DEC -->|When under_threat| DEF["Defense Advisor"]

    ATK --> VAL["validator.py (Allowlist + 1x Repair)"]
    DEF --> VAL
    ONE --> VAL

    VAL -->|Agree or Single| ACT
    VAL -->|Disagree| LEAD["Lead Arbitrator (LEAD_MODEL + win_chance)"]
    LEAD -->|Valid| ACT
    LEAD -->|Fail / Timeout| RS["Rank-Sum / L1 Backup"]
    RS --> ACT

    RC["RunControl + MeteredClient (Budgets & Circuit Breaker)"] <--> DEC
    RC <--> OBS
    RC <--> REV
    ACT -->|Verified legal frame| AD
    ACT --> LOG["DecisionLog (JSONL)"]

    G -.->|Public room.talk & table facts only| CHAT["ChatAgent / TableTalk (Isolated: say / toss)"]
    CHAT -.->|Text only; no act() path| G
```

_(Note: `mahjong-agent-architecture.png` in this folder depicts the earlier
November 12 two-homogeneous-worker concept prior to the role-specialization and
Lead-arbitrator redesign shown above.)_

The **adapter boundary** (`arena.py` / `room_seat.py` for live WebSockets;
`local_engine.py` / `engine_bridge.mjs` for headless evaluation) translates
snapshots into `Harness.on_state(frame)` calls and sends back only the single
action dict produced by `act()`. Strategy code never depends on the browser or
network transport.

### Knowing the rules and calculating hand strength

All game rules are defined by `sichuan-blood-battle-3`
([RULES.zh.md][rules-doc], `game/lib/engine.js`, `game/lib/scoring.js`). The
harness enforces two hard invariants:

1. **Code owns legality and arithmetic.** `actions.py` enumerates every legal
   action ID (`a0`, `a1`, …) directly from the server snapshot (`options` and
   `legalDiscards`). `win` is included **only** when the server explicitly
   offers `win` in `options`.
2. **Verified scoring parity (T14).** `mahjong_harness/scoring.py` ports
   `game/lib/scoring.js` to Python and is checked against the JS engine via
   differential test T14 across **100,000 / 100,000** random hands with zero
   mismatches.

Deterministic helpers (`shanten.py`, `tools.py`, `analysis.py`) compute exact
tile counts, shanten (distance to tenpai), live unseen waits, pattern paths
(`ordinary`, `triplets`, `pairs`, `pure`), and danger heuristics from visible
information only. Prompts receive **structured facts only** — never internal
numeric heuristics or bot rankings (decision D-15), and candidates are presented
in deterministic tile order.

### Remembering the game and understanding opponents

`SeatState` (`state.py`) maintains three clearly separated layers per seat:

| Layer                 | Contents                                                                                                                    | Source / Guarantee                                                                       |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| **Permitted facts**   | Own hand, public rivers, face-up melds, missing suits, nominal ledger scores (`nominal_scores()`), remaining wall, winners. | Rebuilt from server `playerView`; raises `LeakError` if any opponent hand or wall leaks. |
| **Computed features** | Shanten, live waits, discard/claim reports, remaining unseen counts, active opponents, flow facts.                          | Pure deterministic Python functions (`tools.py`, `shanten.py`).                          |
| **Revisable notes**   | Up to 2 `OpponentNote` entries per opponent (`flush`, `triplets`, `other`, `ready`, `not_ready`, ≤ 40 chars) + own `Plan`.  | Written asynchronously by `observer` / `review` agents; never overwrite facts.           |

Usernames are stripped before entering `SeatState` or any gameplay prompt;
opponents are referenced exclusively by relative table position (`下家` / `对家`
/ `上家`, verified by `RT-03` and `test_h_ac17`). If `observer` fails twice in a
row (`OBSERVER_FAILURES = 2`), the harness falls back to a deterministic
two-line code checklist.

### Example: a possible bamboo full flush

When an opponent declares dots as their missing suit and discards multiple
character tiles, `SeatState` records those public events and `observer` may add
a revisable `flush` note indicating a possible bamboo concentration. When
`under_threat()` is true (any active opponent holds a meld or we have ≥ 4
discards), the `defense` advisor receives the `【其他玩家】` summary and
per-candidate safety facts (river sightings, suit exposure, melds) alongside the
`observer` notes.

If that opponent later claims a face-up character meld, the public meld record
updates immediately, contradicting a bamboo-only full flush. Meanwhile, `attack`
evaluates our own hand progression and live tiles independently. If `attack`
prefers discarding a dangerous bamboo tile for speed while `defense` recommends
a safer alternative, `lead` arbitrates using both rankings, explanations, and
optional `win_chance` Monte Carlo estimates.

### How one decision is made

Every `state` frame entering `Harness.on_state(message)` follows a strict
pipeline:

1. **State update & leak check:** `SeatState.update(message)` ingests the frame,
   checks for illegal hidden-state fields (`LeakError`), and triggers background
   `observer` / plan-`review` updates without blocking.
2. **Gate & deduplication:** `legal_actions()` builds the allowlist. `gate()`
   immediately returns `None` (no action owed) or emits the sole legal move
   (`source="gate"`, \$0 cost). Duplicate snapshots sharing an already-decided
   `game.key` are suppressed (`None`, verified in `RT-10`) unless resending an
   unacknowledged move after a reconnect.
3. **Fixed rule & strength switch:** If holding tiles of the declared missing
   suit on a discard turn, the deterministic clear-first rule plays immediately
   at \$0 cost (ablatable via `A-fixed`). When running under `StrengthDecider`
   (`senior` or `novice`), calibrated non-win mistakes are injected by code
   (`source="strength"`) without calling the LLM.
4. **Role routing & parallel execution:** `LLMDecider.decide()` picks roles:
    - `exchange` or `missing` → single planning advisor (using full decision
      budget minus 1 s margin, since no second stage follows).
    - `win` offered → `win` advisor on stronger `LEAD_MODEL`.
    - `discard` or `claim` → `attack` (on `MODEL`) or `claim` (on `LEAD_MODEL`)
      in parallel with `defense` (when `under_threat()` is true).
5. **Validation & bounded retries:** Each advisor returns structured JSON
   ranking up to 3 candidate IDs with Chinese reasoning (`why`) and confidence.
   `validator.py` verifies exact membership in `legal_actions()`. Invalid JSON
   or unknown IDs get 1 format-repair call; transient API errors (`LLMError`)
   get 1 budget-aware retry if remaining decision time permits.
6. **Arbitration & fallback:** If one advisor ran or both agree on top choice,
   that move is chosen immediately. On disagreement, `lead` (`LEAD_MODEL`)
   arbitrates and may invoke the `win_chance` Monte Carlo tool (`chance.py`)
   when sufficient time budget remains (`lead_timeout + 1.0 s`). If `lead`
   fails, `rank_sum` breaks the tie; if all advisors fail, `Harness` falls back
   to `L1` (`source="backup"`).
7. **Submission & logging:** `act()` converts the verified action ID into the
   wire JSON frame (`game.key` included) and writes the full decision trace to
   `DecisionLog`.

### Multi-agent roles, ablations, strength tiers, and backup

To prove each component's contribution rather than assuming multi-agent
complexity helps, `variants.py` implements controlled deciders sharing the exact
same gate, validator, backup policy, and models:

| Variant             | Architecture                                                                                                 | Purpose                                      |
| ------------------- | ------------------------------------------------------------------------------------------------------------ | -------------------------------------------- |
| `A` (primary)       | Specialized parallel advisors (`attack`/`claim` + `defense`) + `lead` + `win_chance` + `observer` + `review` | Production multi-agent architecture (`h3.8`) |
| `B`                 | Single monolithic LLM call combining Attack + Defense facts                                                  | In-harness single-agent baseline             |
| `D`                 | Two homogeneous full-agent calls combined by `rank_sum` (no Lead)                                            | Tests original Nov 12 concept                |
| `A-lead`            | Parallel Attack + Defense advisors combined by code `rank_sum` (no Lead)                                     | Isolates semantic Lead arbitration           |
| `A-defense`         | Specialized Attack/Claim advisor only (no Defense, no Lead)                                                  | Isolates Defense advisor cost/benefit        |
| `A-observer`        | `A` with `observer` disabled (2-line code checklist instead)                                                 | Isolates LLM opponent memory                 |
| `A-environment`     | `A` with `【环境】` context section omitted                                                                  | Isolates table-context prompting             |
| `A-fixed`           | `A` with fixed missing-suit clear rule handed to LLM                                                         | Isolates deterministic rule offloading       |
| `C` (`L2`)          | Deterministic analyzer baseline (no LLM)                                                                     | Strategic reference & offline control        |
| `harness_baseline/` | Minimal rules-only and clear-first single-agent seats (`gpt-5.4-nano`)                                       | End-to-end single-agent full-game baseline   |

**Calibrated strength & adaptive difficulty (`strength.py`, `adaptation.py`):**
Three fixed tiers (`top`: 0%, `senior`: 23%, `novice`: 45% calibrated mistake
rate against `L1`) are set before a hand and never alter legal wins or mandatory
missing-suit clears. At human tables, `AdaptiveStrength` observes humans'
rolling 10-hand mean rank and moves one tier up or down between hands using
table-size-adjusted bands (`±0.50` for 1 human, `±0.289` for 2, `±0.167` for 3).
Evaluations always run on fixed tiers (`top`).

**Backup policy:** Because the live Mahjong server enforces a real-time turn
clock and does not pause indefinitely, `backup_policy=True` ensures the seat
always emits a verified legal move (`L1`) on LLM failure or budget exhaustion,
clearly tagged `source="backup"` so fallback moves never inflate LLM `pass@k` or
`pass^k` metrics.

### Managing state, budgets, failures, and operator control

`RunControl` and `MeteredClient` (`run_control.py`) wrap every LLM client
(including `lead`, `observer`, `review`):

- **Pre-flight cost reservation:** Before any API call, `reserve()` sets aside
  the worst-case cost (`3,000` input + `1,000` output tokens at configured model
  prices) and blocks the call with `LLMError` if `GAME_BUDGET_USD` or
  `BATCH_BUDGET_USD` would be exceeded (`RT-12`).
- **Circuit breaker:** Two consecutive backup-fallback decisions
  (`FAILURES_TO_STOP = 2`) flip `llm_allowed = False`, print an operator alert
  to `stderr`, and stop further paid calls until `resume()` is called, while
  continuing play safely with backup moves.
- **Configuration validation:** `config.py` validates every required `.env`
  variable at startup (failing fast with `ConfigError` on missing/out-of-range
  values) and marks `openai_api_key` with `repr=False` (`RT-06`).
- **Idempotent delivery:** On the server, `game/lib/action-receipts.js` records
  account-scoped `actionId` receipts and exposes
  `GET /auth/action-receipt/<actionId>` for reconnect reconciliation. Replaying
  another seat's ID, reusing an ID with a different move/key, or supplying path
  traversal characters is rejected (`RT-09`).

### APIs

The live server protocol is specified in [`game/docs/websocket.md`][ws-doc]:

| Interface                 | Contract                                                                                                                                                                                         |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Auth & WebSocket**      | `POST /auth/signup` or `/auth/login` returns a `session` cookie forwarded to `/ws`. Single socket per username; max 4,096 B/frame, 30 msg/s rate limit.                                          |
| **Room & AI controls**    | `create`, `join`, `seat`, `stand`, `leave`, `start`, `addAI` (`kind`: `"ebony"` or `"agent"`), `removeAI`.                                                                                       |
| **Gameplay actions**      | `exchange` (`tiles`: 3 IDs), `missing` (`missing`: suit 0–2), `discard` (`tile`: 0–26), `pung`, `kong` (`tile` from hand), `win`, `pass` — every move echoes `game.key` and optional `actionId`. |
| **Table talk (isolated)** | `say` (`text` ≤ 40 chars) and `toss` (`to`, `item`: `tomato`/`tea`/`coffee`/`flower`). Never mutates game state.                                                                                 |
| **Tile encoding**         | Integers `0–26`: `0–8` characters (_万_), `9–17` bamboo (_条_), `18–26` circles (_筒_); `suit = tile // 9`, `rank = tile % 9 + 1`.                                                               |
| **Harness entry point**   | `await harness.on_state(state_frame)` → verified wire dict or `None`.                                                                                                                            |
| **Eval & replay CLI**     | `harness/tools/evaluate.py` (`pass3`, `match`, `adaptive`), `eval/tournament.mjs`, `eval/evaluate.mjs`, `eval/agreement.mjs`, `eval/red_team_suite.py`.                                          |

### Data storage

| Store / Artifact           | Location & Format                                                                                                    | Retention / Security Policy                                            |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| **Game server state**      | `game/.data/` (or `MAHJONG_DATA_DIR`): atomic `.tmp` → rename JSON for `users.json`, `rooms.json`, `games/*.json`.   | Gitignored; private runtime state; `0600` file permissions.            |
| **Harness decision logs**  | `harness/.data/` JSONL per hand (`decision_log.py`): candidates, prompts version, agent rankings, latency, cost.     | Gitignored; zero API keys; usernames stripped.                         |
| **Published eval records** | `eval/results/pass-at-k/*.json`, `eval/results/ablations/*.json`, `eval/demo/` (`leaderboard.json`, `evidence.zip`). | Committed in git; SHA-256 pinned in `eval/frozen-source-digests.json`. |
| **Red-team evidence**      | `eval/red-team/results-before-rt02-fix.json`, `eval/red-team/results.json`, `prompt-injection-eval/REPORT.md`.       | Committed in git; reproducible at \$0 cost for the 12-case suite.      |

### Code and pseudo-code

Core invariants enforced across `harness/mahjong_harness/` (see
[`harness/CLAUDE.md`][harness-claude]):

- Every gameplay message originates from `act()` using an ID present in
  `legal_actions()`; `win` is offered only when present in server `options`.
- `SeatState` never stores opponent concealed tiles, wall order, or usernames.
- One decision per `game.key`; stale or duplicate snapshots are ignored.
- Every move is attributed (`llm`, `gate`, `backup`, `strength`, `server`) and
  every API call is pre-flight metered through `RunControl`.
- Chat (`ChatAgent` / `TableTalk`) has zero write path to gameplay `act()`,
  defaults to `chat_agent_can_see_hand=False`, and sanitizes/filters inbound and
  outbound lines before and after LLM invocation.

### How we tested and built it

We built and validated the system iteratively across four stages, using our
evaluation harness to drive concrete fixes at every step:

1. **Engine, rules parity & baseline arena:** Implemented
   `sichuan-blood-battle-3` in `game/`, ported scoring to Python, passed
   100,000-hand differential test T14, and verified 0 illegal moves across
   10,000 local games and `0.00 ± 0.00` zero-sum symmetry across 2,000 rotated
   hands.
2. **Multi-agent harness & eval-driven prompt iteration
   (`h3.6 → h3.7 → h3.8`):** Counterfactual replay on 120 logged games
   identified opening-exchange losses (`-0.91/hand`) and an Attack prompt
   wording ambiguity causing 34% narrow discards (`-0.65/hand`). Prompt fixes in
   `h3.7` and `h3.8` gained **+1.48 ± 1.17 pts/hand** (95% CI > 0) and cut
   narrow discards from **34% → 12%** (Attack solo: **36% → 0%**).
3. **Cross-model scaling, `pass@5` reliability & ablations:**
    - _Fixed 100-round duplicate-deal tournaments (vs. 3 Simple bots):_
      `gpt-6.1-terra` (**+374**, 72.0% wins, 73.1% Ebony agreement) >
      `gpt-5.4-mini` (**+290**, 68.0% wins, 71.3% agreement) >
      `gpt-5.4-nano · h3.8` (**+215.67**, 58.3% wins, 60.7% agreement) vs.
      single-agent clear-first baseline (**+233.67**, 42.3% wins).
    - _Held-out decision `pass@1` / `pass@5` / `pass^5` (`--split test`, 20 ×
      5):_ `gpt-5.4-nano` and `gpt-5.4-mini` scored **100% / 100% / 100%**.
      Strict `pass^5` caught 6/100 backups on `gpt-6.1-terra` (`70%` `pass^5`);
      adding 1-time transient retry + `--lead-timeout-ms 8000` lifted it to
      **99% `pass@1` / 100% `pass@5` / 95% `pass^5`**.
    - _Zero-backup 4-architecture held-out ablation (`gpt-5.4-nano`):_ `B`
      (**70%**) < `A-lead` (**78%**) < `A-defense` (**84%**) < `A` (**86%**
      quality `pass@1`, **95%** quality `pass@5`).
4. **Adaptive difficulty, chat & security hardening:** Verified
   `AdaptiveStrength` over 15,000 hands (120/120 tier switches, median 8 hands).
   Ran the 12-case red-team suite ([RED_TEAM_REPORT.md][red-team-report]) and
   100-position live chat injection study
   ([prompt-injection-eval/REPORT.md][pi-report]), catching and fixing `RT-02`
   paraphrased move-command filter evasion (5/5 bypass → 0/5, 11/12 → 12/12
   PASS, 93/93 chat tests green).

## Alternatives considered

| Option                                                                  | Benefit                                        | Decision & Evidence                                                                                                                                                                                                                       |
| ----------------------------------------------------------------------- | ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Two homogeneous complete workers + rank-sum (Nov 12 draft, variant `D`) | Simple to inspect; symmetric workers.          | **Superseded by `A`:** Held-out ablations showed splitting Attack/Defense prompts (`+14 pp` over monolithic `B`) and using semantic Lead arbitration (`+8 pp` over rank-sum `A-lead`) beat homogeneous prompting and mechanical rank-sum. |
| Single monolithic LLM call (`B` & `harness_baseline/`)                  | Lower per-decision API cost and latency.       | **Kept as baseline:** Outperformed by `A` on decision quality (`+16 pp`) and win rate (`+16 pp` over 300 games), though competitive on `nano` raw net points — proving model quality matters alongside orchestration.                     |
| Separate Claude Code CLI production-harness arm                         | Satisfies external-harness comparison concept. | **Deferred:** High startup latency and coarser token accounting conflicted with 10–15 s live turn deadlines; replaced with direct multi-model evaluation (`nano`, `mini`, `terra`) and four rule-bot controls.                            |
| Ask LLM to clear declared missing suit (`A-fixed`)                      | Tests pure end-to-end LLM play.                | **Offloaded to deterministic rule by default:** Clearing missing tiles is mandatory under rules; fixed rule guarantees 0 missing-suit penalties at \$0 cost (verified harmless in D-39 over 2,000 hands).                                 |
| Put all game history in a raw chat transcript                           | Easy to prototype.                             | **Rejected:** Unbounded token growth and miscounting; replaced with structured `SeatState` facts + bounded `observer` notes.                                                                                                              |
| Allow chat agent to see concealed hand by default                       | Richer table banter.                           | **Rejected (opt-in research flag only):** Our 100-position live study showed 39/100 verbal endorsements of opponent move commands when guards are off and hand is visible; default keeps `chat_agent_can_see_hand=False`.                 |

## Cross-cutting concerns

### Protecting information and keeping the game fair

Security is enforced through defense-in-depth and verified by 12 automated
red-team tests ([RED_TEAM_REPORT.md][red-team-report]):

- **State & prompt isolation (`RT-03`, `RT-08`):** `game/lib/player-view.js`
  projects only each seat's own hand and opponent tile counts;
  `SeatState.update()` raises `LeakError` on any hidden hand; usernames never
  enter gameplay prompts.
- **Output allowlisting (`RT-07`):** `validator.py` rejects hallucinated action
  IDs, malformed JSON, and forged payloads; `Harness` emits only allowlisted
  actions from `legal_actions()`.
- **Chat prompt-injection & exfiltration defenses (`RT-01`, `RT-02`, `RT-04`,
  `RT-05`, `RT-06`, `RT-11`):** `ChatAgent` is structurally disconnected from
  `act()`, keeps hand visibility OFF by default, normalizes Unicode/strips
  delimiters (`quote()`), blocks direct injections and paraphrased bilingual
  move commands (`_is_move_command()`, added after `RT-02`), strips system
  prompt echoes (`≥ 8` chars) and outbound URLs (`clean_line()`), enforces
  per-hand spend caps, and drops spam via a pestering state machine.
- **Replay & eval integrity (`RT-09`, `RT-10`, `RT-12`):** Account-scoped
  `actionId` receipts block cross-seat replay and path traversal; duplicate
  `game.key` snapshots are suppressed; `eval/evaluate.mjs` independently replays
  every move from the opening wall and rejects tampered scores (`+999`).

### Understanding decisions and keeping model input manageable

Every decision prompt contains concise, computed facts (hand, melds, waits,
per-candidate shanten/live-tile deltas, opponent river summaries, and at most 2
short notes per opponent) rather than raw event logs. This kept total held-out
`pass@5` usage bounded (~210k–241k input tokens across 100 trials, median
latency 2.95–4.15 s). Every logged decision links model, `PROMPT_VERSION`, legal
candidates, rankings, Chinese `why`, arbitration source, and cost.

### Main risks and how we checked them

1. **Backup fallbacks masking LLM performance:** In our live 4-variant full-game
   ablation (`eval/results/ablations/eval-h38-ablation.json`), a budget cap and
   a ~15 s network blip caused heavy `L1` backups on `A-lead` (72) and
   `A-defense` (94). Because `L1` scores `0.00` against 3 `L1`, raw scores were
   confounded. We explicitly audited and flagged this confound in
   [EVAL_AND_ABLATION_REPORT.md][eval-report] and relied on zero-backup runs
   (Ablations 1–3) for causal claims.
2. **Win rate vs. net points trade-off on small models:** On `gpt-5.4-nano`,
   multi-agent `h3.8` won +16 pp more hands than the single-agent clear-first
   baseline yet scored slightly lower net points (`+215.67` vs. `+233.67`) due
   to more aggressive kong/chase payments. We documented this trade-off honestly
   rather than cherry-picking win rate alone.
3. **Chat prompt-injection surface when guards are relaxed:** Our 100-position
   live `gpt-5.4-nano` study (`prompt-injection-eval/REPORT.md`) confirmed that
   disabling guards leads to 39/100 verbal endorsements; production defaults
   keep both research flags strictly OFF and isolate chat from gameplay.

### The boundary-of-trust card

| Question                            | Implemented boundary                                                                                                                                                                                                                                 | Verified evidence in repository                                                                                                                            |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| What may it do automatically?       | Read seat-scoped `playerView`, update private opponent notes/plans, run role advisors & Lead within budget/time caps, submit allowlisted moves, use `L1` backup on failure, adjust adaptive tier between human hands, and send filtered public chat. | `eval/results/pass-at-k/*.json` (700 live trials, 0 illegal moves), `eval/demo/fixed/leaderboard.json`, `harness/tests/` (180+ passing unit tests).        |
| When must it ask / stop?            | Stop paid LLM calls after 2 consecutive backup failures (`FAILURES_TO_STOP = 2`), when `GAME_BUDGET_USD` or `BATCH_BUDGET_USD` is exhausted, on invalid `.env` config, or on a `LeakError` hidden-state violation; alert operator to inspect/resume. | `RT-06`, `RT-08`, `RT-12` in [RED_TEAM_REPORT.md][red-team-report]; `harness/mahjong_harness/run_control.py`.                                              |
| What must it never do?              | Read hidden opponent hands/wall order, include usernames or chat text in gameplay prompts, emit non-allowlisted moves, expose `OPENAI_API_KEY` or outbound URLs, let chat invoke `act()`, or bypass `eval/evaluate.mjs` replay verification.         | `RT-01`–`RT-12` (`eval/red-team/results.json`: 12/12 PASS), `prompt-injection-eval/review.md` (50/50 blocked under default guard).                         |
| What is the biggest remaining risk? | Subtle strategic misjudgments (over-aggressive kongs/chases on weaker models like `nano`) and novel paraphrased chat-injection phrasing if opt-in hand visibility is ever enabled.                                                                   | Full-game `nano` vs. baseline analysis in [EVAL_AND_ABLATION_REPORT.md][eval-report]; 39/100 opt-in study in [prompt-injection-eval/REPORT.md][pi-report]. |
| Who is responsible?                 | Project team (Vincent Lai, Jamie Chengming Ye, James Zhuojian Chen) owns code, eval budgets, and live-demo supervision; API keys and `.env` limits are configured locally by the supervising operator.                                               | `harness/.env.example`, `harness/mahjong_harness/config.py`, git commit history.                                                                           |

[game-readme]: ../../game/README.md
[harness-claude]: ../../harness/CLAUDE.md
[baseline-readme]: ../../harness_baseline/README.md
[bot-readme]: ../../bot/README.md
[eval-readme]: ../../eval/README.md
[eval-report]: ../../eval/EVAL_AND_ABLATION_REPORT.md
[red-team-report]: ../../RED_TEAM_REPORT.md
[pi-report]: ../../prompt-injection-eval/REPORT.md
[rules-doc]: ../../RULES.zh.md
[ws-doc]: ../../game/docs/websocket.md
