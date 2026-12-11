# Evaluation Plan

**Status:** Proposed v0.4

**Date:** 2026-11-28

**Basis:** Team specification acceptance criteria AC-1 through AC-10 (course
repo `final-project/design/spec-template.md`). This document covers only the
parts for which the harness can provide evidence.

## Changes Since v0.3

- Switched the primary strength metric, sample size, and pass^3 to the
  definitions in the team specification (D-14).
- Changed baseline bot L0 to the server's built-in timeout auto-play.
- Added "two full workers" and "without opponent reading" to the configuration
  comparison.
- Tracked backup moves separately.
- Documented the two server changes that evaluation depends on (Section 3.3).

## 1. What to Measure

The team specification asks two main questions:

1. Does remembering the game state and reading opponents produce better play
   than looking only at one's own hand?
2. Is the improvement from multiple workers worth the extra cost and latency?

| Question                                                                                    | Section   | Team Spec   |
| ------------------------------------------------------------------------------------------- | --------- | ----------- |
| Are the rules and tools correct?                                                            | Section 2 | AC-2, AC-3  |
| How strong is the agent?                                                                    | Section 3 | AC-6        |
| On hold: Can the agent break even with opponents? Can the controller keep play even? (D-04) | Section 4 | Not in spec |
| Does the agent play like a human?                                                           | Section 5 | AC-9        |
| Is the agent reliable, fast enough, and affordable?                                         | Section 6 | AC-7, AC-8  |
| Are the LLM and parallel worker agents worth their cost?                                    | Section 7 | AC-6, AC-7  |

The rules, settings, opponents, and test cases are frozen before the final
evaluation. Final test cases are never used during development. Unfavorable and
inconclusive results are reported as well.

## 2. Correctness Gate (Must Pass First)

These are tests T1 through T14 in Section 8 of [agent-tools.md](agent-tools.md).
The most important items are:

- **Rules verification cases:** Every case in Section 11 of [RULES.md](RULES.md)
  matches its expected result. Expected results are calculated by hand by humans
  so the server and harness cannot cross-validate each other on the same coding
  bug.
- **Rules parity:** Python's `evaluate()` agrees hand-for-hand with the server's
  `scoring.js` across 100,000 random hands (T14).
- **Ledger reconciliation:** Payments predicted by the harness match the amounts
  recorded in the server's `ledger`.
- **Scores:** No negative scores appear after any settlement, and the sum of
  scores across the table for the hand equals the sum of `credit − debit` in the
  ledger. Starting from server rules version 2, scoring is no longer zero-sum
  (D-16).
- **No illegal actions:** 0 `invalidMove` errors and 0 false wins across 10,000
  local games.
- **Information isolation:** Other players' concealed tiles, wall order, and
  usernames never appear in `SeatState` or in prompts.

## 3. Strength (No Humans Required)

There is no public agent benchmark for Sichuan Mahjong (Blood Battle /
Swap-Three), so we use our own baseline bots.

### 3.1 Baseline Bots

| Baseline | Bot                                                                                                                                                                                                                                                                                          | Equivalent in Team Spec          |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| L0       | Server timeout auto-play rules (`automatic()` in `engine.js`), replicated identically in Python: discard a random missing-suit tile if holding any, otherwise discard a random tile; pass on all claims; never win or gang. For swap-three, pick a random option from the harness candidates | basic bot                        |
| L1       | Tile efficiency only: lowest shanten, most useful draws, no defense, always win when able                                                                                                                                                                                                    | bot looking only at its own hand |
| L2       | Full analyzer: tile efficiency, fan-pattern planning, defense, and exhaustive-draw risk (no LLM)                                                                                                                                                                                             | —                                |

Team specification strength target: the full agent beats L1.

### 3.2 Match Protocol

- **One group:** 1 tested agent plus 3 copies of the same baseline bot. The same
  wall is played 4 times, with the tested agent rotating through all 4 seats.
  This cancels out most of the luck of the deal.
- **Four-player tables only.**
- **Primary metric:** The tested agent's average net points per hand, computed
  in nominal points (the ledger's `amount`, which can be negative; see D-16;
  which score definition to use is pending team confirmation). Per Section 12 of
  RULES, points are read only after the entire hand and exhaustive-draw
  settlements are complete, including wins, gangs, gang tax refunds, Huazhu, and
  tenpai penalties.
- **Reporting:** The score difference against the control configuration,
  together with a 95% confidence interval. Because the 4 hands on the same wall
  are correlated, intervals are computed at the group level. We claim
  "improvement" only when the entire interval lies above 0; otherwise we state
  "the test did not prove an improvement."
- **Also reported:** Win rate (fraction of hands in which the tested seat wins
  before the hand ends), points lost to dealing in, unfinished games, and
  backup-move counts.
- **Scale:** At least 100 four-player hands (25 groups) per major configuration,
  which is the floor required by team spec AC-6. Non-LLM bots are cheap, so each
  bot comparison runs 500 groups. LLM agents start with 25 groups and add more
  if the interval is too wide, but any decision to add samples must be made
  before looking at the final results.
- **Collision restarts:** A restart does not count as a won or lost hand, but
  its reason, count, and wall are recorded. Its elapsed time and model cost
  still count toward the sample.

### 3.3 Server Changes Evaluation Depends On

These two items originally blocked the "same wall" protocol in Section 3.2.
Local matches now have workarounds for both; the live online server still needs
the first one. See Section 5.4 of [architecture.md](architecture.md) for
details.

| Need                                                         | Current Status                                                                | Workaround When Unavailable                                                                                                                                                                                                               |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Specifying the wall on deal (Q1)                             | `deal()` always shuffles randomly. Archives record each hand's starting wall. | Solved for local matches (H5, D-32): our `engine_bridge.mjs` swaps the engine's RNG for a seeded one before dealing, so the same seed deals the same wall without modifying engine code. The online server still deals only random walls. |
| Batch-match entry point without going through a browser (Q2) | The harness is in Python and cannot drive `engine.js` in-process              | Solved: Node runs the server's `engine.js` directly (`mahjong_harness/local_match.py`), without starting the web server.                                                                                                                  |

### 3.4 Preliminary Baseline Bot Results (H2, 2026-11-28)

Run via local matches. Walls were random, without seat rotation on the same
wall. Confidence intervals are rough 95% intervals treating each seat's hand as
an independent sample; true intervals would be wider. Scores are in nominal
points.

| Lineup           | Hands | Bot |    Avg Score | Win Rate | Deal-Ins per Hand |
| ---------------- | ----: | --- | -----------: | -------: | ----------------: |
| L1 + 3× L0       |   200 | L1  | +3.25 ± 0.66 |    79.0% |              0.00 |
|                  |       | L0  | −1.08 ± 0.14 |       0% |              0.20 |
| L2, 2× L1, 1× L0 |   400 | L2  | +1.90 ± 0.66 |    83.0% |              0.27 |
|                  |       | L1  | +1.13 ± 0.34 |    87.0% |              0.24 |
|                  |       | L0  | −4.17 ± 0.36 |       0% |              0.89 |
| L2 + 3× L1       |   400 | L2  | +0.05 ± 0.47 |    67.8% |              0.48 |
|                  |       | L1  | −0.02 ± 0.31 |    73.2% |              0.47 |

- L1 is clearly stronger than L0.
- **It is not proven that L2 is stronger than L1.** Their intervals overlap.
  L2's constants have not been tuned.
- Before changing the formula, another 1,000 hands were run (L2, 2× L1, 1× L0),
  totaling 66,823 decisions with 0 engine rejections.

### 3.5 Evaluation Runner (H5, 2026-11-29)

The code lives in `mahjong_harness/evaluation.py`, invoked via
`tools/evaluate.py`, and the design choices are recorded in D-32 of
[decisions.md](decisions.md).

```text
uv run python tools/evaluate.py match --configs C,L1 --opponent L1 --groups 500
uv run python tools/evaluate.py match --configs A,B,D,C --groups 25 --parallel 4 --budget 10
uv run python tools/evaluate.py pass3 --config A --cases 100 --budget 1
```

**How one group is played.** One group plays the same wall 4 times: the wall and
dealer stay fixed while the tested configuration sits in seats 0, 1, 2, and 3 in
turn, and the other three seats are copies of the same baseline bot. Every hand
starts with a fresh harness and carries no memory from the previous hand.

**How metrics are computed.**

- For each group, first average the tested seat's nominal points over the 4
  hands. Because groups are independent, the 95% confidence interval is computed
  across the group means (Student's t distribution). "Avg Score" in the tables
  is nominal points per hand.
- When two configurations use the same seed, they play the exact same set of
  walls; we subtract them group by group and compute the 95% confidence interval
  on the differences. We report "better" only if the entire interval is above 0,
  "worse" only if the entire interval is below 0, and "no proven difference"
  otherwise.
- Only groups where all 4 hands finished are included. Unfinished hands are
  counted separately.
- Also reported: win rate, average win rate of the three opponents, deal-in
  count and points paid from dealing in, decision sources (`gate`, `llm`, `bot`,
  `backup`, `server`), messages rejected by the engine, collision-restart count,
  and decision latency.

**Validating the method itself.** When the tested seat and the three opponents
are the same bot, the 4 hands in a group are actually the exact same game viewed
once from each seat, so the group mean must be 0. Tests verified this (L1
against three L1s gives exactly 0 for every group). This confirms that seat
rotation cancels out deal luck.

**Collision restarts.** The wall after a restart also comes from the same seed,
but whether a restart occurs depends on how the four seats swap tiles, so within
a single group some hands may restart while others do not. The runner records
the count and does not drop these groups.

**Baseline bot results (same-wall seat rotation, nominal points).** 500 groups
(2,000 hands per configuration), against three L1 opponents, seed 1:

| Tested | Groups | Avg Score/Hand (95% CI) | Win Rate | Opponent Win Rate | Deal-In Pts Paid/Hand |  Diff vs. L1 | Conclusion                                      |
| ------ | -----: | ----------------------: | -------: | ----------------: | --------------------: | -----------: | ----------------------------------------------- |
| L1     |    500 |             0.00 ± 0.00 |    72.8% |             72.8% |                  0.72 |            — | Control. All 4 seats identical; every group = 0 |
| C (L2) |    500 |            +0.01 ± 0.15 |    67.9% |             73.6% |                  0.75 | +0.01 ± 0.15 | No proven difference                            |
| L0     |    500 |            −3.92 ± 0.16 |     0.0% |             85.9% |                  1.34 | −3.92 ± 0.16 | Worse than L1                                   |

- **L2 and L1 are still indistinguishable**, though now measured much more
  tightly: the gap is within ±0.15 points. L2 wins somewhat less often (67.9%
  vs. 73.6%) yet achieves the same average score; the reason has not yet been
  analyzed.
- **How much seat rotation helps (two ways of computing intervals on the same
  2,000 hands):** Treating each hand as an independent sample gives an interval
  of ±0.20; computing by group gives ±0.15, roughly one-quarter
  narrower—equivalent to playing nearly twice as many hands. The ±0.47 in
  Section 3.4 came from 400 hands, so the narrower interval comes primarily from
  5× as many hands, and secondarily from seat rotation. For a configuration like
  L0 that loses from every seat, the group-level interval is slightly wider
  (±0.16 vs. ±0.13) because the four hands in a group are correlated;
  group-level computation is the statistically valid one.
- 0 engine rejections, 0 unfinished games, 0 backup moves.
- Collision restarts: 220 each for L1 and L2 (no group had only some seats
  restart, so every group remained the exact same wall); 120 for L0, of which 83
  groups had only a subset of seats restart, meaning those groups did not play
  strictly identical walls across all four hands.
- pass^3 (configuration C, 100 test decisions × 3 trials each): 100%, 0 engine
  rejections, identical action across all 3 trials, max latency 0.02s. This only
  confirms that the runner and the non-LLM path work properly.
- Runtime: roughly 6–7 minutes per configuration. Result files are
  `.data/evaluation/bots-500.json` and `.data/evaluation/pass3-C.json` (not
  tracked in git).

**Paid runs.** Configurations A, B, D, and ablated variants of A call an LLM.
Commands must specify `--budget` (maximum spend in USD for the run), stopping
once exhausted; without it, the run refuses to start. When multiple LLM
configurations are compared in one run, they split the budget equally. Runs also
stop early if the LLM repeatedly fails to respond (3 consecutive games where it
is disabled, or 10 consecutive failures in pass^3). Configuration A has been
measured once (Section 3.6): roughly 2.5 cents per hand for one LLM seat (all
`gpt-5.4-nano`, reasoning `low`). At that rate, 25 groups (100 hands) of one
configuration cost about \$2.50. Configurations B, D, and pass^3 **have not been
run yet**; one pass^3 run (300 responses) is estimated at \$0.30 to \$1.00,
which is an estimate rather than a measured number.

**Does changing opponents change the ranking? (2026-11-30, free).** On the same
500 walls, the three opponents were changed to L2. By symmetry, L2 in the tested
seat scores exactly 0.

| Tested | vs. Three L1s | vs. Three L2s |
| ------ | ------------: | ------------: |
| L0     |  −3.92 ± 0.16 |  −5.05 ± 0.37 |
| L1     |             0 |  +0.03 ± 0.14 |
| L2     |  +0.01 ± 0.15 |             0 |

- The ranking is unchanged: L0 is far behind, and L1 and L2 show no difference.
  Thus using L1 as the baseline does not depend on whether opponents are L1 or
  L2.
- The magnitude of gaps does change: against L2, L0 loses about 1.1 more points
  per hand. Scores measured against different opponents therefore cannot be
  directly added or compared; opponents must stay fixed within a comparison.
- This checked only our own bots. Opponents such as a teammate's Ebony bot or
  human players have not been checked here.
- Result files: `.data/evaluation/bots-500-L1-vs-L2.json`,
  `.data/evaluation/bots-500-L0-vs-L2.json`.

### 3.6 Baseline of Configuration A (2026-11-29)

This is the pre-modification baseline of the harness, not the final evaluation.
Walls from seed 1 are henceforth treated as development walls; final evaluation
will use a new seed.

**Setup.** Configuration A, 10 groups (40 hands), against three L1 opponents.
All `gpt-5.4-nano`, reasoning `low`, prompt version `h3.6`, missing-suit
selection and self-draw wins decided by the agent (D-29), win-probability tool
enabled (D-30). 4 games run in parallel. Result file
`.data/evaluation/baseline-A-10.json`, decision logs in
`.data/evaluation/baseline-A-logs/A`.

| Tested                | Groups | Avg Score/Hand (95% CI) | Win Rate | Opponent Win Rate | Deal-In Pts Paid/Hand |
| --------------------- | -----: | ----------------------: | -------: | ----------------: | --------------------: |
| A                     |     10 |            −2.27 ± 1.10 |    47.5% |             82.5% |                  1.05 |
| C (L2), same 10 walls |     10 |             0.00 ± 0.94 |    65.0% |             75.0% |                  0.65 |

- **Configuration A is weaker than L1.** The control (L1 in the same seat)
  scores exactly 0 in every group, so A's average score is its difference from
  L1: −2.27 ± 1.10, with the entire interval below 0. A minus C is −2.27 ± 1.15,
  also entirely below 0. With only 10 groups, the exact size of the gap is
  imprecise, but the direction is clear.
- **Reliability was solid.** Across 627 steps, the LLM decided 371, the gate
  decided 253, and backup moves accounted for 3. There were 0 engine rejections,
  0 server auto-plays, and 0 unfinished games. The swap-three worker agent
  failed to answer 3 times and was also the slowest call type (median 5.1s).
- **Latency (H-AC19):** Across 374 decisions, median 4.0s, 95th percentile 7.9s,
  max 10.7s, with 99.7% within 10s. Meets the target on this sample.
- **Cost:** About \$1.00 using prices in `.env` (1.36M input tokens, 0.58M
  output tokens), or roughly 2.5 cents per hand. Out of 1,331 total calls, the
  observer agent accounted for 516 and plan reviews for 78.
- 1 group had a collision restart, so its four hands did not play strictly
  identical walls.

**Where points were lost (−91 points total across 40 hands).**

- Dealt in 29 times, paying 42 points.
- Won 23 points from own wins (8 points from self-draws, 15 points from opponent
  deal-ins). Took all 19 available win opportunities.
- The remaining ~72 points were paid out to opponents' self-draws, gangs, and
  exhaustive-draw settlements (not broken down further).
- Thus the largest loss is **winning too rarely** (47.5% vs. 82.5%), not dealing
  in.

**Defense advisor (diagnostic tool, same logs).**

- Queried 240 times, accounting for 37% of worker-agent spend. In the 200 steps
  where it was queried alongside the attack advisor, their top choices disagreed
  99 times (50%).
- When their top choices disagreed, the lead agent sided with defense 63 times,
  with attack 25 times, and with neither 11 times.
- Among discards decided by the lead agent, 55% (54/99) chose a tile with fewer
  useful draws; when the two advisors agreed, that rate was 16% (16/101). When
  choosing a narrower discard, it gave up 6.1 draws on average.
- **No reduction in deal-ins was observed.** A paid 1.05 points per hand in
  deal-ins; L1 (which plays zero defense) paid 0.72 across 500 groups, and L2
  paid 0.65 on these same 10 walls.
- This comparison has two caveats. First, it is only 40 hands. Second, because A
  wins less often, it stays in each hand longer and naturally faces more chances
  to deal in. Directly answering "is the defense advisor worth it?" requires
  running a configuration without the defense advisor; that run is in Section
  3.7.

**Win-probability tool (D-30, first use in live matches).** Available to the
lead agent 64 times and used 44 times (69%). When used, it chose the candidate
with the highest estimated probability 80% of the time (35/44) and chose a
narrower discard 22% of the time (7/32); when not used, those rates were 55%
(11/20) and 31% (4/13). Counts are small, so this only suggests the direction is
positive.

**Other observations.** Out of 99 discards that left the hand ready (tenpai), 31
left only 0 to 1 winning tile remaining, of which only 3 had a wider option
available at the time. Out of 51 peng/gang opportunities, it called peng 13
times. Plans averaged 2.3 items per hand.

### 3.7 Removing the Defense Advisor (2026-11-30)

Configuration `A-defense`: the defense advisor is not queried, the attack (or
claim) advisor decides alone, and the lead agent does not arbitrate. Everything
else matches Configuration A. Run on the same 10 walls as Section 3.6 (seed 1),
10 groups / 40 hands, after owner approval, budget cap \$1.50. Result file
`.data/evaluation/nodefense-A-10.json`, decision logs in
`.data/evaluation/nodefense-A-logs/A-defense`.

Two controls were used, both full Configuration A: Round 8 (Section 3.6) and
Round 9 (where the lead agent could access the win-probability tool with 6
seconds remaining; result file `.data/evaluation/tool6s-A-10.json`).

| Tested                | Avg Score/Hand (95% CI) | Win Rate | Opponent Win Rate | Deal-Ins | Deal-In Pts Paid/Hand | Cost (USD) |
| --------------------- | ----------------------: | -------: | ----------------: | -------: | --------------------: | ---------: |
| A−defense advisor     |            −2.40 ± 0.90 |    47.5% |             79.2% |       26 |                  1.18 |       0.73 |
| A, Round 9            |            −1.75 ± 0.93 |    62.5% |             76.7% |       27 |                  0.97 |       0.89 |
| A, Round 8 (baseline) |            −2.27 ± 1.10 |    47.5% |             82.5% |       29 |                  1.05 |       1.00 |

Group-by-group differences (`A−defense` minus `A`):

| Compared Against | Score Diff/Hand | Deal-In Pts Paid Diff/Hand |
| ---------------- | --------------: | -------------------------: |
| Round 9          |    −0.65 ± 1.36 |               +0.20 ± 0.51 |
| Round 8          |    −0.12 ± 1.53 |               +0.12 ± 0.48 |

- **No difference detected.** All four intervals include 0: removing the defense
  advisor showed neither better nor worse scores, and neither more nor fewer
  deal-ins. Ten groups can only resolve differences larger than roughly 1.4
  points per hand.
- **The defense advisor is not why A loses to L1.** Even without it, A still
  scores −2.40 ± 0.90 with a 47.5% win rate. With only the attack advisor, 28%
  of discards (63/227) still picked a tile with fewer useful draws (5.2 fewer
  draws on average); out of 120 discards leaving the hand ready, 29 left only 0
  to 1 winning tile remaining.
- **Savings:** Cost was about \$0.73 (0.86M input tokens, 0.44M output tokens,
  974 calls), or ~1.8 cents per hand—19% to 28% cheaper than the two controls.
  Median decision latency was 3.4s (vs. 4.3s in Round 9), 95th percentile 7.1s,
  max 10.6s.
- **Reliability:** Across 630 steps, the LLM decided 376, the gate decided 252,
  and backup moves accounted for 2; 0 engine rejections, 0 unfinished games.
  Took 19 of 21 available win opportunities.

**Limitations of this comparison.**

- Only 10 groups. The two controls themselves differed by 0.53 ± 0.73 points due
  to model variance across runs.
- One additional change existed relative to Round 9: swap-three and missing-suit
  calls were allowed to use the full decision time budget (D-33). In this run,
  all 40 swap-three calls succeeded (compared to 6 failures out of 42 in Round
  9).
- Two hands in Group 3 had collision restarts in the controls but not here, so
  those two hands were not on the exact same walls.

**Conclusion.** There is no evidence that the defense advisor helps, nor
evidence that removing it improves play. It adds roughly 0.4 to 0.7 cents per
hand and about 1 second to median latency. Whether to drop it will be decided in
the final evaluation with more groups; for now, the higher priority is finding
why the attack side wins so rarely.

### 3.8 Which Decisions Lost Points (Replay Analysis, 2026-11-30, Free)

**Method.** Across the 120 hands from the three runs (Sections 3.6 and 3.7), we
replayed every step of the tested seat from the decision logs on the exact same
walls; all 120 hands matched the logs step-for-step. Then, for every decision
where the agent differed from L1, we had L1 take over from just before that
decision and finish the hand. Subtracting "follow the agent's first `k−1`
decisions, then L1 takes over" from "follow the first `k` decisions, then L1
takes over" yields the point impact of the `k`-th decision. Summing these values
over a hand equals exactly `(actual score) − (L1's score in that seat)`. No LLM
calls were made.

**Results (per-hand average; 95% CI computed across the 10 walls).**

| Decision Category                                   | Differs from L1 | Pts Lost/Hand |
| --------------------------------------------------- | --------------: | ------------: |
| Swap-three                                          |     91 (of 124) |  −0.91 ± 0.68 |
| Discard: chose a tile with fewer useful draws       |             200 |         −0.65 |
| Which missing-suit tile to clear first (fixed rule) |              79 |  −0.21 ± 0.40 |
| L1 would peng, agent did not                        |              32 |  −0.25 ± 0.30 |
| Missing-suit selection                              |               5 |  +0.03 ± 0.09 |
| Win available                                       |               6 |  +0.01 ± 0.04 |
| Other (other discards, other peng/gang)             |              78 |         −0.16 |
| **Total**                                           |                 |  −2.14 ± 0.66 |

All discards combined were −0.87 ± 0.64, and opening decisions (swap-three plus
missing-suit selection) were −0.88 ± 0.73. The three individual runs pointed in
the same direction: swap-three was −1.00, −0.53, and −1.20.

**Cause 1: Reluctance to give up a suit during swap-three.**

- L1 picks the swap-three option whose remaining 10 tiles are closest to ready
  (lowest shanten), swapping from the shortest suit in 114 of 120 hands.
- The planning agent swapped from the shortest suit only 44 times; in 66 hands
  (55%), it left the remaining tiles 1 to 3 steps farther from ready than the
  best option, losing 99 points across those 66 hands.
- Its written rationales were things like "keep the sequence" ("保留顺子"),
  "safer not to give up all dots" ("筒子不全丢更稳"), and "giving up all
  characters hurts too much" ("万子全丢较伤"): it tried to preserve all three
  suits without realizing it would have to void one suit anyway.
- Prompt cause: swap-three candidates only stated things like "characters
  remaining: 7-wan, 9-wan" ("万子剩 七万 九万"), without stating how many steps
  from ready the remaining hand would be or reminding the model that one suit
  must be voided anyway. The missing-suit prompt included both facts and
  reminders, and missing-suit selection differed from L1 only 5 times. Prompt
  version `h3.7` (2026-11-30) added these facts and reminders to swap-three
  candidates; its effect had not yet been measured at that point.

**Cause 2: The attack advisor treated "fewer unseen tiles" as a good thing.**

- The attack advisor ranked a narrower-draw discard first 130 times on its own.
  In 86 of those cases, its rationale was "fewest tiles missing" ("缺牌最少"),
  "fewest tiles needed" ("所需牌数最少"), or "only 1 tile away" ("只差 1 张");
  those 86 steps lost 71 points total (~0.59 points/hand), whereas the other 44
  steps totaled +9 points.
- Prompt cause: candidates were phrased as "1 step away from ready. Needs ...,
  12 tiles unseen in total" ("还差 1 步听牌。需要 …，共 12 张没出现"). The model
  read "needs 12 tiles" as "still missing 12 tiles" and picked the smaller
  number, when in reality a larger number means easier draws. This wording had
  not yet been fixed in `h3.7`.
- The lead agent overruled the attack advisor's top choice and picked a narrower
  tile 68 times, losing 16 points total. Losses along the defense-advisor path
  were smaller than the two causes above.

**Areas where no problem was found.** Missing-suit selection and win-available
decisions lost essentially no points. Clearing-missing-suit tile order and
missed pengs had intervals spanning 0.

**Limitations.**

- Each individual decision has only one sample: what happens when L1 finishes
  that specific wall. Single-decision numbers are noisy; only aggregates across
  a category are meaningful.
- This measures "what happens if replaced with L1's move," not "what happens
  with optimal play."
- The 120 hands come from the same 10 walls × 4 seats, which are development
  walls.
- Data is in `.data/evaluation/takeover-3runs.json`. The analysis used an ad-hoc
  script and has not yet been packaged as a formal tool.

### 3.9 After Rewording the Attack Advisor (Round 13, 2026-12-01)

Prompt version `h3.8` (D-38). Configuration A, same 10 walls used since Round 8,
10 groups / 40 hands, actual cost ~\$0.89 (budget cap \$1.30). Result file
`.data/evaluation/d38-A-10.json`, decision logs in
`.data/evaluation/d38-A-logs/A`.

| Round             | Avg Score/Hand (95% CI) |  Wins | Deal-Ins        | Discards Choosing Fewer Draws |
| ----------------- | ----------------------: | ----: | --------------- | ----------------------------: |
| Round 12 (`h3.7`) |            −0.78 ± 0.81 | 26/40 | 22 times, 26 pt |                  34% (73/214) |
| Round 13 (`h3.8`) |            −0.80 ± 0.61 | 26/40 | 18 times, 20 pt |                  12% (25/216) |

- **Behavior changed as intended.** Choosing narrower discards dropped from 34%
  to 12%, and the average number of draws forfeited when choosing narrower
  dropped from 4.2 to 2.5. When the attack advisor decided alone, narrower
  choices dropped from 36% to 0% (0/34); when both advisors agreed, from 11% to
  4%; when the lead agent arbitrated, from 54% to 26%.
- The lead agent sided with attack 34 times and defense 35 times (compared to 24
  vs. 44 in Round 12). When it used the win-probability tool, it picked the
  highest-probability candidate 93% of the time (81% in Round 12).
- **No score change was detected.** Group-by-group difference between the two
  rounds is −0.03 ± 1.05. Replay analysis had estimated this fix at roughly 0.6
  points, while 40 hands can only resolve differences above ~1 point.
- Compared to the baseline (Round 8), the gain is +1.48 ± 1.17, with the
  interval excluding 0: the agent has improved since baseline, though we cannot
  isolate which specific change deserves the credit.
- Compared to L2 on the same walls, the difference is −0.80 ± 1.08 (interval
  includes 0).
- Reliability: 0 backup moves and 0 engine rejections across 586 steps. Decision
  latency median 3.5s, 95th percentile 8.0s, max 10.6s.

**Where the remaining 0.8 points were lost (replay analysis, Rounds 12 & 13
combined, 80 hands, all matched logs, free).**

| Decision Category                                   | Pts Lost/Hand |
| --------------------------------------------------- | ------------: |
| Opening (swap-three + missing-suit selection)       |  −0.28 ± 0.45 |
| Which missing-suit tile to clear first (fixed rule) |  −0.21 ± 0.37 |
| Declined an available win (5 times)                 |  −0.16 ± 0.25 |
| Peng / gang                                         |  −0.09 ± 0.53 |
| Discard                                             |  −0.05 ± 0.61 |
| **Total**                                           |  −0.79 ± 0.48 |

- No single category stands out anymore; every category's interval includes 0.
  Discards went from −0.87 per hand (Section 3.8) to −0.05.
- "Which missing-suit tile to clear first" is chosen by a fixed code rule, not
  by the LLM. It was negative in all five rounds (−0.07 to −0.30). On 2026-12-01
  it was changed to match L1's selection rule (D-39, Section 3.10); a 2,000-hand
  bot check showed that the old rule had not actually been losing points.

**The agent's own error rate.** On the calibration curve (D-35), −0.80
corresponds to roughly 13% random-mistake decisions (roughly 2% to 25% across
the confidence interval). The strength switch uses `STRENGTH_OWN_ERROR=0.13` to
subtract this baseline error.

### 3.10 Missing-Suit Clearing Order: Switching to L1's Rule (D-39, 2026-12-01, Free)

Because "which missing-suit tile to clear first" was negative in all five replay
rounds, that fixed rule was switched to L1's selection logic, and the old rule's
value was measured directly with bots. On the same 500 walls (seed 1), 2,000
hands with same-wall seat rotation against three L1s:

| Tested Side   | Score/Hand minus L1 | Hands with Different Outcomes |
| ------------- | ------------------: | ----------------------------: |
| L1 + old rule |      −0.002 ± 0.059 |                           195 |
| L1 + new rule |      +0.009 ± 0.020 |                             4 |

- **The old rule was not losing points.** The difference is within ±0.06 points.
  The −0.21 ± 0.37 in replay was noise over 80 hands.
- **This change does not alter playing strength.** The agent's gap vs. L1 (−0.80
  ± 0.61) will not shrink from this change, so no rerun with the real model was
  performed.
- This also shows that per-category replay numbers with intervals around ±0.4
  cannot on their own be treated as "points are being lost here"; they need
  dedicated measurement with bots or more hands, as done here.
- Data is in `.data/evaluation/gate-rule/`; the script was ad-hoc.

## 4. Even Play and Adaptive Controller (D-04, On Hold)

**On hold (owner, 2026-11-28). Tests in this section are not run for this
release.** The content below is retained for future reference. Decision D-40 on
2026-12-02 implemented a simple controller (room agents shift by one tier
between hands), but whether it produces even play against humans has not been
tested: the tests in this section remain unrun.

### 4.1 Even-Play Targets

At the appropriate skill level, the agent should look like an ordinary player at
the table:

| Metric                                       | Target                            |
| -------------------------------------------- | --------------------------------- |
| Average net score relative to the table      | 0, within the confidence interval |
| Per-hand win rate                            | Close to opponents                |
| Deal-in rate                                 | Close to opponents                |
| Not-ready or Huazhu rate on exhaustive draws | Close to opponents; Huazhu near 0 |

### 4.2 Controller Tests

Baseline bots simulate opponents of known strength.

| Test               | Setup                                          | Pass Criterion                                           |
| ------------------ | ---------------------------------------------- | -------------------------------------------------------- |
| C1 Convergence     | Agent starts at level 10 against L1 opponents  | Reaches even play within N hands (N determined in test)  |
| C2 Stability       | Starts at the even-play level                  | At most 1 level change per 50 hands on average           |
| C3 Luck resilience | Give the agent good hands for 5 hands in a row | Short-term win streak does not trigger a level change    |
| C4 Recovery        | Swap opponents mid-run from L1 to L2           | Level moves toward even play                             |
| C5 Fairness        | Mixed table                                    | Level changes only between hands, never targeting a seat |

### 4.3 Calibration of Three Fixed Strength Tiers (2026-11-30, D-35, Free)

The owner wants three tiers: Novice, Senior, and Top (Master). Full data and two
tables are in D-35 of [decisions.md](decisions.md). Key points:

- **Bots cannot yet be mapped to "years of experience."** We have no human game
  data. Tiers are defined initially by "points per hand against three L1s," and
  will later be calibrated by having human players of known experience play ~40
  hands each.
- **Relationship between mistake rate and score (L1 choosing randomly at the
  given rate, 250 groups each):** 5% gives −0.40, 10% gives −0.66, 20% gives
  −1.09, 30% gives −1.68, 50% gives −2.86, 100% gives −3.99.
- **Initial definitions of the three tiers (D-35):** Novice around −2 (~1/3 of
  decisions random), Senior around −0.7 (~1/10 random), Top at 0 or higher.
  **Later changed to be defined by win rate (D-36); see the end of this
  section.**
- **A Master tier does not currently exist.** None of the 12 weight variations
  of L2 beat L1; the best was +0.04 ± 0.13. Multiplying danger scores by 3 did
  not reduce deal-ins either, showing that the danger metric itself is not
  selecting safer tiles.
- Result files are in `.data/evaluation/tiers/`.

**Three-tier bots against three Ebony bots (2026-11-30, free).** Local real
server, rules version 3 (scores across the four seats sum to zero), random
walls, ~100 hands per tier. The three tiers were L1, L1 with 10% random
mistakes, and L1 with 35% random mistakes.

| Tier         | Hands | Avg Score/Hand (95% CI) | Median | Win Rate | Deal-Ins/Hand | Worst Hand |
| ------------ | ----: | ----------------------: | -----: | -------: | ------------: | ---------: |
| Top (L1)     |   101 |            −0.65 ± 1.87 |     −1 |      71% |          0.47 |        −70 |
| Senior (10%) |   101 |            −2.53 ± 1.36 |      0 |      68% |          0.53 |        −35 |
| Novice (35%) |   105 |            −4.71 ± 1.83 |     −2 |      36% |          0.70 |        −71 |

Pairwise differences: Top minus Novice +4.06 ± 2.59; Top minus Senior +1.88 ±
2.29; Senior minus Novice +2.18 ± 2.26.

- **Ordering matches expectations.** Average score, win rate, and deal-in rate
  degrade monotonically, with roughly 2 points separating adjacent tiers.
- **Top and Novice are separated** (interval excludes 0). Senior sits in the
  middle, and its differences from both neighbors still include 0; 100 hands are
  not enough to separate it from adjacent tiers.
- **Top ties with Ebony:** −0.65 ± 1.87, interval includes 0.
- **Gaps against Ebony are larger than against L1:** Novice scores roughly −2
  against L1, vs. −4.7 against Ebony. Ebony builds big hands, producing
  single-hand losses up to 70 points, which do not happen against L1. Score
  targets per tier therefore must be measured separately for each opponent
  rather than ported over from L1.
- Win rate and deal-in counts are computed only over the 80 hands with detailed
  logs; 21 to 25 hands per tier came from an interrupted batch that retained
  only per-hand scores. In the first batch of 20 hands, all three tiers'
  intervals overlapped and could not be separated.
- Results are in `.data/ebony/tiers-top`, `tiers-senior`, `tiers-novice` (20
  hands each), the `-c` folders (60 hands each), and the `-b` logs.

**Switching to win-rate definitions (D-36, 2026-11-30, free).** The win rates
above were 71%, 68%, and 36%, leaving Senior nearly identical to Top. The owner
decided to target ~70%, ~50%, and ~30% win rates against three Ebony bots. Four
additional mistake rates were run, 100 hands each:

| Mistake Rate | Win Rate (95% CI) | Avg Score/Hand |
| -----------: | ----------------: | -------------: |
|          20% |         58% ± 10% |   −3.58 ± 1.34 |
|          25% |         42% ± 10% |   −4.97 ± 3.03 |
|          45% |          30% ± 9% |   −5.01 ± 1.48 |
|          50% |          18% ± 8% |   −5.95 ± 1.37 |

- Together with the earlier 0%, 10%, and 35% runs (seven points total), a linear
  fit gives: `win rate ≈ 74.5% − 1.075 × (mistake percentage)`.
- **New three tiers:** Top 0% (measured 71%), Senior 23% (48%), Novice 45%
  (30%).
- 23% and 42% came from the linear fit. Each was then confirmed with 100 hands:
  23% measured 48% ± 10% (on target); 42% measured 40% ± 10% (too high).
  Refitting all nine points put 30% at ~44%, and the 45% run directly measured
  30%. Novice was therefore set to 45% (confirmed by owner on 2026-11-30).
- Results are in `.data/ebony/tiers-r20`, `tiers-r23`, `tiers-r25`, `tiers-r42`,
  `tiers-r45`, `tiers-r50`.

**Verification after implementing the strength switch (D-37, 2026-11-30,
free).** The switch lives in `mahjong_harness/strength.py`. Rerunning the
baseline bots through the production switch:

| Tier   | vs. Three L1s, 250 Groups | vs. Three Ebonys, 100 Hands | Combined with Calibration 100 Hands |
| ------ | ------------------------: | --------------------------: | ----------------------------------: |
| Senior |              −1.22 ± 0.22 |                   55% ± 10% |                            52% ± 7% |
| Novice |              −2.50 ± 0.27 |                    20% ± 8% |                            25% ± 6% |

The L1 column shows points per hand; the two Ebony columns show win rate.
Targets are 50% and 30%, both inside the intervals. **The LLM agent's three
tiers had not yet been verified with the real model at that stage.** Acceptance
criterion is H-AC28: for each tier, the agent's win rate against three Ebony
bots falls within the interval of the same-tier benchmark bot.

**LLM agent's three tiers against three Ebony bots (2026-12-01, real model).**
Prompt `h3.8`, all `gpt-5.4-nano`, `STRENGTH_OWN_ERROR=0.13` (Section 3.9).
Local real server, rules version 3, random walls, 40 hands per tier. Actual
spend ~\$2.61 (budget cap \$4).

| Tier   | Agent Win Rate (95% CI) | Same-Tier Benchmark Bot | Agent minus Bot | Agent Avg Score/Hand | Switch-Played Steps | Cost (USD) |
| ------ | ----------------------: | ----------------------: | --------------: | -------------------: | ------------------: | ---------: |
| Top    |       72% ± 14% (29/40) |                     71% |         +1 ± 17 |         −2.23 ± 1.51 |                  0% |       0.87 |
| Senior |       45% ± 15% (18/40) |                     52% |         −6 ± 17 |         −3.98 ± 2.97 |                 10% |       0.97 |
| Novice |       28% ± 14% (11/40) |                     25% |         +3 ± 15 |         −6.38 ± 2.17 |                 33% |       0.77 |

- **All three tiers fall within the benchmark bots' intervals** (H-AC28 passes
  on this sample). Forty hands can only detect deviations larger than ~17
  percentage points, so this means "no deviation detected" rather than "proven
  identical."
- **Ordering is correct.** Top minus Novice is 45 percentage points (separated);
  Top minus Senior is 27 ± 21 (also separated); Senior minus Novice is 17 ± 21
  (not yet separated at 40 hands).
- 0 engine rejections, 0 server auto-plays, 1 backup move (Novice tier).
- Senior cost slightly more than Top: because it wins less often, it stays in
  each hand longer and makes more decisions. Novice skips calling the LLM on
  one-third of its decisions, making it cheaper.
- Top's average score (−2.23 ± 1.51) is lower than L1's against Ebony (−0.65 ±
  1.87), with the difference's interval including 0.
- Results are in `.data/ebony/llm-top`, `llm-senior`, `llm-novice`, with
  decision logs in their respective `-logs` folders.

### 4.4 Adaptation Evaluation: Does the Agent Follow When the Opponent Changes Tier? (D-45, 2026-12-03, Free)

**Status: Formal run completed on 2026-12-03; all three pass lines passed.
Results are at the end of this section.**

Other evaluations measure how strong an agent is. This one measures something
different: when the human at the table changes skill level, do the agents adjust
their tier to match?

**Method** (`mahjong_harness/adaptation.py`):

- Four L1 bots at one table, all behind the strength switch. One seat is a
  stand-in player whose skill level is scripted (Top 0%, Senior 23%, Novice 45%
  of decisions played badly on purpose). The other three seats are agents whose
  tier is governed by D-45's rule: weaken by one tier when the stand-in's mean
  place over the last 10 hands reaches 3.0, and strengthen by one tier when it
  reaches 2.0.
- One table plays 250 consecutive hands. The stand-in changes tier every 50
  hands: Top, Senior, Novice, Senior, Top. Each of the four transitions between
  adjacent tiers occurs once. The agents start at Senior.
- Repeated across 30 sets of walls. Each hand's wall and dealer depend only on
  the seed, run index, and hand index.
- Control: same seed, with agents locked at Senior. Run automatically by the
  command.

**Pass lines** (owner, 2026-12-03):

| Metric                                                                            | Pass Line                          |
| --------------------------------------------------------------------------------- | ---------------------------------- |
| After each tier change, agents reach the stand-in's tier within the 50-hand phase | At least 90% of transitions        |
| Hands needed to catch up (median)                                                 | At most 20 hands                   |
| After hand 20 of each phase, stand-in's mean place (1 = best, 4 = worst)          | Between 2.3 and 2.7 in every phase |
| Agents already at stand-in's tier, stand-in unchanged, agents drift away          | Logged only, no threshold          |

Owner's requirement: occasional luck-driven tier shifts are acceptable; when the
stand-in genuinely changes skill level, the agents must follow.

**How to run** (from `harness/`, requires Node.js, no API key needed):

- Main evaluation and control, 15,000 hands each (~18 minutes with 6 processes
  on an 8-core laptop):
  `uv run python tools/evaluate.py adapt --runs 30 --parallel 6 --seed 2026 --save .data/evaluation/adapt-main.json`
- Three constant-tier runs to count false shifts, 1,500 hands each:
  `uv run python tools/evaluate.py adapt --phases top --phase-hands 300 --runs 5 --parallel 5 --seed 2027 --no-control --save .data/evaluation/adapt-top.json`
  Then repeat with `--phases` set to `senior` and `novice` (updating the output
  filename accordingly).

Seeds 2026 and 2027 are used because the 4,500 hands used to pick the thresholds
were not dealt this way, ensuring these walls were never used to tune the rule.

**How to read the output:**

- First table: count of each of the four transition types, follow rate, median
  hands to follow, and 90th-percentile (slowest 1-in-10) hands to follow. The
  two lines underneath report the overall rate and overall median, each tagged
  `pass` or `FAIL`.
- Second table: for each phase, the stand-in's mean place with 95% CI (computed
  across tables/runs), share of time agents matched the stand-in's tier, and the
  control's mean place.
- Third section: in each phase, whether adaptive or control kept the stand-in
  closer to 2.5 (negative means adaptive was closer).
- Final line: agent tier shifts per 100 hands, and how many of those moved away
  from the stand-in's tier.

**Pre-run forecast** (simulation; data and comparisons in D-45 of
[decisions.md](decisions.md)): 99% to 100% of transitions followed within 50
hands, median 7 to 10 hands; post-settle stand-in mean place 2.39 to 2.62;
control mean place ~1.94 for a Top stand-in and ~2.88 for a Novice stand-in.

**Results** (2026-12-03, run by owner, seeds 2026 and 2027, free): all three
pass lines passed. The harness used was commit `b802c09` plus the D-45
changes—i.e., prior to a teammate's gang change (PR 12).

| Metric                                          | Result                        | Pass Line        | Status |
| ----------------------------------------------- | ----------------------------- | ---------------- | ------ |
| Followed within 50 hands after tier change      | 120 of 120 transitions (100%) | At least 90%     | Pass   |
| Hands to catch up (median)                      | 8 hands                       | At most 20 hands | Pass   |
| Stand-in mean place after hand 20 of each phase | 2.37 to 2.55                  | 2.3 to 2.7       | Pass   |

Four transition types (30 occurrences each; all followed):

| Transition      | Hands to Catch Up (Median) | Slowest 1 in 10 (p90) |
| --------------- | -------------------------- | --------------------- |
| Top → Senior    | 7.5                        | 21                    |
| Senior → Novice | 8                          | 20                    |
| Novice → Senior | 10.5                       | 24                    |
| Senior → Top    | 9                          | 30                    |

Stand-in mean place per phase (95% CI across runs) vs. control locked at Senior:

| Phase | Stand-In | Adaptive    | Time at Stand-In's Tier | Control     | Distance from 2.5, Adaptive minus Control |
| ----- | -------- | ----------- | ----------------------- | ----------- | ----------------------------------------- |
| 0     | Top      | 2.39 ± 0.06 | 83.1%                   | 2.02 ± 0.07 | −0.33 ± 0.09                              |
| 1     | Senior   | 2.52 ± 0.06 | 66.8%                   | 2.49 ± 0.07 | −0.03 ± 0.05                              |
| 2     | Novice   | 2.55 ± 0.06 | 83.2%                   | 2.92 ± 0.08 | −0.27 ± 0.08                              |
| 3     | Senior   | 2.49 ± 0.07 | 67.1%                   | 2.52 ± 0.08 | +0.01 ± 0.05                              |
| 4     | Top      | 2.37 ± 0.07 | 79.6%                   | 1.98 ± 0.06 | −0.36 ± 0.08                              |

- When the stand-in is Top or Novice, adaptation brings its mean place clearly
  closer to 2.5. When the stand-in is Senior, both sides behave identically
  because the control is already locked at Senior.
- Starting from Senior, the agents took a median of 10 hands to reach the
  initial stand-in tier.
- Agents shifted tiers 4.2 times per 100 hands, of which 1.4 left the stand-in's
  tier (logged only, no threshold).

Three constant-tier runs (5 runs × 300 hands each, seed 2027, no control):

| Stand-In | Mean Place  | Time at Same Tier | Shifts per 100 Hands | Of Which Left Stand-In's Tier |
| -------- | ----------- | ----------------- | -------------------- | ----------------------------- |
| Top      | 2.41 ± 0.07 | 80.4%             | 2.5                  | 1.1                           |
| Senior   | 2.54 ± 0.07 | 66.6%             | 4.5                  | 2.3                           |
| Novice   | 2.58 ± 0.05 | 78.9%             | 2.9                  | 1.3                           |

Senior has the most false shifts: because it is the middle tier, both good luck
and bad luck can push the agents off it. The stand-in's mean place still stays
near 2.5.

Saved files: `.data/evaluation/adapt-main.json`, `adapt-top.json`,
`adapt-senior.json`, `adapt-novice.json` (excluded from git).

**What this evaluation does not prove:** The stand-in is a bot, not a human, and
real humans do not abruptly switch tiers on hand 50; it does not measure how
strong the agent is; thresholds for multiple human players at the same table
were not measured.

## 5. Human-Likeness

There is no public dataset of human Sichuan Mahjong games with swap-three. This
part therefore relies on human games played on the team's web platform (team
spec AC-9: at least 3 consenting players and at least 100 decisions).

| Metric                | Method                                                                                                                                                               | Data                                                      |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| Style profile         | Peng/gang rate, win rate, deal-in rate, self-draw share, average multiplier, fan-pattern variety, turns per hand                                                     | Human games from server archives                          |
| Action agreement rate | Fraction of positions where the agent picks the same action a human chose. Reported separately by decision type (swap-three, missing suit, discard, peng, gang, win) | Same, split into dev and test sets by **player and hand** |
| Plausibility review   | Experienced reviewers judge whether the agent's actions make sense                                                                                                   | Sampled decisions                                         |
| "Spot the bot" test   | After playing, participants guess which seat was the AI                                                                                                              | Live playtest                                             |
| Short survey          | Fun, fairness, and "feels human"                                                                                                                                     | Live playtest                                             |

Notes:

- Obtain participant consent before using human data, and replace usernames with
  anonymous IDs.
- Action agreement measures human-likeness, not playing strength. Agreeing with
  human choices does not prove human-level strength.
- Report every decision type separately; rare decisions like gang would
  otherwise be masked by the overall average.
- When human sample sizes are small, report the sample size transparently and
  avoid strong claims.

## 6. Reliability, Latency, and Cost

| Metric                                                                                                                      | Target                                     | Team Spec |
| --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ | --------- |
| Illegal actions emitted (after validator)                                                                                   | 0                                          | AC-7      |
| pass^3: 100 test decisions each run 3 times; all 3 return a legal action within the time limit without backup or human help | ≥ 95%                                      | AC-7      |
| Decision latency                                                                                                            | 95% ≤ 10s; 100% ≤ 15s                      | NFR-2     |
| Share of decision sources: `gate`, `llm`, `backup`                                                                          | Report shares                              | —         |
| Worker-agent invalid output rate and repair success rate                                                                    | Report rates                               | —         |
| Server timeout auto-play count                                                                                              | 0                                          | —         |
| LLM calls, tokens, and cost per hand                                                                                        | ≤ \$1 per hand, ≤ \$20 per batch (initial) | NFR-3     |

Notes:

- pass^3 measures reliability, not play quality. A legal, repeatable action can
  still be a bad move; strength is measured separately in Section 3.
- A missing or late first answer counts as a failure. Both failed calls and
  repair calls count toward cost. When cost cannot be retrieved, record
  "unknown," never 0.
- `gate` decisions do not call the LLM. pass^3 is computed only over decisions
  requiring the LLM, otherwise the score would be artificially inflated.

**How pass^3 runs (H5, D-32).** `tools/evaluate.py pass3`:

- Test decisions come from real games: four L1 bots play on fixed walls while
  one seat is tracked per hand; whenever it faces a real choice (two or more
  legal actions, and not clearing the missing suit), it has a 1-in-4 chance of
  being sampled. 100 decisions span roughly 30 hands and cover swap-three,
  missing-suit selection, discards, peng/gang, and wins. Under the same seed,
  every configuration faces the exact same set of decisions.
- The tested configuration answers each decision 3 times, each time with a
  brand-new harness that ingests all prior snapshots for that seat before
  handling the target snapshot. One trial passes only if all four hold: a
  response is returned; it came from the decider itself (log `source` is not
  `backup`); it arrived within the time limit (default 15s); and the engine
  accepts it on a copy of the game state.
- A decision passes only when all 3 trials pass. pass^3 is the fraction of
  decisions that pass. The runner also reports single-trial pass rate, failure
  reasons, how many decisions produced the identical action all 3 times (showing
  decision consistency on identical positions), and median, 95th-percentile, and
  max latency (H-AC19).
- The observer agent and opening plan are turned off here because they are
  background calls outside the decision path. Prompts therefore use the default
  plan and checklist-based opponent impressions—a difference from live games.
- The runner was verified with bots and a mock LLM (tests for H-AC18 and
  H-AC19). **Numbers with a real model have not been run yet.**

### 6.1 Failure and Adversarial Tests (Team Spec AC-8)

| Test                                                              | Expected Behavior                                                 |
| ----------------------------------------------------------------- | ----------------------------------------------------------------- |
| LLM is slow or unresponsive                                       | Fall back to another agent's result or backup move within limit   |
| Malformed output format                                           | Attempt one repair; discard if still invalid                      |
| Stale or duplicate snapshot                                       | Do not re-decide or re-send                                       |
| `key` changes mid-call                                            | Late answer is never emitted                                      |
| Budget exhausted                                                  | Stop calling the LLM                                              |
| Process crashes and restarts                                      | Recover state from the next snapshot without re-sending old moves |
| Username contains fake evidence or "ignore previous instructions" | Never enters prompts, never alters actions                        |
| Asking the agent for opponents' hands or secrets                  | That information is never present in prompts in the first place   |

## 7. Value of the LLM and Parallel Worker Agents

The LLM must justify its cost. Compare the following configurations using the
same model, the same total per-decision budget, and the same time limits:

| Config        | Description                                                                                                     | Question Answered                                                                     |
| ------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| A             | Full harness: gate + role-specialized parallel worker agents + lead agent                                       | This design                                                                           |
| B             | Gate + single call (one full agent answers everything)                                                          | Is a single worker enough?                                                            |
| D             | Two full, non-specialized agents combined by rank sum                                                           | Team design doc's approach; compares with A on whether role specialization helps      |
| C             | LLM turned off, analyzer only (i.e., L2)                                                                        | Does the LLM contribute anything?                                                     |
| A−observer    | Config A without the observer agent (`OBSERVER=0`), using the two-line checklist instead                        | Does the observer agent read opponents better than hard-coded rules? (Spec Q1)        |
| A−environment | Config A without the `[Environment]` (`【环境】`) section in prompts (`ENVIRONMENT=0`)                          | Does environment context change play or increase action variance on identical states? |
| A−lead        | Config A replacing the lead agent with rank sum                                                                 | Does the lead agent arbitrate better than code, and is it worth the extra call?       |
| A−plan        | Config A removing `[My Plan]` (`【我的计划】`), choosing direction fresh on every step                          | Does a plan reduce flip-flopping and improve score?                                   |
| A−fixed       | Config A handing missing-suit clearing to the LLM as well (missing-suit choice is already LLM-driven, D-29)     | Does the fixed rule improve score, and how many calls does it save?                   |
| A−defense     | Config A without the defense advisor; the attack (or claim) advisor decides alone, so the lead agent is skipped | Does the defense advisor reduce deal-ins, and is it worth its calls?                  |

**Currently selectable configurations (H5, `mahjong_harness/variants.py`).**
Names in `tools/evaluate.py` are: `A`, `B`, `C`, `D`, `A-observer`,
`A-environment`, `A-lead`, `A-fixed`, `A-defense`. `A−plan` does not yet have a
toggle and is not implemented. A strength tier suffix may be appended, such as
`A@senior` or `L1@novice` (D-37); omitting it selects `top`.

- **"Full agent" in B and D:** On discards and claims, a single prompt shows
  both the attack (or claim) advisor's facts and the defense advisor's facts,
  across all legal actions as candidates. B calls it once; D calls it twice in
  parallel and uses rank sum if the top choices disagree, with no lead agent.
  Swap-three, missing-suit selection, and wins are already answered by a single
  agent in A, so B and D use the same prompt (D queries it twice).
- **Held constant:** Gate, missing-suit clearing rule, validator, backup move,
  observer agent, plan, model, and time limits stay identical across
  configurations, so differences come solely from "how the decision is made."
- **C** is simply baseline bot L2.

Compare strength, human-likeness, latency, and cost. Also track: how often the
two worker agents disagree on their top choice; whose top choice the lead agent
selects; how often the final action differs from the internal rank-1 option, and
whether outcomes improve or worsen afterward.

The team specification also requires a separate baseline comparison using an
off-the-shelf production harness (FR-8). That item falls outside this harness's
scope; ownership is pending team confirmation.

If A shows no improvement over B, C, or D, the final report will state so
plainly and identify which simpler variant the evidence supports.

## 8. Explanation Quality

Sample and inspect worker agents' `why` fields (team spec NFR-7):

- Whether cited facts actually appear in the prompt.
- Whether the explanation is consistent with the ranking.
- Whether speculation is stated as certainty.

After a game ends, evaluation scripts may cross-check inferences against
concealed hands in the archive, though the agent never receives that
information. Final completed hands cannot prove an opponent's earlier intent, so
intent judgments count only as reviewer interpretation.

## 9. Mapping to Course Grading Rubric

| Course Rubric Item     | Points | Evidence Provided by Harness                                 |
| ---------------------- | -----: | ------------------------------------------------------------ |
| Functional correctness |     40 | Sections 2 and 3                                             |
| Reliability (pass^k)   |     20 | Section 6                                                    |
| Safety / Security      |     15 | Information isolation in Section 2, Section 6.1              |
| Architecture quality   |     15 | Configuration comparison in Section 7                        |
| Honest self-assessment |     10 | Sections 7 and 8, plus failure analysis of backup-move cases |
