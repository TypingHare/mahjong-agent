# Sichuan Blood Battle benchmark results

<!-- fixed-results:start -->

![Total net points and missing-suit penalty rounds](fixed/leaderboard.svg)

Each candidate played the same 25 deals from all four seats against three Simple bots. The verified 100-game totals are **Ebony** +447, **Joaquin · BaselineAI** +410, **GPT-6.1 Terra** +386, **To-G · Clear First** +354, **GPT-5.4 mini** +273, **GPT-5.4 nano** +205, **To-G · Normal** -423. The team used two LLM workers and a fixed rule for clearing the declared missing suit.

[Score table](fixed/leaderboard.md) · [Download SVG](fixed/leaderboard.svg) · [Download high-resolution PNG](fixed/leaderboard.png) · [Scores, game IDs and archive digests for all 700 rounds](fixed/leaderboard.json)

<!-- fixed-results:end -->

Download [the offline dashboard](index.html) and open it in a browser. Its
charts are embedded in the HTML. GitHub can display the reports and SVG charts
directly.

Ebony replayed all 300 harness games from the seat's visible information.
The [decision comparison](agreement/models.md) gives exact matches and
denominators for each model, including separate results for LLM decisions,
the fixed clear-first rule and each game phase. [Agreement chart](agreement/models.svg)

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
