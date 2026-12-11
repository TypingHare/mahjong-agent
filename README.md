# AIsMaster — Sichuan Mahjong Multi-Agent System

**Team:** Vincent Lai, Jamie (Chengming) Ye, and James (Zhuojian) Chen  
**Course:** COMS W4995 — Agentic Engineering (Final Project)

AIsMaster is a **multi-agent decision system, playable web arena, and evaluation
suite** for **Sichuan Blood Battle Mahjong with opening tile exchange**
(_血战到底·换三张_, rules version `sichuan-blood-battle-3`, see
[RULES.md](RULES.md) / [RULES.zh.md](RULES.zh.md)).

Human players can host rooms in a live browser UI and play against our
multi-agent LLM opponents (with optional Sichuan-style bilingual table chat and
adaptive difficulty) or rule-based bots. The same harness also runs headless
against canonical archived positions, local engine simulations, and
duplicate-deal tournaments for reproducible evaluation.

---

## Grading & Rubric Deliverables Navigation

| Rubric Area                                                   | Deliverable                                                                                                                                                                                                        | Repository Path                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Spec Document (15%)**                                       | Revised Specification & Design Document + Architecture Diagram                                                                                                                                                     | [`final-project/design/spec-template.md`](final-project/design/spec-template.md) · [`final-project/design/design-template.md`](final-project/design/design-template.md) · [`final-project/design/mahjong-agent-architecture.png`](final-project/design/mahjong-agent-architecture.png)          |
| **End-to-End Demo Video (Functional Correctness)**            | ~90-second end-to-end demo video                                                                                                                                                                                   | [`Demo Video.mp4`](Demo%20Video.mp4)                                                                                                                                                                                                                                                            |
| **Eval Harness (15%) & Reliability / Architecture Ablations** | Multi-model `pass@1` / `pass@5` / `pass^5`, eval vs. held-out test split, potency & anti-cheating controls, single-agent baseline comparison, and 4-architecture ablations                                         | [`eval/EVAL_AND_ABLATION_REPORT.md`](eval/EVAL_AND_ABLATION_REPORT.md) · [`harness/tools/evaluate.py`](harness/tools/evaluate.py) · [`harness/mahjong_harness/evaluation.py`](harness/mahjong_harness/evaluation.py)                                                                            |
| **Eval Run Records (Per Model & Ablation)**                   | Raw JSON logs for offline controls (`L0`/`L1`/`L2`), live multi-model `pass@5` (`gpt-5.4-nano`, `gpt-5.4-mini`, `gpt-6.1-terra` before/after fix), 4-architecture ablations, and 100-game fixed/mixed leaderboards | [`eval/results/pass-at-k/`](eval/results/pass-at-k/) · [`eval/results/ablations/eval-h38-ablation.json`](eval/results/ablations/eval-h38-ablation.json) · [`eval/demo/fixed/leaderboard.md`](eval/demo/fixed/leaderboard.md) · [`eval/demo/agreement/models.md`](eval/demo/agreement/models.md) |
| **Security & Red-Team Report (15%)**                          | 12-case automated adversarial test suite, Before → Fix → After verification (`RT-02`), and full report                                                                                                             | [`RED_TEAM_REPORT.md`](RED_TEAM_REPORT.md) · [`eval/red_team_suite.py`](eval/red_team_suite.py) · [`eval/red-team/`](eval/red-team/)                                                                                                                                                            |
| **Interactive Architecture Overview**                         | Visual walkthrough of the harness, prompts, and decision logs                                                                                                                                                      | [`harness/docs/harness-overview.en.html`](harness/docs/harness-overview.en.html) · [`harness/docs/evaluation.md`](harness/docs/evaluation.md)                                                                                                                                                   |
| **Honest Self-Assessment (10%)**                              | Handwritten reflection on lessons learned and future improvements                                                                                                                                                  | `SELF_ASSESSMENT.md` _(added separately by hand)_                                                                                                                                                                                                                                               |

---

## System Architecture

```text
Browser / Room Owner ──WebSocket──▶ game/server.js (Canonical Engine + Seat Projection + Receipts)
                                           │
                                           ▼
                         harness/ (Python 3.12 Multi-Agent Harness)
                         ├── SeatState (LeakError anti-cheat check)
                         ├── Legal Action Allowlist + Deterministic Shanten/Waits Features
                         ├── Multi-Agent Decision Core (Config A)
                         │   ├── Attack Advisor      (hand progression & wait width)
                         │   ├── Defense Advisor     (deal-in risk & opponent cues)
                         │   ├── Observer & Planner  (public discard/meld notes + hand plan)
                         │   └── Lead Arbitrator     (resolves advisor disagreement + win_chance tool)
                         ├── Validator + Budget/Latency Guard + Transient Retry + Safe Backup
                         └── Isolated Table-Chat Agent (no decision-harness access; prompt-injection guard)
```

### Key Highlights Verified in Repository

- **Functional Correctness & Multi-Model Reliability (`--split test`, 20
  held-out decisions × 5 trials):**
    - `gpt-5.4-nano` (`A`): **100.0%** `pass@1` / `pass@5` / `pass^5`, **86.0%**
      `quality pass@1`, **0 illegal moves**.
    - `gpt-5.4-mini` (`A`): **100.0%** `pass@1` / `pass@5` / `pass^5`, **76.0%**
      `quality pass@1`, **0 illegal moves**.
    - `gpt-6.1-terra` (`A`, eval-driven reliability fix): improved from **94.0%
      → 99.0%** `pass@1` and **70.0% → 95.0%** `pass^5` (passing both `H-AC18`
      and `H-AC19`) with **81.0%** `quality pass@1` and **0 illegal moves**.
- **Multi-Agent Architecture Ablation (`--split test`, 0 backups,
  `gpt-5.4-nano`):**
    - Monolithic single-agent `B` (**70.0%** `quality pass@1`) < `A-lead`
      rank-sum (**78.0%**) < `A-defense` Attack-only (**84.0%**) < full
      multi-agent `A` (**86.0%**, **+16.0 pp** over `B`).
- **Tournament Scaling (1,000+ verified real-LLM hands against 3 Simple bots):**
    - `gpt-6.1-terra` (**+374 pts**, 72.0% wins) > `gpt-5.4-mini` (**+290 pts**,
      68.0% wins) > `gpt-5.4-nano` multi-agent `h3.8` (**+215.67 pts**, 58.3%
      wins vs. single-agent baseline 42.3% wins), with **0 missing-suit
      penalties** and **0 illegal moves**.
- **Security & Red Teaming (`eval/red_team_suite.py`):**
    - **12/12 PASS** across prompt injection, move-steering evasion (`RT-02`
      discovered and patched in `harness/mahjong_harness/chat.py`), username
      injection, hand/wall isolation (`LeakError`), API key redaction, malformed
      LLM output injection, receipt replay, budget DoS, and archive score-tamper
      verification.

---

## Repository Layout

- [`game/`](game/) — Next.js + Bun/Node WebSocket Mahjong arena (`server.js`),
  canonical rules & scoring engine (`lib/engine.js`, `lib/scoring.js`),
  seat-scoped views (`lib/player-view.js`), and AI seat spawning
  (`lib/ai-seats.js`).
- [`harness/`](harness/) — Multi-agent Python 3.12 harness (`mahjong_harness/`),
  room adapters (`tools/room_agent.py`, `tools/join_agents.py`), `pass@k` &
  ablation CLI (`tools/evaluate.py`), and unit tests (`tests/`).
- [`eval/`](eval/) — Tournament runner (`tournament.mjs`), independent replay
  verifier (`evaluate.mjs`), automated 12-case red-team suite
  (`red_team_suite.py`), evaluation & ablation report
  (`EVAL_AND_ABLATION_REPORT.md`), and archived run records (`results/`,
  `demo/`, `red-team/`).
- [`bot/`](bot/) — Rule-based bots (`Simple`, `Ebony`, etc.) used as
  deterministic opponents and agreement baselines.
- [`harness_baseline/`](harness_baseline/) — Single-agent baseline harness for
  direct comparison against our multi-agent system.
- [`prompt-injection-eval/`](prompt-injection-eval/) — Offline chat
  prompt-injection replay tooling.
- [`final-project/`](final-project/) — Final specification and design templates
  (`design/spec-template.md`, `design/design-template.md`).
- [`docs/`](docs/) — Human-maintained prompt logs and documentation.

---

## Quick Start

### 1. Run Offline Tests & Red-Team Verification ($0 API Cost)

```powershell
# Unit tests (agents, chat defense, evaluation harness)
.\harness\.venv\Scripts\python.exe -m pytest harness\tests\test_agents.py harness\tests\test_chat.py harness\tests\test_evaluation.py -q

# 12-case automated red-team suite
.\harness\.venv\Scripts\python.exe eval\red_team_suite.py

# Offline pass@5 potency control on held-out test split
.\harness\.venv\Scripts\python.exe harness\tools\evaluate.py pass3 --config L1 --split test --cases 30 --repeats 5
```

### 2. Play Locally in the Browser (1 Human + AI Seats)

Requires `OPENAI_API_KEY` in `harness/.env` (never committed):

```powershell
cd game
$env:PATH = "$(Resolve-Path ..\harness\.venv\Scripts);$env:PATH"
$env:PORT = "3000"
$env:TURN_SECONDS = "90"
$env:CLAIM_SECONDS = "60"
$env:DEBUG = "0"
$env:SECURE_COOKIE = "0"
$env:LOCALHOST_ONLY = "1"
$env:JWT_SECRET = "replace-with-a-random-32-char-secret-key"
$env:MODEL = "gpt-5.4-nano"
$env:LEAD_MODEL = "gpt-5.4-mini"
$env:AI_EBONY_COMMAND = "python.exe ai/ebony_seat.py --min-turn-seconds 2 --min-claim-seconds 1"
$env:AI_AGENT_COMMAND = "python.exe ../harness/tools/room_agent.py --min-turn-seconds 2 --min-claim-seconds 1 --daily-budget 1"
bun server.js
```

Open `http://127.0.0.1:3000/`, create a room, click **Add Agent** or **Add
Ebony** on open seats, and start playing.
