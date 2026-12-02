"""Run the evaluation: fair matches between configurations, and pass^3.

    uv run python tools/evaluate.py match --configs C,L1 --opponent L1 --groups 500
    uv run python tools/evaluate.py match --configs A,B,D,C --groups 25 --budget 5
    uv run python tools/evaluate.py pass3 --config A --cases 100 --budget 1

`match`: each configuration plays the same walls against three copies of the
opponent bot, from all four seats (one group = one wall, four games). The
table shows the tested player's average nominal points for one game, with a
95% interval over the groups, and the difference to `--control`.

`pass3`: 100 test decisions, each answered three times (H-AC18), and the time
of the answers (H-AC19).

Configurations: L0, L1, L2 and C (the same as L2) need no LLM and cost
nothing. A, B, D and the A-... variants call the LLM with the settings in
`.env` and spend API money. For those, `--budget` is required: the most this
run may spend, in US dollars. In a match the LLM configurations share it
equally, and each one stops when its share is used up.

The method is in `mahjong_harness/evaluation.py` and docs/evaluation.zh.md.
Results are saved as JSON under `.data/evaluation/`. Needs Node.js and the
team repository's `game/` folder.
"""

from __future__ import annotations

import argparse
import dataclasses
import json
import math
import sys
import time
from pathlib import Path
from typing import Any

_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_ROOT))

from mahjong_harness.config import STRENGTH_TIERS as TIERS  # noqa: E402
from mahjong_harness.config import ConfigError, load_config  # noqa: E402
from mahjong_harness.evaluation import (  # noqa: E402
    BOT_CONFIGS,
    CONFIGS,
    PASS3_TARGET,
    Case,
    DeciderFactory,
    GameResult,
    bot_decider_factory,
    compare,
    is_llm_config,
    known_config,
    llm_decider_factory,
    run_match,
    run_pass3,
    summarize_match,
    summarize_pass3,
    to_json,
)
from mahjong_harness.factory import LLMSetup, llm_setup  # noqa: E402
from mahjong_harness.local_engine import missing_requirement  # noqa: E402

RESULTS = _ROOT / ".data" / "evaluation"


def _percent(value: float | None) -> str:
    return "  n/a" if value is None else f"{value:>5.1%}"


def _seconds(ms: float | None) -> str:
    return "n/a" if ms is None else f"{ms / 1000:.2f} s"


def _verdict(passed: bool | None) -> str:
    return {True: "pass", False: "FAIL", None: "not measured"}[passed]


def _points(mean: float, interval: float) -> str:
    """Return "mean ± half-width"; the interval needs at least two groups."""
    if math.isinf(interval):
        return f"{mean:>+6.2f} ± n/a "
    return f"{mean:>+6.2f} ± {interval:<4.2f}"


def _setup(
    names: list[str], budget: float | None, background: bool = True
) -> tuple[DeciderFactory, LLMSetup | None]:
    """Return the decider factory, and the LLM setup when a configuration needs one.

    Exits with a message when an LLM configuration is asked for without a
    spending limit, or when `.env` is not valid.
    """
    if not any(is_llm_config(name) for name in names):
        return bot_decider_factory, None
    if budget is None or budget <= 0:
        sys.exit(
            "An LLM configuration spends API money. Give --budget <US dollars>: "
            "the most this run may spend."
        )
    try:
        config = dataclasses.replace(load_config(), batch_budget_usd=budget)
    except ConfigError as error:
        sys.exit(str(error))
    setup = llm_setup(config)
    print(
        f"LLM: {config.model} ({config.reasoning_effort or 'default'}), "
        f"lead {config.lead_model} ({config.lead_reasoning_effort or 'default'}); "
        f"at most ${budget:.2f} may be spent here"
    )
    return llm_decider_factory(setup, background), setup


def _save(path: Path | None, kind: str, data: dict[str, Any]) -> None:
    """Write the result file. Infinite intervals are stored as null."""
    if path is None:
        path = RESULTS / f"{kind}-{time.strftime('%Y%m%d-%H%M%S')}.json"
    path.parent.mkdir(parents=True, exist_ok=True)

    def clean(value: Any) -> Any:
        if isinstance(value, float) and not math.isfinite(value):
            return None
        if isinstance(value, dict):
            return {key: clean(item) for key, item in value.items()}
        if isinstance(value, list):
            return [clean(item) for item in value]
        return value

    text = json.dumps(clean(data), ensure_ascii=False, indent=2) + "\n"
    path.write_text(text, encoding="utf-8")
    print(f"saved to {path}")


def _cost(setup: LLMSetup | None) -> dict[str, Any] | None:
    """Return what the run spent, by the prices in `.env`; None without an LLM."""
    if setup is None:
        return None
    for line in setup.report():
        print(line)
    control = setup.control
    return {
        "usd": round(control.batch_spent, 4),
        "calls": control.calls,
        "input_tokens": control.input_tokens,
        "output_tokens": control.output_tokens,
        "budget_usd": control.batch_budget_usd,
        "stopped_by_budget": control.batch_exhausted,
        "llm_turned_off": control.stopped,
    }


def match(args: argparse.Namespace) -> int:
    configs = args.configs.split(",")
    control = args.control or configs[-1]
    for name in configs + [control]:
        if not known_config(name):
            sys.exit(
                f"unknown configuration {name!r}; choose from {', '.join(CONFIGS)}"
                f", with a tier if wanted, such as A@senior ({', '.join(TIERS)})"
            )
    if control not in configs:
        sys.exit(f"--control {control} must be one of --configs")
    if not known_config(args.opponent, bots_only=True):
        sys.exit(f"--opponent must be a bot: {', '.join(BOT_CONFIGS)}")
    # Every LLM configuration gets the same share of the money, so that the
    # first one cannot use up the budget of the others.
    paid = [name for name in configs if is_llm_config(name)]
    share = args.budget / len(paid) if paid and args.budget else args.budget

    games: dict[str, list[GameResult]] = {}
    costs: dict[str, Any] = {}
    for name in configs:
        make_decider, setup = _setup([name], share)
        started = time.perf_counter()

        def progress(game: GameResult, name: str = name) -> None:
            if is_llm_config(name):
                state = game.error or f"{game.nominal:+d}"
                print(f"  {name} group {game.group} seat {game.seat}: {state}")

        games[name] = run_match(
            name,
            args.opponent,
            args.groups,
            args.seed,
            make_decider,
            setup.control if setup else None,
            args.logs / name if args.logs else None,
            args.parallel,
            progress,
        )
        if setup:
            costs[name] = _cost(setup)
        print(
            f"{name}: {len(games[name])} games in {time.perf_counter() - started:.0f} s"
        )

    summaries = {name: summarize_match(games[name]) for name in configs}
    comparisons = {
        name: compare(games[name], games[control])
        for name in configs
        if name != control
    }
    print(
        f"\n{args.groups} groups (one wall, four seats), three {args.opponent} "
        f"as opponents, seed {args.seed}. Nominal points for one game."
    )
    print(
        "config         groups  mean (95%)      win    opp.win  deal-in pts  "
        "backup  unfinished  p95 time"
    )
    for name, row in summaries.items():
        lost = row["deal_in_points"]
        print(
            f"{name:<14} {row['groups']:>6}  {_points(row['mean'], row['interval'])}  "
            f"{_percent(row['win_rate'])}  {_percent(row['opponent_win_rate'])}   "
            f"{'n/a' if lost is None else f'{lost:.2f}':>10}  {row['backup']:>6}  "
            f"{row['unfinished']:>10}  {_seconds(row['latency']['p95_ms'])}"
        )
    for name, row in comparisons.items():
        words = {
            "better": f"{name} is better than {control}",
            "worse": f"{name} is worse than {control}",
            "not shown": "the test did not show a difference",
        }[row["verdict"]]
        print(
            f"{name} - {control}: {_points(row['difference'], row['interval'])} "
            f"over {row['groups']} shared groups: {words}"
        )
    for name, row in summaries.items():
        if row["redeals"] or row["rejected"] or row["server"]:
            print(
                f"{name}: {row['redeals']} redeals ({row['mixed_wall_groups']} groups "
                f"with mixed walls), {row['rejected']} refused, "
                f"{row['server']} played by the server"
            )
    _save(
        args.save,
        "match",
        {
            "kind": "match",
            "created": time.strftime("%Y-%m-%d %H:%M:%S"),
            "seed": args.seed,
            "groups": args.groups,
            "opponent": args.opponent,
            "control": control,
            "cost": costs or None,
            "summaries": summaries,
            "comparisons": comparisons,
            "games": {name: to_json(games[name]) for name in configs},
        },
    )
    return 0


def pass3(args: argparse.Namespace) -> int:
    if not known_config(args.config):
        sys.exit(
            f"unknown configuration {args.config!r}; choose from {', '.join(CONFIGS)}"
        )
    # The observer and the plan review are background work, not part of one
    # decision, so they are off here.
    make_decider, setup = _setup([args.config], args.budget, background=False)

    def progress(case: Case) -> None:
        if setup:
            marks = "".join("." if trial.passed else "x" for trial in case.trials)
            print(f"  hand {case.hand} step {case.step} {case.situation}: {marks}")

    cases = run_pass3(
        args.config,
        args.cases,
        args.repeats,
        args.seed,
        args.limit_seconds,
        make_decider,
        setup.control if setup else None,
        progress=progress,
    )
    row = summarize_pass3(cases)
    latency = row["latency"]
    print(
        f"\n{args.config}: {row['cases']} test decisions, each answered "
        f"{args.repeats} times, limit {args.limit_seconds:g} s, seed {args.seed}"
    )
    print(f"kinds of decision: {row['situations']}")
    print(
        f"pass^{args.repeats}: {row['passed_cases']} of {row['cases']} "
        f"({_percent(row['pass_rate']).strip()}); single answers "
        f"{_percent(row['trial_pass_rate']).strip()}; "
        f"failures {row['failures'] or 'none'}"
    )
    print(
        f"refused by the engine: {row['illegal']}; "
        f"same action all {args.repeats} times: {row['same_action_cases']} cases"
    )
    print(
        f"time: median {_seconds(latency['median_ms'])}, "
        f"p95 {_seconds(latency['p95_ms'])}, longest {_seconds(latency['max_ms'])}"
    )
    print(
        f"H-AC18 (pass^3 at least {PASS3_TARGET:.0%}, nothing refused): "
        f"{_verdict(row['h_ac18'])}"
    )
    print(f"H-AC19 (95% within 10 s, all within 15 s): {_verdict(latency['h_ac19'])}")
    if row["cases"] < args.cases:
        print(f"only {row['cases']} of {args.cases} cases were run (budget or hands)")
    _save(
        args.save,
        "pass3",
        {
            "kind": "pass3",
            "created": time.strftime("%Y-%m-%d %H:%M:%S"),
            "config": args.config,
            "seed": args.seed,
            "repeats": args.repeats,
            "limit_seconds": args.limit_seconds,
            "cost": _cost(setup),
            "summary": row,
            "cases": to_json(cases),
        },
    )
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    commands = parser.add_subparsers(dest="command", required=True)

    one = commands.add_parser("match", help="compare configurations on the same walls")
    one.add_argument("--configs", default="C,L1", help="tested configurations")
    one.add_argument(
        "--control", help="compare the others with this one (default: last)"
    )
    one.add_argument("--opponent", default="L1", help="the three opponents: L0, L1, L2")
    one.add_argument("--groups", type=int, default=25, help="walls; four games each")
    one.add_argument("--parallel", type=int, default=1, help="games at the same time")
    one.add_argument("--logs", type=Path, help="write the tested seat's decision logs")
    one.set_defaults(run=match)

    two = commands.add_parser("pass3", help="reliability of single decisions")
    two.add_argument("--config", default="L1", help="the tested configuration")
    two.add_argument("--cases", type=int, default=100, help="test decisions")
    two.add_argument("--repeats", type=int, default=3, help="answers for each")
    two.add_argument("--limit-seconds", type=float, default=15.0)
    two.set_defaults(run=pass3)

    for command in (one, two):
        command.add_argument("--seed", type=int, default=1)
        command.add_argument(
            "--budget", type=float, help="most to spend, in US dollars"
        )
        command.add_argument("--save", type=Path, help="result file (JSON)")

    args = parser.parse_args()
    reason = missing_requirement()
    if reason:
        print(f"Cannot run the evaluation: {reason}.", file=sys.stderr)
        return 1
    return args.run(args)


if __name__ == "__main__":
    sys.exit(main())
