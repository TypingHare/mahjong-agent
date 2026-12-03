# Mahjong benchmark and archive evaluator

For the runnable L4 project, start with the [fleet demo and submission handoff](FLEET-HANDOFF.md).

The [Friday demo](demo/README.md) includes the offline dashboard and the results
of 400 fixed-opponent rounds. It compares Ebony, Joaquin and both To-G policies
against three Simple bots. The [runbook](FRIDAY.md) explains how to reproduce
those results, replay decisions against Ebony and run the four-agent table.

## Run the benchmark

Use Node **22.13+** with built-in SQLite enabled and Python 3. The default suite
uses 25 private shuffled deals and four independent rounds per deal. The dealer
for deal `d` is physical seat `d % 4` (zero-based). In successive rotations the
candidate takes the dealer hand and each of the three nondealer hands. Each
round starts all four policies fresh, fixes the dealer and opening wall (also on
a collision redeal), and fills the other three seats with the pinned Ebony
policy.

From the repository root:

```sh
node eval/benchmark.mjs run --out eval/runs/benchmark-v3 --candidate ebony
node eval/benchmark.mjs run --out eval/runs/benchmark-v3 --candidate simple
node eval/benchmark.mjs report --out eval/runs/benchmark-v3
```

Use the **same output directory** for every candidate you want to compare. The
first run creates its private schedule. For a public two-deal smoke test, use a
separate directory and pass `--smoke` when creating it. The suite pins the
engine, Ebony and runner source hashes and a 60-second decision limit. Set
`--decision-ms N` on suite creation to use another limit, and `--python PATH` to
select a Python interpreter. Code or limit changes require a fresh suite.

Open `standings.md` or `standings.json`. The ranking uses verified mean final
points per round. The comparison with the Ebony control subtracts each score
from its paired candidate score, averages the four differences for each deal,
then resamples the 25 deals 10,000 times for the 95% interval. Tied leaders each
receive first-place credit. The report also gives completion, actual dealer
counts, timeouts, fallbacks, and coverage for latency and cost.

The runner publishes a round only after it writes its archive, manifest, trace
and reports. If interrupted, use the same command and configuration with
`resume` in place of `run`. It verifies existing cells, skips recorded candidate
crashes, and retries unfinished infrastructure work. Candidate crashes count
against coverage; an incomplete automated schedule has no rank. Reporting
replays the archives, checks each scheduled wall and reconciles the ledger, so a
saved table or cached per-round report alone cannot establish a rating. In the
raw manifest, `matchIndex` identifies the zero-based deal and `roundIndex`
identifies its dealer-relative rotation (0 through 3). `candidate.seat` and the
archive evaluator's `seatRotation` use physical seat numbers. The human-readable
directory names number deals starting at 1.

## Enter a human, the team harness, or another agent

For one human, run `node eval/benchmark.mjs run --candidate human` and open the
printed local URL. For multiple people, give each a config such as
`{"id":"player-02","kind":"human","revision":"session-1"}` and pass
`--config FILE`. Each person plays the same eight distinct held-out deals once
each, twice in each position relative to the dealer. The human comparison uses
the bots' scores on exactly those eight deal/seat combinations. Ending a session
records a withdrawal; the partial results remain available. The `browser-pilot`
candidate uses headless Chromium to exercise the same UI with simulated clicks.
It requires the game's playwright-core dependency and an installed Chromium
executable (optionally set `CHROME_PATH`).

For an automated candidate, create a JSON config and run
`node eval/benchmark.mjs run --out eval/runs/benchmark-v3 --config FILE`. The
working [example config](examples/ebony-command.json) enters the shipped Python
adapter as an external command. Exercise the full command protocol with:

```sh
node eval/benchmark.mjs run --smoke --out eval/runs/command-smoke --config eval/examples/ebony-command.json
```

Replace the command with your adapter and set its actual revision, model,
promptRevision and settings. The runner launches the executable directly, in the
caller's working directory. The adapter reads one JSON object per stdin line and
writes exactly one JSON object per stdout line, flushing every reply. Send logs
to stderr.

| Incoming request                                   | Expected reply                                                                          |
| -------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `{seat, view, choose:false}`                       | Observe the seat-scoped view and reply `{}`.                                            |
| `{seat, view, choose:true, attemptId, deadlineAt}` | Return `{"move":{"action":"discard","tile":9}}` or another legal move.                  |
| Retry with `error` and the same deadline           | Correct the move. After expiry the runner records a deterministic legal automatic move. |

Commands can also return `workers`, `controller`, `fallback`, and `usage` from
the trace contract below. The runner assigns game ID, seat, attempt, timestamps
and accepted status. If a subprocess times out, its next request starts a fresh
process so its late response cannot be mistaken for another move. List any
required credential **names** in the config's `env` array and set their values
outside the config. A command runs with its operating-system account's file
permissions. For an agent with filesystem tools, run its playing logic in a
separate account/container with no access to the private suite or its archives;
use a trusted local wrapper for the seat protocol. Keep raw artifacts private
while collecting results on the same deals.

## Single-round tools

Run these commands from the repository root with Node 22 or newer. The scorer
uses the same engine, seat view, and settlement record as the arena. It accepts
a completed four-seat `sichuan-blood-battle-3` archive with top-level `game` and
`record` objects. The game UUID is `game.id`. The numeric `record.id` identifies
the room. Version 3 scoring is zero-sum and allows negative scores. Legacy v2
archives can still be scored from their recorded debits and credits. Decision
replay and new benchmark runs use v3. Keep historical v2 standings with their
original suite.

## Score a round

```sh
node eval/evaluate.mjs --archive round.json --out eval/runs/round
```

Open `report.md` for the English report and `report.json` for individual checks
and trace records. Every seat sharing the maximum final score receives first
place. The scorer uses actual ledger debits and credits. A single discard
claimed by two players counts as one deal-in and two payments. A robbed kong is
reported separately. Only completed pungs and kongs count.

Add a manifest to inspect every accepted candidate decision and a trace to
attribute submissions to the harness. The command exits unsuccessfully on a
replay or grading failure. A failed replay still produces the table and leaves
every decision ungraded.

```sh
node eval/evaluate.mjs --archive round.json --manifest manifest.json --trace trace.json --out eval/runs/trial
```

## Reproduce the four-Ebony baseline

```sh
node eval/baseline.mjs --seat 2 --dealer 1 --seed acceptance-01 --out eval/runs
node --test eval/tests/evaluator.test.mjs
```

The baseline starts four independent Python processes using the vendored Ebony
policy. Use `--python PATH` to select an interpreter. Each process sees only its
seat snapshots. The driver supplies the private wall for each opening, including
collision redeals, and records the candidate's accepted submissions. It writes
`archive.json`, `manifest.json`, `trace.json`, and both reports to a new trial
directory. Seed and dealer reproduce the opening schedule. Each invocation
receives its own game UUID and fresh seat memory. Baseline latency includes
local interprocess communication.

## Review decisions

Set `OPENAI_API_KEY` and `OPENAI_EVAL_MODEL` in the evaluator process. Choose a
model supporting Chat Completions with structured JSON output. Add `--review` to
send the candidate-visible situation, the move, and any attributable controller
justification to the OpenAI reviewer.

```sh
node eval/evaluate.mjs --archive round.json --manifest manifest.json --trace trace.json --review --cache eval/runs/review-cache --out eval/runs/trial
```

The replay must reproduce each accepted action, opening, and final settlement
before the first review request. The model sees seat numbers, the candidate's
hand and observations, legal actions, and chronological visible events.
Opponents' winning tiles and public payments are visible, while their winning
hands and scoring patterns stay private during play. Metadata such as game UUID,
account names, configuration, and grading outcomes stays outside the request.
Historical archives do not preserve a reliable time remaining at each decision.

A completed review is cached by model, rubric, response schema, and full blinded
input. Reuse the same cache to resume an interrupted job. Each criterion is
true, false, or unavailable. Without a justification only move reasonableness
receives a grade. An invalid controller evidence reference fails the decision's
combined check. The report labels forced decisions and distinguishes grades of
harness moves, fallbacks, human moves, timeouts, and unattributed moves.

The JSON records model usage separately from playing costs. Set both
`OPENAI_EVAL_INPUT_USD_PER_MILLION` and `OPENAI_EVAL_OUTPUT_USD_PER_MILLION` to
estimate reviewer USD at the chosen rates. Unpriced responses retain their token
counts. The new-cost subtotal excludes reused grades.

## Manifest and trace contract

The baseline writes a complete working manifest. For a playing harness supply
its trial ID, configuration name, revision, model, prompt revision, settings,
limits, game UUID, rules version, candidate seat and exact arena account. Supply
three opponent entries with distinct seats and pinned versions. Set
`settings.workers` to the expected number of worker responses. For matched games
record the private seed, dealer, and rotation. Use null for a model or limit
that does not apply.

A trace is a JSON array with one entry per submission attempt. All times are
Unix milliseconds. Record aggregate playing usage for that attempt, including
workers and controller, once. Missing cost, latency, or worker evidence remains
unavailable. For example, this trace records a retry after one worker missed the
submission window.

```json
[
    {
        "gameId": "round-uuid",
        "seat": 2,
        "key": "round-uuid/22",
        "attemptId": "retry-1",
        "status": "accepted",
        "startedAt": 10000,
        "deadlineAt": 12000,
        "submittedAt": 11800,
        "respondedAt": 11820,
        "workers": [
            {
                "id": "left",
                "move": { "action": "discard", "tile": 19 },
                "justification": "This discard clears my missing suit.",
                "evidence": ["e4"],
                "respondedAt": 11300
            },
            { "id": "right", "move": null }
        ],
        "controller": {
            "move": { "action": "discard", "tile": 19 },
            "justification": "The proposed discard clears my missing suit.",
            "evidence": ["e4"],
            "checks": ["discard appears in legalDiscards"]
        },
        "fallback": false,
        "human": false,
        "usage": { "inputTokens": 540, "outputTokens": 48, "costUsd": 0.002 }
    }
]
```

Assign a different `attemptId` to each retry. The server can retain this
optional field on accepted WebSocket gameplay commands. With an archived ID, the
evaluator requires a matching trace ID and move. For older archives it uses a
single explicitly accepted, matching trace attempt. Set `status` to `submitted`
until acceptance is known, or `rejected` when rejected. An explicit server
timeout overrides trace claims. Keys shared by simultaneous acting seats never
imply a match across seats.

Evidence IDs are `e1`, `e2`, and so on, from the seat-visible event history
returned by `publicEvents` in `archive.mjs`, beginning at the first deal. Assign
IDs in returned order after each observed state change. Controller and worker
justifications should refer only to the position and visible events. Missing
worker replies may be represented by a null move or omitted from the workers
array.

The [fleet experiments](FLEET-EXPERIMENTS.md) run the matched one-worker,
two-worker and production-harness trials and pass³ reliability checks in
`DESIGN.md`. The four-Ebony baseline exercises the scorer.
