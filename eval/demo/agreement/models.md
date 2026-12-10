# Action agreement with Ebony

Each model played the same 25 deals in all four seats against three Simple bots.
Ebony saw only the candidate seat’s pre-action observations. A match requires
the same action and tile parameters. The comparison follows the moves actually
played in each game.

![Exact action agreement](models.png)

| Harness       |     All decisions | LLM decisions only | Fixed clear-first rule | Multiple legal choices |
| ------------- | ----------------: | -----------------: | ---------------------: | ---------------------: |
| GPT-5.4 nano  |  60.7% (943/1553) |   48.7% (497/1021) |        83.8% (446/532) |       60.7% (943/1553) |
| GPT-5.4 mini  | 71.3% (1113/1560) |   64.3% (676/1051) |        85.9% (437/509) |      71.3% (1113/1560) |
| GPT-6.1 Terra | 73.1% (1140/1560) |   66.7% (702/1053) |        86.4% (438/507) |      73.1% (1140/1560) |

## Agreement by game phase

| Phase    |     GPT-5.4 nano |     GPT-5.4 mini |    GPT-6.1 Terra |
| -------- | ---------------: | ---------------: | ---------------: |
| exchange |   48.6% (51/105) |   48.6% (51/105) |   59.0% (62/105) |
| missing  |   91.0% (91/100) |   94.0% (94/100) |   91.0% (91/100) |
| discard  | 62.1% (706/1137) | 75.7% (842/1113) | 77.8% (865/1112) |
| claim    |   45.0% (95/211) |  52.1% (126/242) |  50.2% (122/243) |

Percentages pool decisions across each model’s 100 games. The overall rate
includes the fixed clear-first rule. Models can encounter different later states
after choosing different moves. [Download SVG](models.svg) ·
[Per-decision comparisons and archive digests](models.json)
