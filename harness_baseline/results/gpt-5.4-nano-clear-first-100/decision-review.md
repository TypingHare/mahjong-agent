# Where the 71-point difference came from

Both GPT-5.4 nano policies played the same 25 seeds in all four seats against three Simple bots. All 100 pairs had the same opening wall and candidate seat. The baseline scored higher in 38 pairs and lower in 43, with 19 ties. Its gains across the 38 pairs totaled 312 points and its losses across the 43 totaled 241. Both policies cleared the missing suit and neither paid a missing-suit penalty. [Paired scores and game IDs](comparison.json)

| Candidate's net points | Clear-first baseline | Full harness | Baseline minus full |
|---|---:|---:|---:|
| Kong payments after refunds | +73 (138 − 65) | +2 (6 − 4) | +71 |
| Wall settlement for ready hands | +153 (206 − 53) | +117 (151 − 34) | +36 |
| Win payments received minus paid | +50 (87 − 37) | +86 (106 − 20) | −36 |
| Total | +276 | +205 | +71 |

The baseline declared a kong on 42 of 56 decisions that offered one. The full harness did so on 3 of 96. These are counts of decision windows on each policy's own trajectory. Keeping four tiles concealed can make the same kong available again on a later turn. The full harness won in 59 games and the baseline won in 37. The mean paired difference was +0.71 points per game, with a 95% interval of −1.44 to +2.81 from resampling the 25 deals.

## Five largest absolute differences

Seats are numbered 0–3. Steps are the number after the slash in the archive decision key. Each report contains the seat's visible state, legal options and accepted action. The two offline alternatives below used the recorded wall, the game engine and the same three Simple policies. Replaying the original choice reproduced all four final scores in both games. Alternative scores are separate from the benchmark.

| Deal | Seat | Baseline | Full | Difference |
|---|---:|---:|---:|---:|
| 06 | 2 | +50 | +1 | +49 |
| 14 | 3 | −1 | +48 | −49 |
| 02 | 0 | 0 | +48 | −48 |
| 03 | 1 | +36 | +1 | +35 |
| 08 | 3 | +28 | +3 | +25 |

**Deal 06.** The exchange was the first fork. The baseline sent 3–3–6 characters and the full harness sent 5–5–7 circles. Both later had three 1 bamboo when seat 0 discarded the fourth. The baseline declared the kong at step 14, then punged 5, 4 and 7 bamboo and finished waiting on 3 bamboo for pure triplets with one root. Its +50 consisted of +2 for the kong and +16 from each of three unready seats. At step 12 both full-harness workers ranked pass first. At step 22 they split on taking the 3 bamboo discard, and the controller took the 1-point win. The exchange and the intervening discards already differed before the kong opportunity. [Baseline decisions](evidence/deal-06-rotation-1/baseline/report.json) · [Baseline settlement](evidence/deal-06-rotation-1/baseline/archive.json) · [Full decisions](evidence/deal-06-rotation-1/full/report.json) · [Full settlement](evidence/deal-06-rotation-1/full/archive.json)

**Deal 14.** The two seat-visible states at step 27 were identical. The candidate had just drawn its fourth 8 circles. The baseline declared a concealed kong, later punged 7 circles and upgraded that pung. It finished unready, refunded all 9 kong points and paid 1. The full harness discarded 9 characters at step 27 and passed on 7 circles at step 31. Both workers explicitly cited the seven-pairs plan on that pass. Keeping four 8 circles concealed let the hand qualify for dragon seven pairs. At the wall it was waiting for 5 characters and received 3 × 16. [Baseline decisions](evidence/deal-14-rotation-2/baseline/report.json) · [Baseline settlement](evidence/deal-14-rotation-2/baseline/archive.json) · [Full decisions](evidence/deal-14-rotation-2/full/report.json) · [Full settlement](evidence/deal-14-rotation-2/full/archive.json)

**Deal 02.** With eight tiles left in the full harness run, it retained its pair of 9 characters and discarded 9 circles at step 57. In the baseline run, at step 54 it drew its third 1 circles and broke the 9 characters pair with a lone 2 circles still in hand. It finished unready. In an offline replay of the baseline game, changing only that discard from 9 characters to 2 circles produced a +48 finish. The candidate's only two subsequent decisions were the same forced missing-suit discards. Its highest-valued wait was 1 circles for dragon seven pairs at 16 points per payer. [Baseline decisions](evidence/deal-02-rotation-3/baseline/report.json) · [Baseline settlement](evidence/deal-02-rotation-3/baseline/archive.json) · [Full decisions](evidence/deal-02-rotation-3/full/report.json) · [Full settlement](evidence/deal-02-rotation-3/full/archive.json)

**Deal 03.** The baseline declared circles missing and the full harness declared characters missing after different opening exchanges. Both had already punged 8 bamboo when seat 2 offered 4 bamboo. The baseline declared a kong at step 26, later upgraded its 6 bamboo pung and finished with a pure bamboo wait with two roots. It earned 4 kong points and 2 × 16 at wall settlement. The full harness passed on 4 bamboo at step 27. Both workers favored preserving the current wait. The full harness later won 1 point on a 9 circles discard. [Baseline decisions](evidence/deal-03-rotation-3/baseline/report.json) · [Baseline settlement](evidence/deal-03-rotation-3/baseline/archive.json) · [Full decisions](evidence/deal-03-rotation-3/full/report.json) · [Full settlement](evidence/deal-03-rotation-3/full/archive.json)

**Deal 08.** The baseline declared a kong of 1 characters. At step 59 it could win on 6 characters and chose pung. It later declared a kong of 4 circles and finished with an 8-point maximum wait. It earned 4 kong points and 3 × 8 at the wall. An offline replay taking the win at step 59 finished at +4 for the hand, including the 2 kong points already earned. The recorded choice finished at +28. The baseline also used fallback discards at steps 27 and 60. The full harness passed on kong opportunities for 1 and 3 characters and finished with a 1-point wait worth 3 × 1. [Baseline decisions](evidence/deal-08-rotation-0/baseline/report.json) · [Baseline settlement](evidence/deal-08-rotation-0/baseline/archive.json) · [Full decisions](evidence/deal-08-rotation-0/full/report.json) · [Full settlement](evidence/deal-08-rotation-0/full/archive.json)
