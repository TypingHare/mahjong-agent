# Evaluating the Mahjong playing harness

**Status:** The archive evaluator and independent-round, three-Ebony strength
benchmark are implemented. See [run instructions](README.md) for matched
automated and human schedules, score verification, and command adapters. The
harness-specific experiments below require a configured playing harness.

The system under test is the team's Mahjong agent and its playing harness. It
occupies **one seat** against three Ebony bots. In the main configuration, two
workers independently examine the same player-visible situation. The controller
checks their proposals and submits one move. The evaluator measures the
performance of that whole seat, including memory, move selection, recovery,
time, and cost.

The main experiment asks whether two workers using our harness improve on one
worker using our harness under the same total budget and deadline. A second
experiment asks whether remembering previous turns helps the agent reason about
opponents. An external production harness runs as a separate comparison
configuration.

## What identifies a run

Each trial has a manifest. It binds a trial ID to the harness configuration and
revision, the game UUID, the candidate's seat and arena account, the three
opponent versions, the rules version, and the applicable time and cost limits.
For matched games, it also records the private shuffle seed, dealer, and seat
rotation. Record the model, prompt revision, and settings for each
configuration. The candidate account can change between trials.

The evaluator joins three sources:

| Source                | What it establishes                                                                                                                   |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Trial manifest        | Which system and seat are being evaluated, under which conditions.                                                                    |
| Server archive        | The actual round, accepted decisions, completed claims, payments, and final score for each seat.                                      |
| Playing harness trace | What the candidate saw, what each worker proposed, what the controller selected or rejected, and what it cost to reach that decision. |

For each candidate decision the future harness should emit the game UUID, seat,
server decision key, and attempt ID. Capture each worker's proposed action,
short justification and supporting public events, the controller's checks and
selected action, submission and response times, retries, fallback or human
intervention, and model usage. The server key can be shared by simultaneous
decisions, so join on **game, seat, and key** and keep retries as separate
attempts. A server decision can exist without a matching harness submission.
Mark its origin unknown unless the server recorded a timeout action explicitly.

## First deliverable: score and review

- **Score.** Read a four-seat v3 archive, report every seat for context, and
  highlight the manifest's candidate. Each payment transfers the same amount
  between seats. Scores can be negative and sum to zero. Legacy v2 tables use
  their archived debits and credits. Count wins from win records, first place
  from final scores, completed melds from resolved actions, and a discard
  claimed by two winners as one deal-in with two payments. With an archive
  alone, the evaluator can still produce the table report. Missing harness
  evidence appears as unavailable.
- **Review.** Review every accepted gameplay decision for the candidate seat,
  from exchange through its last action. Replay the saved openings, redeals, and
  actions through the game engine and check the final settlement. For each
  decision, build the same view the candidate could have received at that
  instant. Send the OpenAI reviewer that view, the chosen move, and the recorded
  justification when available. Withhold the wall, concealed opponent tiles,
  later decisions, final score, and configuration identity. For a timeout or an
  unattributed action, identify it separately from the agent's choices.
- **Grade.** Code checks legality and evidence references. The reviewer assesses
  factual accuracy, support for opponent guesses, appropriate uncertainty, and
  whether the move was reasonable. Accept several defensible moves and flag
  forced moves separately. If an explanation is missing, grade only the
  observable choice. Keep both workers' proposals available for diagnosis, while
  the official move grade belongs to the controller's submitted choice.
- **Report.** Produce English Markdown and JSON per trial. Show final game
  results, decision reviews, worker disagreements, controller choices,
  completion, deadlines missed, fallbacks, and cost where evidence exists.
  Record reviewer coverage and cost separately. Read `OPENAI_API_KEY` and
  `OPENAI_EVAL_MODEL` from the evaluator's environment. Cache completed reviews
  by input, move, rubric, and model so interrupted jobs can resume.

## Controlled trials once the playing harness is ready

The evaluator owns tasks, limits, records, graders, and aggregate results. The
playing harness owns the seat's observations, tools, workers, and move
selection. Trial setup and grading stay outside the playing agent's permissions.
This follows
[Lecture 9, slides 21–22](https://docs.google.com/presentation/d/1lTBkdByzAVRtkK7MZdjAvxoPK08CYvfvAHzD8LMYTiY/edit?slide=id.page_8cfe61603e874142ba71eba286c30c44#slide=id.page_8cfe61603e874142ba71eba286c30c44).

| Experiment           | Trial design and result                                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Playing strength     | Play 25 held-out seeds in four seat positions for at least 100 games per main configuration. Freeze the Ebony opponents, rules, and dealer schedule. Compare the full system with basic and hand-efficiency baselines. Use mean final score as the primary measure. For paired differences, average across seats within each seed and bootstrap across seeds for a 95% confidence interval.                                                         |
| Value of the harness | Compare one and two workers with the same model, instructions, total decision budget and deadline. Report the score difference alongside decision latency, cost per round, and fallback rate. Use separate runs to remove history or opponent reasoning. Record model or tool differences in the production-harness comparison.                                                                                                                     |
| Decision quality     | Use at least 100 held-out decisions, including 20 pairs with different histories. For example, declaring dots missing and repeatedly discarding characters can support a possible bamboo flush. An exposed character pung rules it out. Grade whether the system updates its reasoning even if its best discard stays the same. Target 90% passing the four strategy checks. Have two teammates independently label 20 cases to audit the reviewer. |
| Reliability          | Run the playing harness three fresh times on each of 100 fixed decisions. A case passes only if all three runs submit a legal move on time without a fallback or human help. Target at least 95% pass^3 and 100% legal submissions. Record failed, late, and unfinished trials in the denominator for reliability.                                                                                                                                  |

The runner resets seat memory each round and supplies a private seeded wall to
the engine for each opening, including collision redeals. All candidates get the
same opening conditions for a given deal and seat rotation. The archive
evaluator verifies each settlement before the benchmark counts it.

## Acceptance checks

1. While the playing harness is in development, use a fourth Ebony instance as
   the candidate to verify seat mapping, score reconciliation, and coverage.
   Label these reports as baseline runs.
2. Exercise zero-point payments, multi-winner discards, robbed kongs, refunds to
   an earlier winner, repeated server keys, and missing or late worker
   responses. Verify that an accepted move, a retry, and a server timeout remain
   distinguishable when their sources are recorded.
3. Change hidden tiles or later outcomes while preserving the tested seat's
   visible history. The corresponding reviewer input must stay identical. A
   failed replay must leave the decision reviews ungraded.
4. Run one complete trial with the actual two-worker playing harness. Trace both
   proposals to one controller decision and one server outcome. Verify that a
   fresh trial cannot access previous deals, grading criteria held back for the
   test, or grader output during play.
