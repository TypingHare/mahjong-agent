# Sichuan Blood Battle benchmark results

![Total net points and missing-suit penalty rounds over 100 games per candidate](fixed/totals.svg)

Download [the offline dashboard](index.html) and open it in a browser. Its
charts are embedded in the HTML. GitHub can display the reports and SVG charts
directly.

| Experiment               |     Published games | Results                                                                                                                                                                                                              |
| ------------------------ | ------------------: | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fixed opponents          | 400 official rounds | Four rule-based candidates each played 25 deals from every seat against three Simple bots. [Score table](fixed/results.md) · [Bar chart](fixed/totals.svg) · [Round scores in JSON](fixed/results.json)              |
| Action agreement example |         8 QA rounds | Simple matched Ebony on 81 of 157 eligible decisions (51.6%). [Phase breakdown](qa/agreement/agreement.md) · [Chart](qa/agreement/agreement.svg)                                                                     |
| Mixed-table example      |         4 QA rounds | Ebony, Joaquin, To-G Normal and the team's local L2 policy rotated through four seats on one deal. [Score table](qa/mixed/results.md) · [Chart](qa/mixed/totals.svg) · [Round scores in JSON](qa/mixed/results.json) |

The team's official LLM fixed-opponent, agreement and mixed-table results are
pending. The two QA examples demonstrate the scoring methods. Candidate
revisions and the To-G source and adapter differences are documented in the
[external policy notes](../external/README.md).

## Replay the published games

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

The free fixed-opponent totals are Ebony **+447**, Joaquin **+410**, To-G Clear
First **+354** and To-G Normal **−423**. The fixed table reserves a fifth slot
for the team LLM. To inspect an individual round, open its `archive.json` under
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
archive.
