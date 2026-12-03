# Mahjong fleet demo and submission handoff

A Mahjong seat can ask two independent worker processes to rank the same moves. The controller checks each ranking against current legal moves and available public evidence. It adds the valid rankings, breaks ties with the team's hand-progress and danger heuristic, and sends one move. The arena records a receipt for the authenticated seat. The evaluator can replay the resulting game without contacting a provider.

## Try the product

**Open a table.** Follow the [game setup](../game/README.md) to start the web app. Create an account and a room, take a seat, and note the four-digit room ID. Make three copies of the following command in separate terminals in `harness/`, replace the URL and room ID, and use three different account names. Seat numbers are zero-based. Give the agents the three unoccupied seat numbers. Each command prompts for its own account password. Start the game from the browser after all four seats are occupied.

```sh
uv sync
uv run python -m mahjong_harness.arena --url http://127.0.0.1:3000 --room 1234 --name demo_agent_1 --seat 1 --signup --decider local-two --hands 1
```

**Reproduce a complete four-agent game.** From `harness/`, with Bun, Node.js and the game's dependencies installed, run:

```sh
uv run python tools/ebony_match.py --decider local-two --hands 2 --verify
```

One fleet seat and three Ebony bots authenticate to a temporary local game. The command verifies the completed server archives and the final settlement, then shuts the bots down. For an immediate example, open the [recorded live hand](fleet-evidence/live-hand/report.md). Its 17 submitted decisions matched 17 accepted server actions. Reproduce the report from the project root:

```sh
node eval/evaluate.mjs --archive eval/fleet-evidence/live-hand/archive.json --manifest eval/fleet-evidence/live-hand/manifest.json --trace eval/fleet-evidence/live-hand/trace.json --out eval/runs/replay-live-demo
```

## Operate the controller

The live socket and the offline benchmark use the same controller. A SQLite queue holds seat-scoped history, decisions, worker attempts, leases, token usage, confirmed cost, outstanding reservations and operator actions. Each proposal runs in its own process. Its input includes the seat's observations, decision deadline and budget. A worker cannot submit a move. Paid studies use a private configuration, a frozen worker version, and explicit budget caps. The [experiment runbook](FLEET-EXPERIMENTS.md) covers setup, preflight, matched runs, pass³ and reporting.

From `harness/`, use the commands below with the same `FLEET_DB` as the live seat. By default the live state is under `harness/.data/`. Use `status` to find a job ID. `inspect` prints worker process IDs, reservations, outcomes, any selected move, the server receipt and operator interventions.

```sh
uv run python -m mahjong_harness.fleet status
uv run python -m mahjong_harness.fleet inspect JOB_ID
uv run python -m mahjong_harness.fleet resolve JOB_ID cancel
uv run python -m mahjong_harness.fleet resolve JOB_ID retry
```

A retry starts fresh workers for the current decision using the remaining budget. The game clock keeps running. If the seat times out, the game can make its own move. A lost socket acknowledgement is reconciled through the server's receipt before resending. After two failed decisions, an unsafe observation or budget exhaustion, inspect the cause. The operator may retry, authorize a legal backup, pause, resume or stop. Repeated reads of an accepted decision start no new paid work.

## Evidence and grading

| Question | Evidence |
| --- | --- |
| Do the game, bots, and controller interoperate? | [Replayable live hand](fleet-evidence/live-hand/report.md), [two worker proposals per decision](fleet-evidence/live-hand/trace.json), real-server release test above. |
| Does a crash or delayed reply duplicate a move? | The [cancel-and-retry record](fleet-evidence/cancel-retry.json) shows two distinct processes, one cancelled attempt and one verified retry with a simulated operator. The [transport recovery tests](../harness/tests/test_fleet_arena.py) and [server receipt tests](../game/tests/action-receipts.test.mjs) cover lost acknowledgements and idempotent delivery. |
| Do multiple workers improve play? | The offline comparison completed 8/8 matched rounds per arm against three Ebony bots. Each deterministic arm averaged −4.625 points with zero timeouts or fallbacks. Both workers ran the same deterministic policy. The model comparison is pending. [Matched smoke report](fleet-evidence/match-smoke.md) |
| Is each decision reliable across repeats? | The offline smoke completed 6/6 fresh submissions across two cases and passed both all-three checks. The 100-case real-model study is pending. [Reliability smoke report](fleet-evidence/pass3-smoke.md) |
| What remains uncertain? | A proposal can be legal and cite a real event while making a poor strategic inference. The gate checks legality, freshness, and evidence IDs. Real-model strategy, latency, production CLI compatibility and comparative strength need the authorized trials. |

## Boundary-of-trust card · draft for team sign-off

| Boundary | Operating rule and evidence |
| --- | --- |
| Automatic | The controller may schedule workers under the approved caps, retain seat-scoped observations, reject invalid proposals, submit one legal move, and reconcile its receipt. The [live report](fleet-evidence/live-hand/report.md) and [account-scoped receipt tests](../game/tests/action-receipts.test.mjs) exercise this path. |
| Ask a person | Pause on repeated failed decisions, a budget stop, an unsupported or private observation, or conflicting evidence about an accepted move. Record the operator's decision. The [controller tests](../harness/tests/test_fleet.py) exercise a simulated resolution. |
| Never | A worker may not see the wall or another concealed hand, issue game commands, grant itself tools, or increase its spending authority. Human game data needs consent before publication. The [worker tests](../harness/tests/test_fleet_workers.py) and [controller input tests](../harness/tests/test_fleet.py) cover implemented boundaries. |
| Highest unresolved risk | The restricted Claude Code path has offline protocol tests. Its compatibility, deadline behavior and provider-reported bill still need a supervised trial with the team's pinned installation. |
| Accountable owner | **Team to name the owner and supervising operator, review these boundaries, and sign off.** |

## Agent-build episode

The team asked for L4 alignment, then explicitly added that the harness, bot adapters and game must work together. Inspection corrected an earlier assumption that the WebSocket adapter was missing. Implementation reused the existing adapter and added a live acceptance check that reaches the server archive and verifies its settlement. The check exposed a contract mismatch: the match driver expected the bot launcher to exit after a hand, while the launcher defaulted to staying connected. The driver now passes a round count, waits for graceful exit, and checks all three opponents. A regression test runs the same room for two hands.

A second review found that the initial fleet implementation could leave an operator unable to resolve the first unsafe observation and could let an old job clear a newer pause. The controller now creates an inspectable incident and checks the current hand and step on resolution. Both cases have regression coverage. These are implementation records; each member supplies their own account of a human correction.

## Human completion record

- Record the instructor's approval for the Mahjong workload.
- Name the accountable owner, review the card, and perform one genuine operator intervention. Save the job ID and its outcome.
- Provide the private worker configuration, pinned Claude Code installation and credentials, and authorize the study budget. Record the paid reports and any coverage or pricing gaps.
- Have an outside player follow the demo instructions. Record what they completed and any help they needed. Obtain consent before using their game records.
- Each member writes the individual reflection on the human correction that changed their work and the harness behavior or test that preserves it.
