# Build Plan (Harness)

**Status:** Proposal v0.4; time windows pending owner confirmation

**Date:** 2026-11-28

**Key dates:** Integration sprint 2026-12-04, Demo 2026-12-11

This plan covers only the harness. The web client and game server are complete
(`game/` in the team repository). The adapter plan is maintained by its owner
(D-08).

## Changes Since v0.3

- The harness uses Python (D-12). Win checking and scoring are ported from the
  server and verified via differential testing.
- Incorporated the team repository's development conventions (D-13).
- Because the server is already working, development from H1 onward targets the
  real rule module and real snapshots directly.
- Acceptance test IDs were renamed to `H-AC`
  ([agent-behavior.md](agent/agent-behavior.md) Section 14).

## Principles

1. The server code is the source of truth for the interface (D-11). The harness
   does not invent separate data formats.
2. The server is the source of truth for the rules. Legal actions come directly
   from snapshots; `evaluate()` is ported to Python and verified via
   differential testing (T14).
3. Every milestone ends with executable tests (`pytest`).
4. Each coding-agent session works on only one milestone and reads the listed
   documents first.

## Team Repository Conventions (Follow in Every Session)

From `AGENTS.md`, `.prettierrc.json`, and `game/` conventions in the team
repository (D-13):

- The harness is a workspace in the team repository (proposed name: `harness/`).
  AI agents may add, edit, or delete files only inside workspaces.
- Root `docs/` is maintained solely by humans; AI agents must not modify it.
  Prompts for coding agents are written by humans and placed in
  `docs/prompts/harness/NNN.md`, with author and date at the top.
- Write code readable by a junior developer. Non-trivial functions, classes, and
  constants must have comments or docstrings.
- Run `prettier` on Markdown and JSON before every commit. Format Python code
  with `ruff format` (proposed; the team repository does not yet have a Python
  style rule).
- Use commit messages of the form `feat(harness): ...`, `docs(harness): ...`,
  `chore(harness): ...`. AI may draft commit messages, but normally does not
  write PR descriptions.
- Put configuration in `.env` and maintain a commented `.env.example`. Validate
  every variable at startup and exit with an error if invalid.
- Store runtime data in `.data/` inside the workspace as JSON files, excluded
  from git.
- Use only mature third-party libraries (more than 1,000 weekly downloads).
- Keep the workspace `README.md` concise, covering how to start and use it.

## Milestones

| ID            | Proposed Window         | Deliverables                                                                                                                                                                                                                                                                 | Acceptance Tests                             | Read First                                         |
| ------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- | -------------------------------------------------- |
| H0            | Nov 28                  | Workspace scaffold: `pyproject.toml`, `pytest`, `ruff`, `.env.example`, `.gitignore`, `README.md`. Send out the 4 questions for the server owner and the questions for the adapter owner.                                                                                    | `pytest` runs. Questions sent.               | `AGENTS.md`, `architecture` Section 5              |
| H1            | Nov 28–30               | Port `evaluate()` to Python and pass differential testing. State tracker and tools: `SeatState`, snapshot diffing, visible counts, `legal_actions()`, shanten, waits, pattern paths, danger.                                                                                 | T1, T3–T8, T11, T14                          | `agent-tools`, `RULES`                             |
| H2            | Nov 29–Dec 1            | Gate, Analyzer, Validator, backup actions, decision logging. Baseline bots L0, L1, L2. Local match runner (connecting to the real server over WebSocket).                                                                                                                    | T2, T9, H-AC1–H-AC5, H-AC8, H-AC9            | `agent-behavior` Sections 4, 5, 8                  |
| H3            | Nov 30–Dec 2            | Small agents (planner, attack, defense, pung/kong, observer), opponent memory and my plan, prompts, timeouts and repair, lead agent and rank sum, three-tier memory for opponent inference.                                                                                  | H-AC6, H-AC7, H-AC14, H-AC15                 | `agent-behavior` Sections 6, 7, 10, 11             |
| H4            | Dec 1–3                 | Integrate with the adapter and play a complete hand on the real server. Non-decision cases: suit-collision redeal, canceled action, duplicate snapshot, rejection, reconnect, already won, hand end. Runtime control: budgets, consecutive failures, operator notifications. | T10, T12, T13, H-AC10–H-AC13, H-AC16, H-AC17 | `agent-behavior` Sections 8.3, 12                  |
| H5            | Dec 3–4                 | Evaluation runner: same-wall seat rotation, configurations A, B, C, D. Reliability test pass^3.                                                                                                                                                                              | H-AC18, H-AC19                               | `evaluation` Sections 3, 6, 7                      |
| H6            | Dec 4–10                | Integration sprint, evaluation runs, fault and attack testing, demo script, evaluation report.                                                                                                                                                                               | Evaluation report draft, demo checklist      | `evaluation`                                       |
| H7 (Optional) | Decide after main track | Fixed strength tiers: combine existing switches into 2–3 tiers without auto-adjustment (D-04). Inclusion is up to the owner at the end. Adaptive controller shelved.                                                                                                         | H-AC20, H-AC21                               | `agent-behavior` Section 9, `evaluation` Section 4 |

**Progress (2026-11-29):** H0 through H4 are complete. Runtime control
implements budget caps, disabling the LLM after consecutive failures, and
detecting server timeout auto-play (D-28). `pytest` passes (196 tests). The real
API is connected. After the changes in D-21 and D-23, in 10 hands played with
the real model the LLM seat won 4 hands with average points on par with L1,
though the sample is too small to draw conclusions. H4: the server client is
implemented (D-27) and has played complete matches on a locally hosted real
server (5 bot hands, 2 LLM-agent hands, plus the owner playing alongside three
agents); reconnection was tested on a mock server; the online server was also
connected and one LLM agent played 2 hands (D-28). `pattern_paths()` currently
covers only four common patterns. The questions for teammates have not yet been
sent.

**H5 (2026-11-29):** The evaluation runner is implemented
(`mahjong_harness/evaluation.py`, `mahjong_harness/variants.py`,
`tools/evaluate.py`): four-seat rotation on the same wall, grouped 95%
confidence intervals, paired per-group comparisons across configurations,
pass^3, and decision latency. Available configurations are A, B, C, D, and five
ablated variants of A. Identical walls are achieved by fixing the RNG inside our
own engine bridge without modifying teammate code (D-32). `pytest` passes (273
tests, with H-AC18 and H-AC19 verified using bots and a fake LLM). Baseline bot
sample results (500 groups): L2 vs. L1 is `+0.01 ± 0.15` (no difference); L0 is
`−3.92 ± 0.16` ([evaluation.md](evaluation.md) Section 3.5). **Configuration A
baseline (run after owner approval; 10 groups, 40 hands, ~1.00 USD):**
`−2.27 ± 1.10` points per hand, weaker than L1; win rate 47.5% vs. 82.5%;
longest decision 10.7 s (Section 3.6). **Defense adviser removed (2026-11-30,
same 10 walls, ~0.73 USD):** `−2.40 ± 0.90` points per hand; paired
group-by-group differences against both Configuration A runs showed no
measurable difference, and deal-ins showed no measurable difference either
(Section 3.7). **Not yet done:** comparisons of Configurations B and D and
real-model pass^3 (costs money; awaiting owner approval); configuration
"A−plan"; identical walls on the online server (still requires Q1).

**Part of H7 (2026-11-30):** The owner decided on three fixed strength tiers
(D-35, D-36), and the strength switch is implemented (D-37,
`mahjong_harness/strength.py`): using L1 as the yardstick, code substitutes
baseline-bot moves at a tier-specific rate. The three tiers are Top, Senior, and
Novice, targeting roughly 70%, 50%, and 30% win rates against three Ebony bots,
calibrated with bots. `pytest` passes (307 tests). **Not yet done:** verifying
the three tiers for the LLM agent with a real model (costs money); adaptive
adjustment has been implemented per D-40 (room agents change tier between
hands), but has not been verified with a real model or human players.

**Critical path:** H0 → H1 → H2 → H3 → H4 → H5.

**Can run in parallel:** H3 prompt work can begin with fixed fixtures before H1
finishes. The H5 runner can start once H2 baseline bots are ready.

## Dependencies on Teammates

| Needed Item                                                              | From                   | Status                                                                                                  | Latest Needed |
| ------------------------------------------------------------------------ | ---------------------- | ------------------------------------------------------------------------------------------------------- | ------------- |
| Protocol, tile encoding, rule module                                     | Server                 | Available (`game/`, commit `9340dfa`)                                                                   | —             |
| Connectable server supporting mixed human and agent tables               | Server                 | Available                                                                                               | —             |
| Optional wall parameter when dealing (Q1)                                | Server                 | Pending confirmation. Local evaluation no longer depends on it (D-32); online evaluation still needs it | H5            |
| Export seat-perspective snapshot function (Q2)                           | Server                 | Pending confirmation                                                                                    | H2            |
| Export `kongs()` or add `legalKongs` to snapshot (Q3)                    | Server                 | Pending confirmation                                                                                    | H1            |
| Confirm whether empty-wall pung and <4-player start are intentional (Q4) | Server, rules author   | Pending confirmation                                                                                    | H1            |
| Adapter: login, WebSocket, room commands, calling `on_state()`           | Adapter                | Pending confirmation on whether work has started                                                        | H4            |
| Human match logs and permission to use them                              | Web client, whole team | Not available                                                                                           | H6            |

## Risks

| Risk                                            | Impact                                                                   | Mitigation                                                                                                                                                              |
| ----------------------------------------------- | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Python rules diverge from the server            | Agent thinks it can win when the server disagrees, or misestimates score | Differential test T14 and ledger-reconciliation test T4. Re-run after every change to `game/lib/`.                                                                      |
| Server protocol changes again                   | State tracker must be updated                                            | Isolate protocol details inside the state-tracker layer. Pin tests to a specific server commit and run them together when upgrading.                                    |
| Q1 remains unresolved                           | Cannot rotate seats on the same wall; wide confidence intervals          | Solved for local matches by seeding the RNG in the engine bridge (D-32). For the online server, run more hands or ask the server owner for a single optional parameter. |
| Q2 remains unresolved                           | Local batch matches must go through real WebSockets and run slowly       | Lower server timeouts to 1 second (as in `game/tests/network.test.js`) and run multiple rooms in parallel.                                                              |
| Cheap model produces unstable output formatting | Frequent backup actions; LLM adds little value                           | Use JSON schema output. Keep prompts very short. Allow one repair pass. Track each agent's invalid-output rate.                                                         |
| Parallel calls remain too slow or too expensive | Exceeds time limits or budget                                            | Invoke the defense agent less often, or switch to a faster model. Use Configuration C during development. Enforce hard budget caps.                                     |
| Too little human match data                     | No conclusion on human-likeness                                          | Report the sample size honestly and focus on style profiles.                                                                                                            |
| Not enough time                                 | Cannot finish all milestones                                             | H7 is optional and decided last, so it can be skipped. Configuration D and "without opponent reading" can run fewer hands.                                              |
