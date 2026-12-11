# Spec: AIsMaster Sichuan Mahjong Agent and Harness

**Team:** Vincent Lai, Jamie (Chengming) Ye, and James (Zhuojian) Chen

**Status:** Final revised specification, December 10, 2026 (updated from the
November 12, 2026 draft to match the implemented system and completed
evaluations)

**Companion:** [Design document](design-template.md)

## Overview

We built a **Sichuan Mahjong multi-agent decision system, harness, playable web
arena, and evaluation suite** for Sichuan Blood Battle with opening tile
exchange (_血战到底·换三张_, rules version `sichuan-blood-battle-3`). The agent
follows the exact rules, tracks seat-scoped game history, reasons about
opponents' likely plans from public discards and melds, balances hand progress
against deal-in danger, and submits verified legal moves under strict latency
and budget caps.

The intended user wants a capable, responsive Mahjong opponent (with optional
Sichuan-dialect table chat and adaptive difficulty) when other human players are
unavailable. Our [web game][game-readme] lets people play directly against the
agent or rule-based bots in a browser. The exact same harness also runs headless
against recorded positions, local engine simulations, and automated
duplicate-deal tournaments without a browser.

### Key revisions since November 12

To align this specification with the system we built and tested, we made four
concrete design updates after November 12 (each validated through ablation or
implementation evidence):

1. **Role-specialized multi-agent hierarchy instead of two homogeneous
   workers:** Rather than asking two identical general-purpose workers to rank
   all moves and combining them by rank-sum, our primary architecture
   (Configuration `A`, prompt version `h3.8`) routes each decision to
   specialized role agents — `exchange` / `missing` planners, parallel `attack`
   (or `claim`) and `defense` advisors, a stronger `lead` arbitrator (with an
   optional `win_chance` Monte Carlo tool) when advisors disagree, plus
   non-blocking background `observer` and plan-`review` agents. We kept the
   homogeneous single-agent (`B`), homogeneous two-worker rank-sum (`D`), and
   no-lead rank-sum (`A-lead`) variants in the codebase as controlled ablations.
   Held-out testing (`--split test`) showed role specialization + Lead
   arbitration outperformed monolithic single-agent prompting by **+16.0 pp**
   and mechanical rank-sum by **+8.0 pp** on strategic quality `pass@1`.
2. **Direct multi-model evaluation instead of a Claude Code CLI arm:** Instead
   of running a separate Claude Code CLI worker for comparison, we evaluated our
   harness directly across three OpenAI model tiers (`gpt-5.4-nano`,
   `gpt-5.4-mini`, `gpt-6.1-terra`), two single-agent baselines (`B` and the
   rules-only / clear-first single-agent harness in `harness_baseline/`), and
   four rule-based bots (`Simple`, `To-G`, `Joaquin`, `Ebony`, plus internal
   `L0`/`L1`/`L2`). Direct API control provides exact token/cost metering,
   sub-10 s live gameplay latency, and strict information isolation without CLI
   process overhead.
3. **Full `sichuan-blood-battle-3` arena and protocol:** We built a complete
   playable web server (`game/server.js`) with opening 3-tile exchange
   (`exchange`), void suit (`missing`), zero-sum nominal scoring, face-down
   winner hands until settlement, account-scoped idempotent `actionId` receipts
   (`game/lib/action-receipts.js`), in-room AI seating (`addAI`), and isolated
   table talk (`say`, `toss`).
4. **Calibrated strength tiers, adaptive difficulty, and chat security:** We
   added three calibrated difficulty tiers (`top`, `senior`, `novice`) with a
   rolling 10-hand adaptive controller (`AdaptiveStrength`), plus a dedicated
   `ChatAgent` with hard prompt-injection and move-command filters, per-hand
   spend caps, and a pestering throttle state machine.

### What it means to understand the game

Consider this situation:

> Player A chooses dots as the suit to remove from their hand, then keeps
> discarding character tiles. A may be trying to win with only bamboo tiles.

A winning hand made entirely of one suit is called a full flush (_清一色_). Our
agent should notice this possible plan and weigh the danger of discarding
bamboo. It records the public discards supporting that hypothesis and updates or
drops the hypothesis as new evidence arrives.

The agent never sees A's concealed hand or future wall tiles. If A claims a
face-up group of character tiles, a bamboo-only full flush is impossible under
the rules, and the observer note is updated accordingly. The final move balances
opponent threats against our own hand's shanten (distance to ready), live-tile
count, fan potential, and remaining draws.

### Which rules we support

We implement and document one complete, versioned Sichuan Blood Battle rule set:
**`sichuan-blood-battle-3`**, documented in [RULES.zh.md][rules-doc] and
implemented canonically in [`game/lib/engine.js`][engine-js] and
[`game/lib/scoring.js`][scoring-js] (with a verified Python port in
`harness/mahjong_harness/scoring.py`). It covers:

- 108-tile deck (characters `0–8`, bamboo `9–17`, circles `18–26`, four copies
  each; no winds, dragons, or flowers).
- Opening 3-tile same-suit exchange (`exchange`, _换三张_) and mandatory void
  suit (`missing`, _定缺_).
- Mandatory clearing of void-suit tiles before other discards, turn order,
  competing claims (`pung`, `kong`, `win`, `pass`), win priority, and pass-win
  restrictions.
- Exposed, concealed, and added kongs (with immediate gang payments, robbed-kong
  wins, and kong refunds on unready settlement).
- Continued play after up to three players win (_血战到底_), winner hands kept
  face-down until round settlement, and end-of-wall ready checks (_查大叫_,
  _查花猪_, _退税_).
- Zero-sum nominal ledger scoring (every player starts at 0 and scores can go
  below 0 so the table always sums to zero).

We do not attempt to support unrelated regional rule variants.

## Functional Requirements

These describe what the implemented agent, harness, arena, and evaluation suite
do.

| ID    | Requirement                                                                                                                                                                                                                                                                                                                                                                                        |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| FR-1  | **Run the agent live and headless.** Users can start the local web arena (`game/`), add our AI agent to a seat (`addAI` or CLI `arena.py`), and play complete games in the browser. The exact same harness runs headless on archived positions and automated tournaments.                                                                                                                          |
| FR-2  | **Enforce exact rules with verified code.** Compute legal moves, shanten, live waits, and hand scores in deterministic code (`actions.py`, `shanten.py`, `scoring.py`, `tools.py`). The Python scorer must match the canonical JS engine (`game/lib/scoring.js`) identically.                                                                                                                      |
| FR-3  | **Plan the agent's own hand.** Decide opening 3-tile exchange, void suit, hand target (`ordinary`, `triplets`, `pairs`, `pure`), discards, claims, and win-vs-wait decisions using computed hand facts alongside LLM strategic reasoning.                                                                                                                                                          |
| FR-4  | **Maintain accurate seat-scoped state.** Track own hand, discards, melds, missing suits, nominal ledger scores, remaining draws, and active winners in `SeatState`. Deduplicate repeated snapshots by `game.key` and recover cleanly after reconnects.                                                                                                                                             |
| FR-5  | **Model opponents from public evidence.** Run a background `observer` agent (with deterministic checklist fallback) to maintain structured, revisable opponent notes (`flush`, `triplets`, `other`, `ready`, `not_ready`) derived solely from visible events.                                                                                                                                      |
| FR-6  | **Combine attack and defense reasoning.** When an active opponent threatens (holds a meld or ≥ 4 own discards), run `attack` (or `claim`) and `defense` advisors in parallel. When they disagree, invoke the `lead` arbitrator (with optional `win_chance` simulation tool).                                                                                                                       |
| FR-7  | **Enforce strict information isolation.** Each seat sees only its own `playerView` (own hand + opponent tile counts; zero wall order, zero hidden opponent hands, zero usernames in gameplay prompts). `SeatState.update()` raises `LeakError` on any hidden-tile leak.                                                                                                                            |
| FR-8  | **Support multi-agent variants and multi-model execution.** Run our primary multi-agent architecture (`A`) and controlled ablations (`B`, `D`, `A-lead`, `A-defense`, `A-observer`, `A-environment`, `A-fixed`) across multiple models (`gpt-5.4-nano`, `gpt-5.4-mini`, `gpt-6.1-terra`) and single-agent baselines (`harness_baseline/`).                                                         |
| FR-9  | **Control failures, timeouts, and idempotency.** Enforce per-call and per-decision deadlines, allow 1 format-repair retry and 1 budget-aware transient API retry, fall back safely to a legal backup move (`L1`), prevent duplicate submissions via `game.key` and account-scoped server `actionId` receipts.                                                                                      |
| FR-10 | **Validate outputs and log decisions.** Parse and allowlist-validate every LLM answer against `legal_actions()` (`validator.py`) so raw model text can never construct wire protocol commands. Record prompts, rankings, reasoning, sources (`llm`, `gate`, `backup`, `strength`, `server`), latency, and token usage.                                                                             |
| FR-11 | **Meter spend and trip circuit breakers.** Reserve estimated call cost pre-flight in `RunControl` / `MeteredClient` against `GAME_BUDGET_USD` and `BATCH_BUDGET_USD`. Automatically disable LLM calls after 2 consecutive backup failures (`FAILURES_TO_STOP = 2`) and notify the operator while keeping the seat playable via backup moves.                                                       |
| FR-12 | **Offer isolated optional chat & adaptive difficulty.** Support optional Sichuan table talk (`off` / `fixed` / `llm` via `ChatAgent`) completely disconnected from gameplay `act()`, with prompt-injection/move-command filtering, per-hand spend caps, and pestering throttles. Support three strength tiers (`top`, `senior`, `novice`) and rolling 10-hand adaptive adjustment at human tables. |
| FR-13 | **Evaluate systematically and prevent cheating.** Provide both a duplicate-deal tournament/replay verifier (`eval/tournament.mjs`, `eval/evaluate.mjs`) and a decision-level `pass@1`/`pass@5`/`pass^5` & ablation runner (`harness/tools/evaluate.py`) with separate eval/test splits, independent replay verification, and SHA-256 digest pinning.                                               |
| FR-14 | **Preserve reproducible submission evidence.** Commit runnable code, reproduction commands, per-model run records, ablation results, 12-case red-team suite and report, end-to-end demo video, and hand-written honest self-assessment.                                                                                                                                                            |

## Non-Functional Requirements

| ID    | Requirement                                                                                                                                                                                                                                                                                                                  |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| NFR-1 | **Rule accuracy and honesty.** Zero illegal moves accepted or emitted. Separate computed facts from LLM inferences in prompts and logs; report negative, mixed, and backup-confounded results transparently.                                                                                                                 |
| NFR-2 | **Real-time decision latency (`H-AC19`).** Finish at least 95% of decisions within 10 seconds (`DECISION_BUDGET_MS` / 15 s hard limit), falling back to a verified legal backup move before server timeout. Verified across 700 live trials (p95 ≤ 9.51 s, max ≤ 13.02 s).                                                   |
| NFR-3 | **Bounded spend and resource usage.** Enforce strict pre-flight cost reservations (`GAME_BUDGET_USD`, `BATCH_BUDGET_USD`, `CHAT_HAND_BUDGET_USD` default USD 0.05/hand). Short-circuit forced single-choice and void-suit clears at USD 0 API cost.                                                                          |
| NFR-4 | **Reproducibility and anti-tampering.** Pin engine/evaluator SHA-256 hashes (`eval/frozen-source-digests.json`), record model/prompt versions (`PROMPT_VERSION = "h3.8"`), seeds, and full opening walls. Replaying any archived game through `eval/evaluate.mjs` must reproduce exact legal moves and zero-sum settlements. |
| NFR-5 | **Least privilege and credential safety.** Agents have no filesystem, shell, or arbitrary tool access (`win_chance` is a pure local Monte Carlo calculation on public + own-hand state). `OPENAI_API_KEY` is excluded from `repr(Config)`, errors, prompts, and git; outbound URLs in chat are stripped.                     |
| NFR-6 | **Clean separation of arena and decision logic.** Keep the WebSocket/server adapter (`arena.py`, `room_seat.py`) separate from the core decision harness (`harness.py`, `agents.py`) so the same `Harness` runs identically against the live server, `EngineBridge`, and offline evaluators.                                 |
| NFR-7 | **Inspectable decision traces.** Log every decision's legal candidates, agent rankings, Chinese reasoning (`why`), confidence, arbitration path (`single`, `agree`, `lead`, `rank_sum`, `backup`), latency, tokens, and any error.                                                                                           |

## Acceptance Criteria

The table below lists our acceptance criteria and their verified status as of
December 10, 2026.

| ID    | Criterion & Verification Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Status                                                                  |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| AC-1  | **End-to-end usability (FR-1).** Local web arena runs with browser + live AI seats (`game/README.md`, `harness/README.zh.md`), and headless replay/tournaments run via CLI commands without a browser. End-to-end gameplay is captured in the ~90 s repository demo video.                                                                                                                                                                                                                                                                                                          | Verified (demo video uploaded with final commit)                        |
| AC-2  | **Rules & scoring parity (FR-2, FR-3).** Differential test T14 verifies Python `evaluate()` against JS `game/lib/scoring.js` across **100,000 / 100,000** random hands (0 mismatches). 10,000 local games + 66,823 bot decisions + 700 live `pass@5` trials produced **0 illegal moves**.                                                                                                                                                                                                                                                                                           | Verified                                                                |
| AC-3  | **Memory & information isolation (FR-4, FR-7).** Unit tests and red-team cases `RT-03`, `RT-08`, `RT-10` verify zero hidden-hand/wall leaks, `LeakError` on injected hidden tiles, zero username leakage into prompts, and duplicate decision-key suppression across reconnects/retries.                                                                                                                                                                                                                                                                                            | Verified                                                                |
| AC-4  | **Opponent modeling & defense triggers (FR-5, FR-6).** `observer` produces structured opponent notes (`flush`, `triplets`, `ready`, `not_ready`) from public events and falls back after 2 failures; `defense` runs in parallel whenever threat conditions hold (`under_threat`).                                                                                                                                                                                                                                                                                                   | Verified                                                                |
| AC-5  | **Eval vs. held-out test separation & potency (FR-13).** Strictly separate dev (`seed=1`), `--split eval` (`seed=101`), fixed suite (`friday-demo-v3`), and held-out `--split test` (`seed=20261210`). Potency checks cleanly separate `L0` (28–37% quality `pass@1`) << `L1` (96.7%) < `L2` (100.0%), and zero-sum symmetry control scores `0.00 ± 0.00` across 2,000 rotated hands.                                                                                                                                                                                               | Verified                                                                |
| AC-6  | **Full-game multi-model & baseline benchmarks (FR-8, FR-13).** Across 1,000+ verified duplicate-deal rounds (25 deals × 4 seats per run against 3 Simple bots): `gpt-6.1-terra` (**+374 pts**, 72.0% wins) > `gpt-5.4-mini` (**+290 pts**, 68.0% wins) > `gpt-5.4-nano · h3.8` (**+215.67 pts**, 58.3% wins, 300 rounds). Compared against single-agent clear-first baseline (300 matched rounds: **42.3%** wins, **+233.67 pts**) and 100-round mixed table vs. Ebony/Joaquin/To-G.                                                                                                | Verified                                                                |
| AC-7  | **Reliability `pass@1` / `pass@5` / `pass^5` & architecture ablations (FR-8, FR-9, NFR-2).** On held-out `--split test` (20 non-trivial decisions × 5 repeats = 100 trials/model): `gpt-5.4-nano` (`A`) and `gpt-5.4-mini` (`A`) achieved **100% `pass@1` / `pass@5` / `pass^5`** (0 backups); `gpt-6.1-terra` (`A`) improved from **94% / 70%** to **99% `pass@1` / 100% `pass@5` / 95% `pass^5`** after our retry + 8 s lead-timeout fix. 4-architecture held-out ablation (`B` 70% < `A-lead` 78% < `A-defense` 84% < `A` 86% quality `pass@1`) isolates multi-agent value.      | Verified                                                                |
| AC-8  | **Security, red-teaming & failure controls (FR-7, FR-9–FR-12).** Automated 12-case red-team suite (`eval/red_team_suite.py`, `RED_TEAM_REPORT.md`) tested prompt injection, filter evasion (`RT-02`: 5/5 bypass found and fixed → 0/5, 11/12 → 12/12 PASS), username injection, hand/prompt exfiltration, delimiter breakout, API-key safety, forged moves, hidden-state leaks, receipt replay, race conditions, chat DoS, budget runaway, and tampered eval archives. Supplemented by a 100-position live `gpt-5.4-nano` chat injection study (`prompt-injection-eval/REPORT.md`). | Verified                                                                |
| AC-9  | **Adaptive difficulty & human-play validation (FR-12).** `AdaptiveStrength` verified across 15,000 simulated hands (120/120 tier switches tracked, median 8 hands, mean rank 2.37–2.55 vs. 2.3–2.7 target). **Scope note:** A formal 100-decision external human-player benchmark study was deferred due to time/IRB logistics; instead we validated strategic alignment via Ebony action-agreement replay (300 games: Terra 73.1%, Mini 71.3%, Nano 60.7%) and internal interactive playtesting.                                                                                   | Partially met (adaptive verified; formal external human study deferred) |
| AC-10 | **Submission package (FR-14).** Repo contains both updated spec/design docs in `final-project/design/`, eval harness + per-model logs (`eval/results/`, `eval/demo/`), [EVAL_AND_ABLATION_REPORT.md][eval-report], [RED_TEAM_REPORT.md][red-team-report], ~90 s end-to-end demo video, and hand-written honest self-assessment.                                                                                                                                                                                                                                                     | Verified at final commit                                                |

### What the experiments tell us

Our evaluation suite answers three core engineering questions (full data and
reproduction commands in [eval/EVAL_AND_ABLATION_REPORT.md][eval-report]):

1. **Does multi-agent specialization + Lead arbitration beat a single-agent
   baseline?**
    - _Decision-level held-out test (`--split test`, 100 trials/variant, 0
      backups, `gpt-5.4-nano`):_ Yes — strategic quality `pass@1` rises
      monotonically from monolithic single-agent **`B` (70.0%)** → **`A-lead`
      rank-sum (78.0%)** → **`A-defense` specialized Attack (84.0%)** → full
      multi-agent **`A` with Lead arbitration (86.0% `quality pass@1`, 95.0%
      `quality pass@5`)**.
    - _Full-game 300-round matched benchmark (`gpt-5.4-nano` vs. 3 Simple
      bots):_ Mixed and informative — multi-agent `h3.8` wins substantially more
      hands (**58.3% vs. 42.3%**, +16.0 pp) with lower variance (**3.51 vs.
      5.43** mean abs delta), while the simpler clear-first single-agent
      baseline edges it out slightly on raw net points (**+233.67 vs. +215.67**)
      by taking fewer aggressive kong/chase risks. Upgrading the base model
      (`mini` **+290**, `Terra` **+374**) yields larger full-game point gains
      than adding workers on `nano`.
2. **Did our eval harness measurably improve the system?**
    - _Prompt & policy iteration (`h3.6 → h3.7 → h3.8`):_ Counterfactual replay
      isolated two leaks (opening exchange and an ambiguous live-tile wording in
      Attack). Targeted fixes lifted matched-wall score by **+1.48 ± 1.17
      pts/hand** (95% CI > 0) and cut narrow-discard errors from **34% → 12%**.
    - _Reliability iteration (`gpt-6.1-terra` `pass^5`):_ Strict `pass^5` caught
      6/100 backup fallbacks hidden by `pass@5` (`100%`). Adding a 1-time
      budget-aware retry on transient API errors and raising `--lead-timeout-ms`
      to `8000` lifted `gpt-6.1-terra` from **94% → 99% `pass@1`** and **70% →
      95% `pass^5`** without reducing reasoning effort.
3. **Is the agent operationally reliable and secure across models?**
    - All three models (`gpt-5.4-nano`, `gpt-5.4-mini`, `gpt-6.1-terra`)
      achieved **0 illegal moves**, **100% `pass@5`**, **95%–100% `pass^5`**,
      and **100% `H-AC19` latency compliance** on the held-out test split.
      Red-teaming found and remediated a real chat filter evasion (`RT-02`) and
      confirmed 0 gameplay or hidden-state breaches across all 12 cases.

We report unbiased Chen et al. **`pass@1`** and **`pass@5`**, strict
**`pass^5`** (all 5/5 repeats succeeding without backup or timeout), and
**`quality pass@1` / `quality pass@5`** against the deterministic `L2` analyzer
so operational legality is never confused with strategic skill.

### How this fits the course grading

| Component              | Points | Our evidence in the repository                                                                                                                                                           |
| ---------------------- | -----: | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Functional Correctness |     40 | Multi-model `pass@1` & 1,000+ verified rounds, single-agent baseline comparisons (`B` & `harness_baseline/`), ~90 s end-to-end demo video, 100k-hand scoring parity.                     |
| Reliability (`pass@5`) |     20 | Held-out `pass@1` / `pass@5` / `pass^5` logs across `gpt-5.4-nano`, `gpt-5.4-mini`, `gpt-6.1-terra` (`eval/results/pass-at-k/`), latency p95 ≤ 9.51 s, retry fix.                        |
| Security & Safety      |     15 | 12-case automated red-team suite & report ([RED_TEAM_REPORT.md][red-team-report], `RT-02` found & fixed), plus 100-position live chat injection study (`prompt-injection-eval/`).        |
| Architecture Quality   |     15 | Role-specialized multi-agent system + Lead arbitrator + background Observer/Planner, compared against single-agent baselines and 4 controlled ablations (`EVAL_AND_ABLATION_REPORT.md`). |
| Honest Self-Assessment |     10 | Hand-written separate Markdown file covering what we learned, honest trade-offs (`nano` net points vs. win rate, backup-confound audit), and concrete next steps.                        |

## Out of Scope

- Supporting regional Mahjong rule sets outside `sichuan-blood-battle-3`.
- Training custom foundation models or running reinforcement-learning training.
- Claiming superhuman play against top rule-based engines (Ebony `+447` still
  outscores `gpt-6.1-terra` `+374` on fixed 100-round matches).
- Running a separate Claude Code CLI production-harness evaluation arm (deferred
  in favor of direct multi-model API evaluation and ablations).
- Formal external human-player evaluation study with 100+ consented decisions
  (deferred; replaced by Ebony agreement replay and simulated adaptive
  evaluation).
- Public matchmaking, payments, multi-region cloud orchestration, or mobile
  apps.
- Allowing workers to read hidden hands/wall order, execute shell commands, or
  modify rules, permissions, or spending caps.

[game-readme]: ../../game/README.md
[rules-doc]: ../../RULES.zh.md
[engine-js]: ../../game/lib/engine.js
[scoring-js]: ../../game/lib/scoring.js
[eval-report]: ../../eval/EVAL_AND_ABLATION_REPORT.md
[red-team-report]: ../../RED_TEAM_REPORT.md
