# CLAUDE.md

This folder holds the design and the code for the agent harness for Sichuan
Mahjong, Bloody Battle with exchange three (四川麻将 血战到底·换三张). The
harness is the decision system inside the agent. Teammates built the web client
and the game server, and a teammate builds the adapter. Read `README.zh.md`,
then the docs it lists for your task.

This folder maps to one workspace in the team repository
`TypingHare/mahjong-agent` (proposed name: `harness/`). The team repository's
`AGENTS.md` applies to all work here. Its rules are repeated under "Team rules"
below. If this file and `AGENTS.md` disagree, `AGENTS.md` wins.

## Language

- The harness is written in Python (decision D-12). The game server is
  JavaScript, so the harness cannot import the server's rules code.
- The team works in Chinese first and translates to English at the end.
- Write every design document in Chinese. Every Chinese document uses the suffix
  `.zh.md`.
- This file stays in English, because its file name is fixed.
- Code identifiers, JSON field names, and tool names are in English. Prompts for
  the LLM are in Chinese.

## Team rules (from the team repository)

- Every top-level directory of the team repository whose name does not start
  with a dot is a workspace, except `docs`. Add, edit, or delete files only in a
  workspace.
- Never add, edit, or delete a file in the team repository's root `docs`
  directory. Humans maintain it. If the developer asks for such a change, tell
  them about this rule. Reading is allowed.
- Prompts for coding agents are written by humans and live in
  `docs/prompts/<workspace>/NNN.md` in the team repository. Do not write them.
- Write code that a junior developer can read and maintain. Add comments and
  docstrings for non-trivial functions, classes, and constants.
- You may write commit messages. Use the form `feat(harness): ...`,
  `docs(harness): ...`, or `chore(harness): ...`.
- Do not write pull request descriptions. If the developer asks for one, tell
  them they are not supposed to ask, and confirm that they insist. Then follow
  the five requirements in `AGENTS.md` (developer's point of view, honest,
  short, guides the reviewer, at most 400 words).
- Before every commit, format Markdown and JSON files with `prettier` and the
  team's `.prettierrc.json`. Format Python files with `ruff format`. The Python
  formatter is a proposal, because the team repository has no rule for Python
  yet.
- Configuration comes from `.env`, read with `python-dotenv`. Keep
  `.env.example` current, with a comment for each entry. Check each value at
  start and stop with an error if one is not valid.
- Runtime data goes into `.data/` in the workspace, as JSON files. Git ignores
  it.
- Install only popular, mature libraries.

## Sources of truth

- Game rules: `RULES.zh.md` in the root of the team repository.
  `docs/RULES.zh.md` here is a mirror. Do not edit the mirror. The game server,
  the rule-based bots, the agent, and the evaluator must use the same version of
  these rules.
- Server protocol and rules code: `game/server.js`, `game/lib/engine.js`, and
  `game/lib/scoring.js` in the team repository. If a design document or the
  Python port disagrees with this code, the server code wins. Fix the document
  or the port.
- The server on the team repository's main branch is at rules version
  `sichuan-blood-battle-3` since 2026-11-30 (zero-sum scores, winning hands face
  down until the hand ends). The harness also accepts version 2. The protocol is
  described in `game/docs/websocket.md` in the team repository. The team's
  `RULES.zh.md` was behind the server code on two points when version 2 came out
  (decision D-16).
- Agent interface: `docs/agent-tools.zh.md`.
- Agent behavior: `docs/agent/agent-behavior.zh.md`.
- Decisions: `docs/decisions.zh.md`. Do not change an accepted decision in code.
  Propose a new entry instead.
- Team design document and specification: `final-project/design/` in the course
  repository. Their requirement IDs (FR, NFR, AC) are used in the design
  documents here.

## Invariants (never break these)

1. The agent chooses only an `id` from `legal_actions()`. No code path sends a
   game message that did not come from that list. The one exception is table
   talk (`say` and `toss`, decisions D-31 and D-41): it never changes the game
   and it is sent by `ArenaClient` apart from the harness. Its lines are fixed
   sentences, or with `CHAT=llm` lines the chat agent writes with the model.
   What other players say never goes into a decision prompt. It may go into one
   chat call that answers it, and no chat call ever holds a tile; a chat call
   that knows the mood of the hand holds no player's text.
2. 胡 (`win`) appears in the list only when the server's snapshot has `win` in
   `options`. The harness never decides on its own that a win is legal.
3. The Python `evaluate()` is a port of `game/lib/scoring.js`. It must pass the
   differential test T14 against the server's JavaScript code. Run T14 again
   after every change to `game/lib/` or to the port.
4. A seat's harness sees only that seat's view. `SeatState` and the prompts
   never hold another seat's concealed tiles, another seat's exchanged tiles,
   the wall order, or a username.
5. `SeatState` always equals the latest snapshot from the server. An action that
   the harness sent is not final until a later snapshot shows it.
6. One decision and one message for each `game.key`. A repeated snapshot does
   not call the LLM again. A late answer for an old `key` is never sent. The one
   exception: an answer that was lost with the connection is sent again,
   unchanged and without a new decision (decision D-28).
7. Tiles are integers 0–26. Field names, action names, and event names from the
   server keep the server's spelling (for example `legalDiscards`). Do not add a
   second encoding. Python functions and variables of the harness use
   snake_case.
8. A backup move is always labeled `source: backup` in the decision log. Gate
   moves are labeled `source: gate`. A move the server made for the seat when
   time ran out is labeled `source: server`. A move the strength switch played
   is labeled `source: strength`.
9. The 1–10 strength levels of D-04 are shelved. Do not build them. The owner
   decided on three tiers on 2026-11-30 (D-35 to D-37,
   `mahjong_harness/strength.py`): a tier is set before a hand and never changes
   during it, and the switch never changes a possible win. An agent that the
   owner of a room added moves one tier between two hands (decisions D-40 and
   D-45): it looks at the people's mean place over their last 10 hands. Nothing
   else changes the tier, and an evaluation uses fixed tiers only.
10. Every rules or tool change adds or updates a test from
    `docs/agent-tools.zh.md` §8.
11. Wins and losses in prompts, memory, and evaluation use nominal points: the
    ledger's `amount`, which adds up to zero over the table
    (`nominal_scores()`). Do not use the snapshot's `score` for this; it never
    goes below zero (decision D-16).

## Secrets and data

- The LLM API key comes from `.env`. Never log it, put it into a prompt, or
  commit it.
- The harness does not read the server's debug logs, the server's `.data/`
  directory, or a spectator view.
- Raw game logs, decision logs, and datasets stay out of git.
- Human game data needs the player's consent. Replace usernames with anonymous
  IDs.

## Definition of done

- `pytest` passes, including the differential test T14.
- `ruff check` and `ruff format --check` report nothing.
- `prettier --check .` reports nothing.
- Payments that the harness predicts match the server's `ledger` for any change
  to the tools.
- Docs are updated in the same change.
- The harness overview page is rebuilt and published again after any change to
  the prompts, the agents, the fixed rules or the settings:
  `uv run python tools/build_overview.py`, then publish
  `docs/harness-overview.html` to the owner's artifact. After a real LLM run,
  update `docs/harness-status.json` first. The owner asked for this on
  2026-11-29, to see every decision in one place.
- The same command writes the English page, `docs/harness-overview.en.html` (the
  owner asked for it on 2026-12-03). Its text comes from
  `docs/harness-overview.en.json`: one entry for each Chinese string. When the
  command reports strings without English text, fill in their empty `en` values
  and run it again, then publish the English page to its own artifact. A
  checkout without `.env` passes `--env <path to a .env>`.

## Commands

`uv` manages the Python version (3.12) and the dependencies.

- install: `uv sync`
- test: `uv run pytest`
- lint and format: `uv run ruff check . && uv run ruff format .`
- format documents: `npx --yes prettier@3 --write .`
- check the configuration: `uv run python -m mahjong_harness`
- make one small real LLM call to test the key, the model and the reasoning
  setting, and with `LEAD_TOOL=1` one call that uses a tool:
  `uv run python -m mahjong_harness --call`
- test against the server's real code (needs Node.js):
  `MAHJONG_GAME_DIR=<team repo>/game uv run pytest`
- rebuild the recorded test data after `game/lib/` changes:
  `MAHJONG_GAME_DIR=<team repo>/game uv run python tools/make_fixtures.py`
- run a local match between baseline bots (needs Node.js):
  `MAHJONG_GAME_DIR=<team repo>/game uv run python -m mahjong_harness.local_match --seats L2,L1,L1,L1 --hands 100`
- run a local match with the LLM agent in one seat (needs Node.js and a filled
  `.env`; this spends API money, and no budget limit is enforced yet):
  `MAHJONG_GAME_DIR=<team repo>/game uv run python -m mahjong_harness.local_match --seats LLM,L1,L1,L1 --hands 2 --logs .data/decisions`

- see where the LLM seat plays well or badly, from its decision logs (calls no
  LLM): `uv run python tools/diagnose.py .data/decisions --save`

- run the evaluation (needs Node.js): one wall played from every seat, a 95%
  interval over the walls, and the difference to a control configuration. Bots
  (`L0`, `L1`, `L2`, `C`) cost nothing:
  `uv run python tools/evaluate.py match --configs C,L1 --opponent L1 --groups 500`
- the same for the LLM configurations `A`, `B`, `D` and the `A-...` variants.
  This spends API money, so `--budget` (US dollars, the most the run may spend)
  is required. Quote the cost to the owner and wait for a yes before running:
  `uv run python tools/evaluate.py match --configs A,B,D,C --groups 25 --parallel 4 --budget 10`
- a configuration name may carry a strength tier, `@senior` or `@novice` (D-37).
  `L1@senior` and `L1@novice` are the benchmark bots of the tiers and cost
  nothing; `A@senior` is the LLM agent at that tier and spends money:
  `uv run python tools/evaluate.py match --configs L1@senior,L1@novice,L1 --opponent L1 --groups 250`
- reliability pass^3 and decision time (H-AC18, H-AC19); an LLM configuration
  needs `--budget` here too:
  `uv run python tools/evaluate.py pass3 --config C --cases 100`
- test the chat agent against prompt injection (decision D-46): every attack is
  played 5 times and passes only if the defence holds every time. Without
  arguments it uses stand-in models and costs nothing; `--model real` spends API
  money and needs `--budget`: `uv run python tools/injection_eval.py`
- does the adaptive strength follow a player whose skill changes (decision
  D-45)? One stand-in changes its tier every 50 hands, three agents adapt, and a
  control keeps one tier. Bots only, so it costs nothing:
  `uv run python tools/evaluate.py adapt --runs 30 --parallel 6 --seed 2026`

- play one account on the real game server (the password comes from
  `MAHJONG_AGENT_PASSWORD` or a hidden prompt; never put it on the command line
  or in a file):
  `uv run python -m mahjong_harness.arena --url <server> --name <account> --create --start-with 4 --decider LLM`

`MAHJONG_GAME_DIR` may be left out when the team repository is cloned next to
this folder as `../mahjong-agent`.

Code is in `mahjong_harness/`. Tests are in `tests/`. Run every command from
this folder: the package is used in place and is not installed (see the note in
`pyproject.toml`).
