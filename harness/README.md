# Sichuan Mahjong Agent Harness

An LLM agent that plays Sichuan Mahjong (Bloody Battle · Exchange Three). It
knows the rules, remembers the hand, reads opponents, and acts only through
tools. The tools enumerate every legal action.

This folder contains the **harness**—the internal decision-making system of the
agent. The web client and game server have already been built by teammates, and
another teammate is responsible for the adapter.

**Status:** Design docs v0.4. Code is complete for H0 through H3: win detection
and scoring (verified hand-by-hand against the server), state tracking, legal
action enumeration, analysis tools, gates, validator, fallback actions, decision
logging, baseline bots, local matches, as well as the LLM-backed subagents, lead
agent, observer agent, and planning. The LLM components have only been tested
with a fake LLM and have not yet played hands against a real API. The H5
evaluation runner is also written (seat-swapped duplicate walls, configuration
comparison, pass^3); with a real model, only the Config A baseline (10 groups,
weaker than L1, see [docs/evaluation.md](docs/evaluation.md) Section 3.6) and
one run with the defense adviser removed (no measurable difference, Section 3.7)
have been executed.

**Course:** COMS W4995 Agentic Engineering Final Project. Integration sprint
2026-12-04, demo 2026-12-11.

**Language:** Documentation is first written in Chinese with the `.zh.md` suffix
and translated into English before the project concludes.

## Relationship to the Team Repository

- The team's code repository is `TypingHare/mahjong-agent` (private). It
  contains `RULES.md` (and `RULES.zh.md`), `AGENTS.md`, `.prettierrc.json` at
  the root, and the `game/` workspace (web client and server).
- This folder corresponds to a workspace in the team repository, proposed name
  `harness/`. It has not yet been placed into the team repository.
- The team's design docs and specifications live in `final-project/design/` of
  the course repository.
- This folder follows the team repository's conventions; see D-13 in
  [docs/decisions.md](docs/decisions.md).

## Installation and Usage

Requires [uv](https://docs.astral.sh/uv/). It provisions Python 3.12 according
to `.python-version`.

| Task                                                                                                                                                                                                       | Command                                                                                                                                |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Install dependencies                                                                                                                                                                                       | `uv sync`                                                                                                                              |
| Run tests                                                                                                                                                                                                  | `uv run pytest`                                                                                                                        |
| Lint and format Python                                                                                                                                                                                     | `uv run ruff check . && uv run ruff format .`                                                                                          |
| Format documentation                                                                                                                                                                                       | `npx --yes prettier@3 --write .`                                                                                                       |
| Check configuration                                                                                                                                                                                        | `uv run python -m mahjong_harness`                                                                                                     |
| Rebuild the harness overview pages (Chinese and English pages; English text is in `docs/harness-overview.en.json`)                                                                                         | `uv run python tools/build_overview.py`                                                                                                |
| Try one real LLM call (less than 1 cent)                                                                                                                                                                   | `uv run python -m mahjong_harness --call`                                                                                              |
| Run differential tests against server code                                                                                                                                                                 | `MAHJONG_GAME_DIR=<team-repo>/game uv run pytest`                                                                                      |
| Re-record test fixtures                                                                                                                                                                                    | `MAHJONG_GAME_DIR=<team-repo>/game uv run python tools/make_fixtures.py`                                                               |
| Local match between baseline bots                                                                                                                                                                          | `MAHJONG_GAME_DIR=<team-repo>/game uv run python -m mahjong_harness.local_match --seats L2,L1,L1,L1 --hands 100`                       |
| Local match with LLM agent (incurs API cost)                                                                                                                                                               | `MAHJONG_GAME_DIR=<team-repo>/game uv run python -m mahjong_harness.local_match --seats LLM,L1,L1,L1 --hands 2 --logs .data/decisions` |
| Connect to a real server to play                                                                                                                                                                           | `uv run python -m mahjong_harness.arena --url <server-url> --name <account> --create --start-with 4 --decider LLM`                     |
| Start a local real server and play a few hands (requires Bun)                                                                                                                                              | `uv run python tools/server_trial.py --seats L1,L1,L1,L1 --hands 2`                                                                    |
| Test server timeout takeover: one seat intentionally responds too slowly                                                                                                                                   | `uv run python tools/server_trial.py --seats SLOW,L1,L1,L1 --turn-seconds 1 --claim-seconds 1`                                         |
| Weakness diagnosis: inspect where the LLM seat performs well or poorly from decision logs (free)                                                                                                           | `uv run python tools/diagnose.py .data/decisions --save`                                                                               |
| Evaluation: compare configurations using duplicate seat-swapped walls (L0, L1, L2, C are free)                                                                                                             | `uv run python tools/evaluate.py match --configs C,L1 --opponent L1 --groups 500`                                                      |
| Evaluation: compare LLM configs A, B, D, and C (incurs API cost; must specify max USD spend with `--budget`)                                                                                               | `uv run python tools/evaluate.py match --configs A,B,D,C --groups 25 --parallel 4 --budget 10`                                         |
| Three strength tiers of baseline bots (free); for a specific LLM tier write `A@senior` (incurs API cost)                                                                                                   | `uv run python tools/evaluate.py match --configs L1@senior,L1@novice,L1 --opponent L1 --groups 250`                                    |
| Reliability pass^3 and decision latency (H-AC18, H-AC19; LLM configs also require `--budget`)                                                                                                              | `uv run python tools/evaluate.py pass3 --config C --cases 100`                                                                         |
| Adaptation evaluation: proxy changes tier every 50 hands to test whether the agent follows (D-45, bots only, free)                                                                                         | `uv run python tools/evaluate.py adapt --runs 30 --parallel 6 --seed 2026`                                                             |
| Play against three of teammates' Ebony rule bots (starts a local server; `--decider LLM` incurs API cost)                                                                                                  | `uv run python tools/ebony_match.py --decider L1 --hands 10 --save .data/ebony/run1`                                                   |
| A specific strength tier of baseline bot against three Ebony bots (free)                                                                                                                                   | `uv run python tools/ebony_match.py --decider L1@senior --hands 100`                                                                   |
| Let agents join a room you opened on the web UI (own turns take at least 10s, adjustable via `--min-turn-seconds`; agents chat briefly and react to thrown items, disabled with `--quiet`)                 | `uv run python tools/join_agents.py --room <room-id> --seats LLM,LLM,LLM --hands 3`                                                    |
| Seat process launched by the game server when the room host adds an AI on the web UI (no manual invocation; auto-tiering see D-40; all room agents share the daily spend cap `--daily-budget`, default $2) | `uv run python tools/room_agent.py`                                                                                                    |

Both room-launch scripts support the following option, off by default:

- `--chat-agent-can-see-hand`: By default, the chat model sees each seat's
  discards in order, melds, void suits, and scores. When enabled, it can also
  see its own hand, draws, and exchanged tiles. Table state is placed in the
  system prompt, and incoming chat messages are placed in the user prompt. The
  model may tell the truth, bluff, or politely decline—for example, deciding on
  its own whether to say "I'm ready." The model replies in the language of the
  incoming message, falling back to English if that language is unsupported.
  Fixed replies use preset text.

On first use, copy `.env.example` to `.env` and fill in `OPENAI_API_KEY` and
`MODEL`. `.env` is not tracked in git.

Code lives in `mahjong_harness/` and tests live in `tests/`. All commands must
be run from inside this folder because the package is not installed and is
loaded directly from the directory. For file contents and test results, see
[docs/agent-tools.md](docs/agent-tools.md) Section 9.

Several tests and local matches use the server's actual code and require Node.js
plus the team repository's `game/` directory. If the team repository is cloned
as `mahjong-agent/` alongside this folder, it is discovered automatically and
`MAHJONG_GAME_DIR=...` can be omitted. Without them, those two tests are
skipped, and the remaining tests run normally using recorded fixtures in
`tests/data/`. Whenever the server's `game/lib/` changes, the fixtures must be
re-recorded.

## Documentation

| Document                                                     | Contents                                                                                                               | Status                   |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| [docs/RULES.md](docs/RULES.md)                               | Local mirror of the rules. Root `RULES.md` in the team repository is authoritative.                                    | Mirror; do not edit here |
| [docs/decisions.md](docs/decisions.md)                       | Key decisions and alternatives considered                                                                              | D-11 to D-15 accepted    |
| [docs/architecture.md](docs/architecture.md)                 | Harness components, server & adapter interfaces, safety, configuration, logging                                        | Proposed v0.4            |
| [docs/agent-tools.md](docs/agent-tools.md)                   | Data sent by server, messages accepted back, harness tools, and tests                                                  | Proposed v0.4            |
| [docs/agent/agent-behavior.md](docs/agent/agent-behavior.md) | How the agent decides: gates, analyzer, parallel subagents, lead agent, runtime controls                               | Draft v0.4               |
| [docs/agent/agent-inputs.md](docs/agent/agent-inputs.md)     | Facts included in each call's prompt, their sources, and full examples                                                 | Proposed                 |
| [docs/evaluation.md](docs/evaluation.md)                     | Correctness gates, strength, reliability, configuration comparison                                                     | Proposed v0.4            |
| [docs/build-plan.md](docs/build-plan.md)                     | Harness milestones, dependencies, and risks                                                                            | Proposed v0.4            |
| [docs/team-questions.md](docs/team-questions.md)             | 8 questions for teammates and their recorded replies                                                                   | Unsent                   |
| [docs/prompts/harness/](docs/prompts/harness/)               | Owner's main prompts to Claude, verbatim, split into 4 stages; moved to `docs/prompts/harness/` in the team repo on PR | Human-maintained         |
| [docs/archive/sichuan/](docs/archive/sichuan/)               | Earliest Sichuan Mahjong behavior design v0.1 (superseded)                                                             | Archived                 |
| [docs/references/](docs/references/)                         | Papers                                                                                                                 | —                        |

**Reading order:** Rules → Decisions → Architecture → Tool Interfaces → Behavior
Design → Evaluation → Build Plan.

## Team Division of Work

| Component             | Contents                                                                                              | Status                   |
| --------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------ |
| Web client & server   | Web frontend, game server, rule engine, settlement                                                    | Complete, in `game/`     |
| Adapter               | Login, maintaining WebSocket, passing snapshots to harness, sending actions to server                 | No code in team repo yet |
| Harness (this folder) | State tracking, gates, analyzer, parallel subagents, lead agent, validator, runtime controls, logging | H0 to H3 complete        |

## Open Items to Confirm

Needs team confirmation:

1. **Server:** 4 questions ([architecture.md](docs/architecture.md) Section
   5.4), among which "specifying a fixed wall on deal" determines whether online
   evaluation can run seat-swapped duplicate walls. Local evaluation no longer
   depends on it (D-32: fixing the RNG inside our own engine bridge), but online
   server evaluation still needs it.
2. **Adapter:** 4 questions ([architecture.md](docs/architecture.md) Section
   5.5), starting with which language the adapter uses.
3. **4 differences from the team design doc:** role-specific subagents, gates,
   lead agent, and concurrent call count (D-14 in
   [decisions.md](docs/decisions.md)).
4. **Model:** which exact cheap GPT model to use.
5. **Spec items outside harness scope:** who owns the production harness
   comparison run (FR-8). Table chat (FR-12) has two versions: fixed lines
   triggered by table situations (D-31), and a chat agent using an LLM to write
   lines and reply to humans, enabled via `CHAT=llm` (D-41, not yet run with a
   real model).

Already decided: the harness uses Python (D-12, 2026-11-28). Because the server
is in JavaScript, win detection and scoring are ported to Python and verified
with differential tests.

## Mapping to Course Topics

| Course Topic              | Where It Lives                                                                            |
| ------------------------- | ----------------------------------------------------------------------------------------- |
| Feedback loops            | Validator and fallback actions, ledger reconciliation against server, runtime controls    |
| Context management        | Fresh short prompt per decision; memory split into facts, computations, and inferences    |
| Multi-agent collaboration | Parallel subagents plus lead agent; independent harness instance per seat                 |
| Evaluation                | Baseline bots, seat-swapped duplicate walls, configuration comparison, pass^3             |
| Safety                    | Seat isolation, no usernames in prompts, no illegal actions emitted, fault & attack tests |

## Note

This folder is still named `mcr-mahjong-agent`, a name chosen before the ruleset
changed. It will be renamed to the workspace name when moved into the team
repository.
