# Archive: Earliest Sichuan Mahjong Behavior Design v0.1

This folder preserves the project's earliest agent behavior design. It was
written before the team finalized `RULES.md`, so its rule details and scoring
defaults do not fully match the current ruleset.

For reference only—do not implement from it. The current design is
[agent-behavior.md](../../agent/agent-behavior.md) (v0.3), and the current
ruleset is [RULES.md](../../RULES.md).

| File                        | Contents                       |
| --------------------------- | ------------------------------ |
| `agent-behavior-v0.1.md`    | Behavior design v0.1 (English) |
| `agent-behavior-v0.1.zh.md` | Chinese version of v0.1        |

Ideas carried forward into the current design:

- Code counts, the LLM judges: deterministic tools compute legal actions and
  numbers, and the LLM only picks an action.
- Validator plus code fallback.
- Danger scores, effective outs, and the "duplicate wall with swapped seats"
  evaluation method.

Research notes from the Sichuan Mahjong phase:

- There is no public benchmark for Bloody Battle · Exchange Three agents. The
  closest paper is Gao & Li 2021
  (`../../references/gao-li-2021-bloody-mahjong.pdf`), which reports imitation
  accuracy only on private data.
