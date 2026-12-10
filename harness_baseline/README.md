# Rules-only GPT-5.4 nano baseline

How much does the full harness change the score of the same model? The baseline
asks `gpt-5.4-nano-2026-03-17` once for each candidate decision, including
forced moves. Each request contains the English arena [rules](rules.txt), the
current seat's visible state, and every legal action. The model returns one
action index. It chooses the exchange, missing suit, discards, claims and wins
itself. The implementation uses a fresh prompt for each decision. The current
snapshot includes the player's hand and public rivers, melds, claims and
payments.

Both entrants play three Simple opponents on the same 25 Friday deals from all
four seats. The full-harness comparison reuses the 100 verified nano games in
`eval/runs/team-two-simple-clear-first-100`, including the original ten pilot
games. Each baseline game plays forward from the shared opening. A difference in
choices can change later draws, claims and scores.

## Run from the repository root

```powershell
node harness_baseline/benchmark.mjs --check
node harness_baseline/benchmark.mjs --run --jobs 2
```

The first command checks the archived reference, pinned game engine, private
credential and original spending ledger locally. Only `--run` dispatches paid
requests. The baseline reads the API key from `harness/.env` or
`MAHJONG_HARNESS_ENV` and pins the nano snapshot even when the main harness is
configured for a different model. The runner uses the existing harness virtual
environment. Use `--python PATH` to select another interpreter with the same
dependencies. Jobs controls concurrent games, from 1 to 10.

Each new API request uses low reasoning effort, a 45-second timeout, a
2,048-token output limit and zero SDK retries. Each game has a $1 cap and spends
against the same existing $20 Friday ledger as the full harness. A malformed
model choice uses a deterministic legal substitute selected by hashing the
visible prompt. It counts as a fallback and stays in the score. A request
timeout leaves that game open and its reservation outstanding. Other games
continue after an isolated timeout. Two consecutive game timeouts or a different
API or budget failure pause new dispatches. The console and
`runs/gpt-5.4-nano/cost/<game>.failure.json` record the decision, elapsed time,
failure category and HTTP status when available. Review these alongside the
spending ledgers, then use `--retry-failed` for a recorded failure or
`--retry-interrupted` after an interrupted dispatch. Confirmed games are reused.
A failed game restarts from its opening. Each verified deal and seat contributes
exactly once. The report identifies the original 14-second games and the games
played under the new 45-second limit. Both use the same 60-second arena decision
deadline.

## Results

```powershell
node harness_baseline/benchmark.mjs --report
```

The published run includes [the comparison](results/gpt-5.4-nano/comparison.md),
[a bar chart](results/gpt-5.4-nano/comparison.svg) and
[per-game differences](results/gpt-5.4-nano/comparison.json). The report command
rebuilds them offline. The headline is the difference in total net points, full
harness minus rules-only. The mean difference per game has a 95% bootstrap
interval that resamples all four seats of a deal together. The final difference
requires 100 verified games on each side. The table also counts games with
missing-suit penalties, fallbacks and timeouts. Only completed games contribute
to these counts.

This measures the full system's effect, including its deterministic decisions,
prompts, tools and two-worker inference budget. Individual features and
equal-cost performance would require separate experiments.

## Missing-suit pilot

The pilot plays the first five Friday deals from every seat against three Simple
bots. It compares those 20 results with the original rules-only nano archives.
On its own discard turn, a player holding the declared missing suit uses the
team's fixed discard rule and pays for zero model tokens on that decision. The
rule uses the team's tile-efficiency ranking to break ties. All other decisions
use the rules-only nano prompt and the existing spending limits.

```powershell
node harness_baseline/clear-first-pilot.mjs --check
node harness_baseline/clear-first-pilot.mjs --run --jobs 2
node harness_baseline/clear-first-pilot.mjs --report
```

The [pilot report](results/gpt-5.4-nano-clear-first-20/comparison.md) includes
net points, games with a missing-suit penalty, points paid for those penalties,
and a count of verified plugin discards. Both policy versions keep separate
archives. A second run reuses verified games. After a failed game, inspect the
pilot's diagnostics and pass `--retry-failed` to retry it. After an interrupted
dispatch, review the spending ledger and pass `--retry-interrupted`.

## Clear-first baseline versus the full harness

The [100-game comparison](results/gpt-5.4-nano-clear-first-100/comparison.md)
shows the original and repeat totals, the two-run mean and the change for each
matched deal and seat. The runner replays the first five deals from the
completed pilot and plays only deals 6–25, each from all four seats. It checks
the candidate revision, opening walls, accepted decisions and score transfers
before counting each round.

```powershell
node harness_baseline/clear-first-100.mjs --check
node harness_baseline/clear-first-100.mjs --run --jobs 6
node harness_baseline/clear-first-100.mjs --report
```

The extension stores new archives and the combined chart in
`runs/gpt-5.4-nano-clear-first-100/`. With both repeat cohorts available,
`--report` also refreshes the published comparison chart offline. The frozen
seat writes its per-game ledgers and API diagnostics under
`runs/gpt-5.4-nano-clear-first-20/cost/`, keyed by game ID. A resume reuses
every verified game. After checking a failed request, pass `--retry-failed` to
resume the extension.

The
[paired decision review](results/gpt-5.4-nano-clear-first-100/decision-review.md)
traces the five largest score differences. The updated nano kong policy was
replayed on [deal 14](results/kong-replays/deal-14-rotation-2.json) and
[deal 20](results/kong-replays/deal-20-rotation-2.json).

## Offline tests

```powershell
harness/.venv/Scripts/python.exe -B harness_baseline/test_seat.py
node --test harness_baseline/benchmark.test.mjs
```

The integration test plays a complete game using a simulated responder. Its
score is excluded from the benchmark.
