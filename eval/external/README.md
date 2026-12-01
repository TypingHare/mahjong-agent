# External rule-based candidates

From the repository root, run `python eval/external/sources.py` to download the
ten pinned Python and JavaScript modules into `eval/runs/external-sources/`. The
installer verifies each file's SHA-256 digest. Once installed, the candidates
and the verification command `python eval/external/sources.py --check` run
offline. Each candidate receives the acting seat's observations and legal
actions. The arena calculates all scores under its v3 rules.

| Config                               | Actual decision policy                                                                                                                                                               | Arena-specific mapping                                                                                                                                                                                                               |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `eval/external/joaquin.json`         | JiaQing-Joaquin's `BaselineAI.choose`. Evaluates the distance to a ready hand (shanten), neighboring tiles and visible tile counts. Accepts wins and evaluates pung and kong claims. | Converts the arena's suit order (characters, bamboo, dots) to the upstream order (characters, dots, bamboo). Discards from the declared missing suit first. The tie-breaking random seed is 0 at the start of each round.            |
| `eval/external/tog.json`             | To-G's local `normal` policy. Evaluates shanten and the number of unseen draws that improve the hand. Uses To-G's own win, pung, kong and missing-suit decisions.                    | The adapter uses the arena's `simpleMove` for the opening three-tile exchange, a phase absent from the upstream game.                                                                                                                |
| `eval/external/tog-clear-first.json` | Our **To-G · Clear First** variant. When discarding with missing-suit tiles in hand, it chooses the one with the highest To-G Normal discard score.                                  | Uses the same exchange, missing-suit declaration, win and meld decisions as To-G Normal. Shanten and effective draws use the full hand, visible tiles and Normal's cutoff across all possible discards. Ties use the lowest tile ID. |

The release includes the adapters and source pins. The installer fetches the
upstream implementations separately. Joaquin declares Apache-2.0 in its project
metadata. The pinned To-G source tree contains no license file.
[Joaquin policy](https://github.com/JiaQing-Joaquin/sichuan-mahjong-ai/blob/415ba3f60a123cbb147ddf9231cd02812fc4e173/src/sichuan_mahjong/baseline.py)
·
[Joaquin project metadata](https://github.com/JiaQing-Joaquin/sichuan-mahjong-ai/blob/415ba3f60a123cbb147ddf9231cd02812fc4e173/pyproject.toml)
·
[To-G policy](https://github.com/To-G/mahjong-ai/blob/5efc551a1c601c8f88e4d62cafe2f87c9ab65a71/js/ai.js)
·
[To-G source tree](https://github.com/To-G/mahjong-ai/tree/5efc551a1c601c8f88e4d62cafe2f87c9ab65a71).

Check all candidates with `node --test eval/external/adapters.test.mjs`.
