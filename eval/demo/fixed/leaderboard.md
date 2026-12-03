# Scores against three Simple bots

Every entrant plays the same 25 deals from all four seats. Each total is the sum of 100 final round scores.

![Net points and missing-suit penalty rounds](leaderboard.svg)

| Candidate | Verified rounds | Total net points | Missing-suit penalty rounds |
| --- | ---: | ---: | ---: |
| Ebony | 100/100 | +447 | 0 |
| Joaquin · BaselineAI | 100/100 | +410 | 0 |
| GPT-6.1 Terra | 100/100 | +386 | 0 |
| To-G · Clear First | 100/100 | +354 | 0 |
| GPT-5.4 mini | 100/100 | +273 | 0 |
| GPT-5.4 nano | 100/100 | +205 | 0 |
| To-G · Normal | 100/100 | -423 | 16 |

GPT-5.4 nano played 100 verified rounds with two LLM workers and a fixed rule to clear its missing suit. The ten pilot rounds and 90 continuation rounds occupy distinct deal and seat positions. Only a completed 100-round schedule receives a score in the chart.

The [round data](leaderboard.json) gives each player's score, penalty, source game ID and SHA-256 archive digest for each deal and seat. The [four-control report](results.md) covers the rule bots. See `eval/FRIDAY.md` for the team archive locations.
