# Sichuan Blood Battle benchmark results

<!-- fixed-results:start -->

![Mean net points per 100 rounds and individual GPT run totals](figures/fixed-opponent-leaderboard-and-reruns.png)

Each candidate played the same 25 deals from all four seats against three Simple
bots. Each GPT score is the mean of its completed 100-round runs. Each rule bot
played one run. The scores per 100 rounds are **Ebony** +447, **Joaquin** +410,
**GPT-6.1 Terra** +374, **To-G** +354, **GPT-5.4 mini** +290, **GPT-5.4 nano
baseline** +233.67, **GPT-5.4 nano · h3.8** +215.67. The team used two LLM
workers and a fixed rule for clearing the declared missing suit.

Across 3 matched 100-game runs, the full nano harness averaged +215.67 points
and the clear-first baseline averaged +233.67. The average absolute change for
the same deal and seat was 3.51 points for the harness and 5.43 for the
baseline.

The two 100-game totals averaged +290 for GPT-5.4 mini and +374 for GPT-6.1
Terra. The score table includes both totals and the number of winning hands in
each run.

[Score table](fixed/leaderboard.md) · [Download SVG](fixed/leaderboard.svg) ·
[Download high-resolution PNG](fixed/leaderboard.png) ·
[Original scores, game IDs and archive digests for 700 rounds](fixed/leaderboard.json)

<!-- fixed-results:end -->

## Matched 3-run nano comparison

![GPT-5.4 nano across three matched 100-hand runs](figures/matched-100-rounds-three-runs.png)

Each policy played 300 hands (three matched 100-hand runs on the same 25 deals
from all four seats) against three Simple bots. The full harness (`h3.8`, which
uses nano for ordinary decisions and mini when a win can be declared) averaged
**+215.7 net points** and **58.3 wins** per 100 hands, while the clear-first
baseline (nano throughout) averaged **+233.7 net points** and **42.3 wins** per
100 hands.

## Action agreement with Ebony

![Exact action agreement with Ebony](agreement/models.png)

Ebony replayed all 300 harness games from the seat's visible information. The
[decision comparison](agreement/models.md) gives exact matches and denominators
for each model, including separate results for LLM decisions, the fixed
clear-first rule and each game phase. [Download SVG](agreement/models.svg) ·
[Per-decision JSON](agreement/models.json)

## Four-player mixed table (100 matched rounds)

![Four-player table cumulative net points over 100 rounds](figures/mixed-table-cumulative-net-points.png)

Across 25 random opening deals rotated across all four seats (100 rounds),
**Ebony** finished at **+133**, **Joaquin** at **+70**, **To-G Clear First** at
**+7**, and **GPT-5.4 nano · h3.8** at **-210**.

![Full harness vs. baseline at a four-player table](figures/mixed-table-harness-vs-baseline.png)

On the same 100 matched four-player rounds, the full `h3.8` harness won **52
hands** (vs. **39** for the clear-first baseline) and finished 29 points lower
(**-210** vs. **-181**), reflecting higher kong and win payments against strong
rule-based opponents.

## Adaptive difficulty evaluation

![How quickly do Mahjong opponents adapt to a player?](figures/adaptive-difficulty-evaluation.png)

Across 30 tables × 250 hands per group (15,000 hands total using L1 rule-based
bots, no LLM calls, seed 2026), three opponents adjusted their tier from the
player's rolling 10-hand average rank while the simulated player switched tiers
every 50 hands. All **120 / 120** tier changes were tracked within 50 hands with
a **median of 8 hands** to match, keeping the player's mean rank in the final 30
hands of each phase at **2.37–2.55** (target range **2.3–2.7** around the evenly
matched 2.5 benchmark).

## Offline dashboard and reference examples

Download [the offline dashboard](index.html) and open it in a browser to inspect
the fixed-opponent standings, Ebony action agreement and QA methodology examples
with embedded vector charts. The 100-round mixed-table and adaptive-difficulty
figures above are published as high-resolution PNGs in [`figures/`](figures/).

| Experiment                 |     Published games | Results                                                                                                                                                                                                              |
| -------------------------- | ------------------: | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rule-based reference games | 400 official rounds | Four control candidates each played 25 deals from every seat against three Simple bots. [Control scores](fixed/results.md) · [Control chart](fixed/totals.svg) · [Control round scores](fixed/results.json)          |
| Action agreement example   |         8 QA rounds | Simple matched Ebony on 81 of 157 eligible decisions (51.6%). [Phase breakdown](qa/agreement/agreement.md) · [Chart](qa/agreement/agreement.svg)                                                                     |
| Mixed-table example        |         4 QA rounds | Ebony, Joaquin, To-G Normal and the team's local L2 policy rotated through four seats on one deal. [Score table](qa/mixed/results.md) · [Chart](qa/mixed/totals.svg) · [Round scores in JSON](qa/mixed/results.json) |

The two QA examples demonstrate the scoring methods for agreement and the mixed
table. Candidate revisions and the To-G source and adapter differences are
documented in the [external policy notes](../external/README.md).

## Replay the 400 control games and 12 example games

The [evidence ZIP](evidence.zip) contains every archived action, the opening
walls, seat assignments, candidate configurations and candidate decision traces
for all 412 rounds. For both tournaments it also includes all four seats'
traces. The agreement example includes Ebony's recorded decisions alongside
Simple's choices. Seeds and walls for these completed demo games are public.

From the repository root, use Python 3.10+ and Node.js 24. The first command
checks the published [SHA-256 digest](evidence.sha256) and each ZIP member.
Extract into an empty directory under `eval/runs`. The tournament commands
replay the archived games and regenerate their reports and charts there. The
last command runs the bundled Ebony rule policy against the reconstructed
pre-action seat views and recalculates agreement.

```sh
python eval/export_demo.py --check
python -m zipfile -e eval/demo/evidence.zip eval/runs/published-demo
node eval/tournament.mjs report --out eval/runs/published-demo/fixed --expected-players 5
node eval/tournament.mjs report --out eval/runs/published-demo/qa/mixed
node eval/agreement.mjs --candidate-dir eval/runs/published-demo/qa/agreement/candidates/simple --out eval/runs/published-demo/qa/agreement-replay
```

To inspect an individual control round, open its `archive.json` under
`fixed/candidates/<candidate>/deal-NN-rotation-R/` in the extracted directory.
Seats and rotations are numbered 0 through 3.

## Rebuild the release from local runs

The [experiment instructions](../FRIDAY.md) describe how to play the free games.
The exporter reads an explicit list of inputs.

| Published material                                          | Location under `eval/runs/`                                                  |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Dashboard, official fixed-opponent games, reports and chart | `friday-demo/index.html` and `friday-demo/fixed/`                            |
| QA mixed-table games, reports and chart                     | `friday-demo/qa/mixed/`                                                      |
| QA agreement source games                                   | `agreement-v3-simple-control/candidates/simple/` and its suite configuration |
| QA agreement report, recorded comparisons and chart         | `friday-demo/qa/agreement/`                                                  |

With these runs available, run `node eval/friday-demo.mjs report`, then
`python eval/export_demo.py`. The exporter orders ZIP entries by path and fixes
their timestamps and permissions so the same input bytes reproduce the same
412-round archive. To regenerate the seven-entrant chart and action agreement
from the three models' local archives, run `node eval/model-agreement.mjs`
followed by `node eval/fixed-leaderboard.mjs --publish` as described in the
[experiment instructions](../FRIDAY.md).
