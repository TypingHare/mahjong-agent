# Sichuan Blood Battle benchmarks

Open [the saved dashboard](demo/index.html) to see the verified scores. To
reproduce the experiments, run the commands below from the repository root. The
browser game and all three benchmarks use the same v3 rules, legal actions and
seat-specific observations. The demo integrates the table and settlement cards
from `Chengming/ui-layout` and the team agent from `Chengming/harness`.

| Benchmark                   | Schedule                                                                                                                                                             | Score                                                                                                                                                                                                                                                                        |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fixed opponents             | Ebony, Joaquin, To-G Normal, To-G Clear First and the team LLM each play three Simple bots. Every candidate plays the same 25 deals from all four seats.             | Sum of the candidate's final net points over 100 rounds. Each seed fixes the opening hands, dealer and any redeal sequence.                                                                                                                                                  |
| Action agreement with Ebony | Replay the team LLM's exact fixed-opponent games. Show Ebony what the team seat could see before each decision.                                                      | Exact matches divided by eligible decisions. A match includes all action parameters, such as the discard tile or the three exchanged tiles. Exchange order is irrelevant. The report also breaks results down by phase and scores decisions that had multiple legal choices. |
| Mixed table                 | Ebony, Joaquin, To-G Normal and the team LLM play together. Rotate all four players through the seats on each of 25 deals. Each player deals 25 times in 100 rounds. | Sum of each player's final net points. The four totals add up to zero.                                                                                                                                                                                                       |

Simple is the designated reference opponent. Its measured strength depends on
the matchup. Agreement with Ebony measures similarity in decisions. The points
benchmarks measure how much each player wins or loses. For external bot
versions, licenses and adaptation details, see the
[source notes](external/README.md).

### What changes between the two To-G versions?

Both use Simple's three-tile exchange and To-G Normal's decisions about
declaring a missing suit, claiming and winning. Clear First changes the discard
rule. Whenever tiles of the declared missing suit remain, the bot chooses its
discard from that suit. The dashboard compares the versions on the same 100
rounds, with differences calculated as Clear First minus Normal.

A missing-suit penalty round is one in which the wall runs out while the player
still holds tiles of their declared missing suit and has yet to win. The table
also shows how many points the player paid for that penalty. Those payments are
already included in net points.

## Run the free fixed-opponent games

```sh
node eval/friday-demo.mjs prepare
```

The first run downloads the pinned external bot modules and plays 100 rounds for
each of the four free candidates. A repeat run reuses verified games in the
existing directory. To-G Clear First uses the same seeds, dealers and seat
rotations as the other candidates.

Use Node.js 22.13 or later and a Python 3 interpreter available as `python`. The
team harness, including the local L2 example below, requires Python 3.12 or
later and the dependencies in `harness/pyproject.toml`. To install these using
uv, run `uv sync --frozen` inside `harness`. Activate that environment when
running the L2 example.

## Reproduce the free examples

These commands generate two additional charts without model credentials. Skip
the first command if `prepare` has already fetched the external bots.

```sh
python eval/external/sources.py
node eval/benchmark.mjs run --smoke --out eval/runs/agreement-v3-simple-control --candidate simple
node eval/agreement.mjs --candidate-dir eval/runs/agreement-v3-simple-control/candidates/simple --out eval/runs/friday-demo/qa/agreement
node eval/tournament.mjs mixed --out eval/runs/friday-demo/qa/mixed --seed qa-only --deals 1 --player eval/examples/team-l2-qa.json --player ebony --player eval/external/joaquin.json --player eval/external/tog.json
node eval/friday-demo.mjs report
```

The Simple example uses two public seeds, each played from four seats. If Simple
is already registered in that output directory, use `resume` in place of `run`.
In the mixed example, the local L2 policy plays with three rule-based bots on a
single deal. The specified roster order gives every player one turn as dealer.

## Score the two-worker team against the four controls

The seven-entrant chart compares four rule bots with GPT-5.4 nano, GPT-5.4 mini
and GPT-6.1 Terra. Each harness uses two workers and clears its missing suit
first. For nano, ten games come from
`eval/runs/pilot-team-two-simple-clear-first/` and the other 90 from
`eval/runs/team-two-simple-clear-first-100/`. Each directory stores the games
under `rounds/deal-NN-rotation-R/`. In the released JSON, `matchIndex: 0`
selects `deal-01`, and `roundIndex: 0` selects `rotation-0`. The charts and
score table can be rebuilt from saved games without making model requests.
The mini report in `team-two-simple-clear-first-mini-100` identifies the
three pilot and extension archive directories. Terra uses the candidate
directory in `team-two-gpt-6.1-terra-100`.

```sh
node eval/model-agreement.mjs
node eval/fixed-leaderboard.mjs --publish
```

The first command gives Ebony the pre-action seat observations from all 300
harness games and compares exact moves. It exports overall, LLM-only, fixed-rule
and phase-specific agreement. The second reconciles the 700 scores, joins
the comparisons by game ID and archive digest, and publishes both figures
and the standalone dashboard under `eval/demo/`. The four-control reports
and 412-round replay ZIP are also available.

## Run the original team-LLM adapter across all three experiments

Copy `harness/.env.example` to `harness/.env` on the machine that will run the
games. Set the model, input and output prices, and provider credentials. Set
`MAHJONG_HARNESS_ENV` to use a different local configuration file. Keep
credentials out of version control.

```sh
node eval/friday-demo.mjs paid
```

This separate launcher checks the configuration locally, plays the `team-llm`
adapter's 100 fixed-opponent rounds, replays those games against Ebony, then
runs the 100 mixed-table rounds. Both tournaments and all retries share a **$20
cap**. A lower configured budget takes precedence. A local SQLite ledger
reserves funds before each request and settles the charge from reported usage. A
failed request with unknown cost retains its reservation.

The run stops if credentials fail or the available budget runs out. The cost of
200 rounds depends on the model and its token use. Keep
`eval/runs/friday-demo/paid-budget.sqlite` and the game archives to resume with
the same budget and verified results. After addressing the cause of a failure,
run `node eval/friday-demo.mjs paid --retry-failed`.

## Rebuild and verify the offline dashboard

```sh
node eval/friday-demo.mjs report
```

Open `eval/runs/friday-demo/index.html`. You can copy this one file to another
computer, open it offline, and download the embedded SVGs for slides. While team
results are pending, expand **Free example** under action agreement or the mixed
table. The downloads for these examples start with `qa-`. Example rounds do not
count toward official coverage. The dashboard uses official results when
available and omits examples whose files are missing.

To check the free demo in Chromium, install the dependencies in `game`, set
`CHROME_PATH` to the local Chrome or Chromium executable, and run the following
after generating the fixed results and both examples. An optional argument can
point at a copy of the dashboard, such as `eval/demo/index.html`. The check
compares its downloads with the locally generated SVGs and saves desktop and
mobile screenshots under `eval/runs/friday-demo/qa/`.

```sh
node eval/tests/check-friday-demo.mjs
```

Official outputs are in `fixed/`, `agreement/` and `mixed/` under the run
directory. The free examples live in `qa/agreement/` and `qa/mixed/`. To repeat
just the official agreement calculation on an existing team archive, run:

```sh
node eval/agreement.mjs --candidate-dir eval/runs/friday-demo/fixed/candidates/team-llm --out eval/runs/friday-demo/agreement
node eval/friday-demo.mjs report
```

The replay reconstructs each seat's observations from the opening deal, draws
and accepted actions. For example, if the player draws the two of dots and
discards the five of characters, Ebony sees both tiles when it evaluates that
discard. The next observation reflects the discard recorded in the archive, even
if Ebony chose differently. A final score alone cannot reconstruct these hands.
