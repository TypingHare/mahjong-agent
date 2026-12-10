# Scores against three Simple bots

Every entrant plays the same 25 deals from all four seats. Each total is the sum
of 100 final round scores.

![Mean net points per 100 rounds and individual GPT run totals](leaderboard.png)

| Candidate             | Verified rounds | Mean net points per 100 rounds | Mean missing-suit penalty rounds per 100 |
| --------------------- | --------------: | -----------------------------: | ---------------------------------------: |
| Ebony                 |         100/100 |                           +447 |                                        0 |
| Joaquin               |         100/100 |                           +410 |                                        0 |
| GPT-6.1 Terra         |         200/200 |                           +374 |                                        0 |
| To-G                  |         100/100 |                           +354 |                                        0 |
| GPT-5.4 mini          |         200/200 |                           +290 |                                        0 |
| GPT-5.4 nano baseline |         300/300 |                        +233.67 |                                        0 |
| GPT-5.4 nano · h3.8   |         300/300 |                        +215.67 |                                        0 |

Each GPT score is the mean of its completed 100-round runs. Each rule bot played
one run.

[Download SVG](leaderboard.svg) ·
[Download high-resolution PNG](leaderboard.png) ·
[Repeated-run summary and 700-round archive records](leaderboard.json)

GPT-5.4 nano played 100 verified rounds with two LLM workers and a fixed rule to
clear its missing suit. The ten pilot rounds and 90 continuation rounds occupy
distinct deal and seat positions. Only a completed 100-round schedule receives a
score in the chart.

## Nano on the same 100 games

| Policy               | 100-game totals in run order | Mean 100-game total | Mean absolute change per matched game |
| -------------------- | ---------------------------- | ------------------: | ------------------------------------: |
| Full harness (h3.8)  | +205 / +254 / +188           |             +215.67 |                                  3.51 |
| Clear-first baseline | +276 / +198 / +227           |             +233.67 |                                  5.43 |

Each policy played 3 runs on the same 25 deals from all four seats. The full
harness won 59 / 59 / 57 games in run order, compared with 37 / 47 / 43 for the
baseline. The full harness used mini for legal win decisions. The clear-first
baseline used nano for all model decisions.

## Mini and Terra on the same 100 games

| Model         | First total | Repeat total | Mean total | Mean points per game | First wins | Repeat wins | Mean wins per 100 |
| ------------- | ----------: | -----------: | ---------: | -------------------: | ---------: | ----------: | ----------------: |
| GPT-5.4 mini  |        +273 |         +307 |       +290 |                2.900 |         71 |          65 |                68 |
| GPT-6.1 Terra |        +386 |         +362 |       +374 |                3.740 |         72 |          72 |                72 |

First-run totals come from the original leaderboard. Both models replayed the
same 25 deals from all four seats using the restored h3.8 harness.

The [round data](leaderboard.json) gives each player's score, penalty, source
game ID and SHA-256 archive digest for each deal and seat. The
[four-control report](results.md) covers the rule bots. See
[eval/FRIDAY.md](../../FRIDAY.md) for the team archive locations.
