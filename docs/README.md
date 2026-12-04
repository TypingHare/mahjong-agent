<!-- Author: James Chen -->
<!-- Created at: Dec 3, 2026 -->
<!-- Notice: This document should be edited and maintained by humans. -->

# Mahjong Agent

This document explains how each component of this project works and how they
work together. Some important details (e.g., the harness and benchmark
implementation) will be discussed, while most others (e.g., the game UI,
gameplay, and third-party libraries) will be omitted.

## Architecture

![architecture](images/architecture.md)

As shown in the figure above, there are four workspaces in this project:
**game**, **bot**, **harness**, and **eval**. To keep the figure clean, lines
without arrows between components are bidirectional (i.e., data flows in both
directions). Each workspace is associated with a dedicated directory of the same
name in the root directory.

### Game

The **game** workspace contains a playable Mahjong game. It only supports the
"Blood Battle" rule. [This document](../RULES.zh.md) explicitly explains all the
rules of Blood Battle. [This document](../game/README.md) explains how to start
the backend. The backend provides authentication API endpoints that allow users
to create an account or log in to an existing account.

After logging into the application, users enter a game lobby, where they can
create a game room or join an existing room created by another user. A game room
owner can start a game if at least two (and at most four) players are seated.

### Bot

The **bot** workspace contains three rule-based bots ([To-G][to-g],
[Joaquin][joaquin], [Ebony][ebony]) that we found online. We implemented
adapters that allow these bots to connect to the game backend via WebSocket.
Through these adapters, the bots receive game information from the backend, make
decisions (e.g., discard a tile, pung, or kong), and send their decisions back
to the backend.

### Harness

The **harness** workspace contains an agent guided by a collection of harness
rules (e.g., system prompts, context management). This agent can connect to the
game backend just like the bots.

The **harness_baseline** workspace contains an extremely simple harness that
sends all game information to an LLM and lets it make decisions without any
guidance.

### Eval

The **eval** workspace includes several evaluators and a module that reads and
analyzes game records provided by the backend service. Each evaluator
corresponds to a script file (e.g., `eval/model-benchmark.mjs`) that creates
bots and/or agents, lets them play a certain number of rounds (usually 100),
retrieves the game records, evaluates them, and produces results.

## Harness

## Benchmark

<!-- Below are links. -->

[to-g]: https://github.com/To-G/mahjong-ai
[joaquin]: https://github.com/JiaQing-Joaquin/sichuan-mahjong-ai
[ebony]: https://github.com/ebony72/Mahjong
