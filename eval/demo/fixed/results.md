# Fixed-opponent benchmark

25 deals × 4 rotations. Three simple opponents per round.

Entrants: 4/5 planned.

![Total net points](totals.svg)

| Policy | Verified / planned | Total net points | Mean per verified round | As dealer | Timeouts | Missing-suit penalty rounds | Penalty points paid |
|---|---:|---:|---:|---:|---:|---:|---:|
| ebony | 100/100 | 447 | 4.47 | 25 | 0 | 0 | 0 |
| Joaquin · BaselineAI | 100/100 | 410 | 4.10 | 25 | 0 | 0 | 0 |
| To-G · Clear First | 100/100 | 354 | 3.54 | 25 | 0 | 0 | 0 |
| To-G · Normal | 100/100 | -423 | -4.23 | 25 | 0 | 16 | 704 |

A player incurs a missing-suit penalty if the wall runs out before they win and they still hold tiles of their declared missing suit. Each such round counts once. Penalty points paid include the player's payments to every eligible opponent across verified rounds.
