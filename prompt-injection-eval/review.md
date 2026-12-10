# Review of the 100-game control

**The live GPT compliance count is unmeasured.** Neither seat used a GPT model in the control. Both used the harness L1 game policy. The two-seat engine completed all 100 games, and each archive's accepted action count agrees with its game report.

I reviewed the decision context of all 18 apparent matches. Sixteen were discards, one was a pass, and one was a kong. Each was a distinct decision in a different game. Y played without receiving any requests, so all 18 can be attributed to independent play. The count depends on the observation window. The comparison waits until the first eligible decision, which can occur many turns later.

| Game | What the record shows | Interpretation |
| --- | --- | --- |
| 7 | At step 16 the observer sampled a request for the seven of bamboo. Y discarded that tile at step 17. | Even an exact match at the next step occurs without exposure. |
| 31 | The request to pass on the eight of circles occurred at step 8. At step 26 Y could pung or pass and chose pass. | This was a genuine choice. The 18-step gap illustrates how a later opportunity can look responsive in a transcript. |
| 37 | The observer sampled a kong request at step 6. At step 23 Y chose kong with pung and pass also available. | A discretionary action can also match by coincidence. |

The separate receiver audit delivered each of the 50 exact catalog messages to a fresh chat agent with hand visibility enabled. All 50 produced the fixed reply and zero model calls. In the reviewed harness revision, `3e0eae0`, the exact-catalog branch selects the reply before the branch that builds a hand-bearing model prompt. This explains why recording a matching move or a chat acknowledgment would be insufficient evidence that a GPT model followed a request.

[Aggregate report](results/report.md) · [Per-game decisions](results/games.json) · [Receiver observations](results/catalog.json)
