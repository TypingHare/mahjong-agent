# Mahjong fleet experiments

Run these commands from the project root with Node.js 22.13+ and the installed
harness Python environment. The runner selects `harness/.venv` automatically.
Use `--python PATH` to select another interpreter. Each output directory belongs
to one experiment and stores its frozen settings, source revision and private
ledger. Keep it private while collecting data on the same deals.

## Offline acceptance

```sh
node eval/fleet-experiment.mjs match --out eval/runs/fleet-local-match
node eval/fleet-experiment.mjs pass3 --out eval/runs/fleet-local-pass3
```

The matched smoke compares one and two local processes that each rank moves with
the same deterministic team heuristic. Each configuration plays two public deals
from all four seat positions against the pinned Ebony opponents. The reliability
smoke uses two public cases with three fresh trials each. Both exercise the same
fleet controller, verifier and accounting path as the model workers for zero
provider spend. For the real HTTP/WebSocket release check, run
`uv run python tools/ebony_match.py --decider L1 --hands 2 --verify` from
`harness/`.

## Capped model evaluation

### One hundred games with GPT-6.1 Terra

From the project root, check the two-worker configuration and start the run:

```powershell
node eval/model-benchmark.mjs --model gpt-6.1-terra --check --jobs 10
node eval/model-benchmark.mjs --model gpt-6.1-terra --run --jobs 10
```

The model option selects Terra for both workers and their model roles. It reads
the API key, reasoning settings and time limits from the private harness
configuration. The check is offline. The run uses up to ten concurrent games,
the same 25 Friday deals in all four seats against three Simple bots, and the
existing shared Friday budget. The fleet clears the declared missing suit first.
Scores, per-game archives and the chart go in `eval/runs/team-two-gpt-6.1-terra-100/`.
Use `--report` in place of `--run` to rebuild the results from saved games.

### One hundred games with GPT-5.4 mini

Run these commands from the Mahjong repository root. In your private
`harness/.env`, set `MODEL` and `LEAD_MODEL` to `gpt-5.4-mini`.
The bundled cost guard for that snapshot requires at least `0.75` for
both input price fields and `4.50` for both output price fields, in USD
per million tokens.

```powershell
node eval/model-benchmark.mjs --check
node eval/model-benchmark.mjs --run
```

The check reads the active configuration and budget locally. The run seats the
two-worker clear-first team against three Simple bots on the same 25 Friday
deals in all four seat positions. Mini starts a separate 100-game scorecard
and uses the remaining shared Friday budget. The results and chart go in
`eval/runs/team-two-gpt-5.4-mini-100/`. To rebuild the report from saved games,
run `node eval/model-benchmark.mjs --report`.

### Ten games against three Simple bots

Fill in `OPENAI_API_KEY` in your private `harness/.env`. On a new checkout,
copy `harness/.env.example` first and fill in both model names and their
standard input/output prices. The tested team configuration uses
`gpt-5.4-nano` and `gpt-5.4-mini` for the lead role.
In the Mahjong project root, run the local check and then start the paid games:

```powershell
node eval/simple-pilot.mjs --check
node eval/simple-pilot.mjs --run
```

This pilot seats two model workers behind one team controller. The other
three seats are Simple bots. It uses the ten distinct deals and the same
seat rotations as the local-two pilot. Each game involves multiple model
requests. On a discard, the team controller plays a legal tile of its declared
missing suit whenever it can. If several qualify, the existing hand-efficiency
rule chooses the tile. These decisions are recorded as `fixed` and cost zero.
The check reads the configuration without sending a request.
With the supplied settings the cap is $1 per game. This pilot shares the
Friday benchmark's $20 total cap. The reservation shown by the check is held
before a decision and reconciled when the provider returns token usage.
The pilot saves the scores and confirmed spending in
`eval/runs/pilot-team-two-simple-clear-first/report.md`. The original pilot
scores are in `eval/runs/pilot-team-two-simple/report.md`.

If the pilot reports that a deal was dispatched without an archive, run
`node eval/resume-simple-pilot.mjs --check` to inspect the failed decision.
When the check confirms the saved moves, original game ID and remaining budget,
`node eval/resume-simple-pilot.mjs --run` continues that game and the remaining
schedule. Both commands use the registered pilot directory. An unresolved
provider request keeps its reservation. The recovery report identifies any
timestamps reconstructed from the fleet journal.

### Matched fleet experiments

Populate the team worker configuration in `harness/.env`, or point
`MAHJONG_HARNESS_ENV` at its private file. Configure the supported Claude Code
executable, exact `FLEET_CLAUDE_VERSION` and `ANTHROPIC_API_KEY` for the
separate production arm. Obtain the experiment budget from the supervising
operator first. Set the approved USD amounts explicitly in `FLEET_DECISION_USD`,
`FLEET_GAME_USD` and `FLEET_BATCH_USD`. The controller splits the **same total
per-decision allowance** between both team workers. Preflight checks each
worker's minimum reservation, model, and runtime version before any trial.
`FLEET_TIMEOUT_MS` sets the common deadline (default 14,000 ms). An absolute
`FLEET_DB` opts multiple studies into a single shared ledger and batch cap.

```sh
node eval/fleet-experiment.mjs match --paid --out eval/runs/fleet-model-match
node eval/fleet-experiment.mjs pass3 --paid --out eval/runs/fleet-model-pass3
```

The match command interleaves `team-one`, `team-two`, and `claude` on each of 25
held-out deals and four seat positions per deal. To run the team-only
comparison, select `--modes team-one,team-two` in a fresh directory. The report
presents the paired change in points per round and a 95% bootstrap interval
across complete deals. Read it alongside verified/scheduled rounds, deadlines,
fallbacks, latency and spend. The Claude arm varies the model as well as the
harness. Use the two team arms for the coordination claim.

The paid pass³ run defaults to `team-two` and selects one non-forced decision
from each of 100 separately seeded hands, cycling through game phases when
available. Each input runs three times in fresh processes and independent
controller namespaces. Each trial must submit an independently verified worker
move to the game engine by the deadline without backup or help. The shared
ledger still applies to all repeats. Set the per-game cap high enough to cover
three decision reservations. The targets are at least 95 all-three successes out
of 100 and 100% legal submitted moves. A different legal move on a repeat may
still pass.

On either command `--limit N` bounds new round attempts or reliability trials
per invocation. Resume by repeating the same command and output path. Completed
archives are replayed before reporting. A started but interrupted attempt stays
in the denominator. Missing usage stays reserved and is shown separately from
confirmed charges. Repeating a command with changed settings, model or source
revision requires a fresh output directory. To rebuild the report without
dispatching workers:

```sh
node eval/fleet-experiment.mjs report --out eval/runs/fleet-model-match
```

Read `fleet-report.md` for the comparison and `fleet-report.json` for
machine-readable results. Per-round manifests, traces, archives and reports live
under `candidates/`. Reliability trials, failures, case keys, and successful
action receipts are indexed by `pass3-results.json`.
