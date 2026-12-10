# GPT-5.4 nano against three Simple bots

Both policies played two 100-game runs on the same 25 opening deals, each
rotated through all four seats. The full harness uses nano for regular decisions
and mini when a win is available. The clear-first baseline uses nano for all
model decisions.

![First and repeat scores, their two-run mean, and score changes on matched games](comparison.svg)

| Policy               | First 100 | Repeat 100 | Mean 100-game total | Mean per game | Absolute change in total |
| -------------------- | --------: | ---------: | ------------------: | ------------: | -----------------------: |
| Full harness (h3.8)  |      +205 |       +254 |              +229.5 |         2.295 |                       49 |
| Clear-first baseline |      +276 |       +198 |                +237 |         2.370 |                       78 |

The full harness’s total changed by 49 points across the two runs. The
baseline’s total changed by 78. On matched deals and seats, the average absolute
change was 3.45 points per game for the harness and 5.12 for the baseline.

| Policy               | Wins (first / repeat) | Positive-score games (first / repeat) | Identical scores on matched games |
| -------------------- | --------------------: | ------------------------------------: | --------------------------------: |
| Full harness (h3.8)  |               59 / 59 |                               74 / 74 |                          39 / 100 |
| Clear-first baseline |               37 / 47 |                               58 / 63 |                          23 / 100 |

Each comparison pairs the same opening wall and seat. The averages and changes
describe the two observed runs.

## Original run

The clear-first cohort includes 20 pilot games and 80 extension games. The
baseline scored +71 points relative to the full harness, or +0.71 per game (95%
deal-bootstrap interval -1.44 to 2.81). The full harness recorded 0 missing-suit
penalty games and the baseline recorded 0.

[Download PNG](comparison.png) ·
[Original paired scores and archive IDs](comparison.json) ·
[Both runs, scoring sources and replays](../gpt-5.4-nano-old-full-repeat-100/comparison.json)
