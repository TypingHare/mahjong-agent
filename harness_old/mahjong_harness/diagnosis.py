"""Find where the LLM seat plays well and where it does not, from its logs.

The decision log (`decision_log.py`) keeps, for every decision of a seat, who
decided it, what each agent answered, and two numbers for every action: how
far from ready the hand is afterwards (`steps`) and how many unseen tiles
would then help (`live`). This module turns the logs of many hands into one
report. It reads finished logs only. It calls no LLM and costs nothing.

The yardstick for a discard is the simple rule of the L1 bot: stay as close to
ready as possible, and among those discards keep the most useful tiles. Against
it a discard is

- a "setback" when it leaves the hand further from ready than another discard
  would have, and
- "narrower" when it keeps the distance but leaves fewer useful tiles than the
  widest discard.

A narrower discard is not always a mistake: a safer tile can be worth some
useful tiles. The report counts; it does not judge. Whether the safety paid
off shows in the results part: how often the seat dealt into a win.

    uv run python tools/diagnose.py .data/round5 --prompt h3.4
"""

from __future__ import annotations

import json
import statistics
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any

# A ready hand whose winning tiles are nearly gone.
THIN_WAIT = 1
# Wins that one player pays for, because that player supplied the tile.
DEAL_IN_REASONS = ("discard", "afterKong", "rob")
SELF_WIN_REASONS = ("self", "replacement", "heaven", "earth")
# Prices used only to compare the roles' shares. Per million tokens.
INPUT_WEIGHT, OUTPUT_WEIGHT = 0.20, 1.25


def load_hands(
    folders: list[Path | str], prompt_version: str | None = None
) -> list[dict[str, Any]]:
    """Return the logged hands of LLM seats from the given folders.

    A folder of a local match also holds the logs of the baseline bots at the
    table; those are skipped. With `prompt_version`, only hands played with
    that version of the prompts are returned.
    """
    hands = []
    for folder in folders:
        for path in sorted(Path(folder).glob("*.json")):
            hand = json.loads(path.read_text(encoding="utf-8"))
            decisions = hand.get("decisions", [])
            if not any(d.get("source") in ("llm", "backup") for d in decisions):
                continue
            versions = {
                (d.get("detail") or {}).get("prompt_version") for d in decisions
            } - {None}
            if prompt_version and prompt_version not in versions:
                continue
            hands.append(hand)
    return hands


def _discard_facts(record: dict[str, Any]) -> dict[str, Any] | None:
    """Compare one discard with the widest discard that keeps the distance."""
    detail = record.get("detail") or {}
    steps, live = detail.get("steps") or {}, detail.get("live") or {}
    kinds = {c["id"]: c["kind"] for c in record.get("candidates", [])}
    chosen = record.get("chosen")
    if kinds.get(chosen) != "discard" or chosen not in steps:
        return None
    discards = {
        i: steps[i] for i, kind in kinds.items() if kind == "discard" and i in steps
    }
    best = min(discards.values())
    widest = max(live.get(i, 0) for i, after in discards.items() if after == best)
    mine = live.get(chosen, 0)
    return {
        "setback": steps[chosen] > best,
        "narrower": steps[chosen] == best and mine < widest,
        "lost": widest - mine if steps[chosen] == best else 0,
        "ready": best == 0 and steps[chosen] == 0,
        "live": mine,
        "widest": widest,
    }


def _tool_use(record: dict[str, Any]) -> dict[str, Any] | None:
    """Say how the lead agent used its tool in one decision.

    None when the tool was not on offer. `gap` is how many percentage points
    the chosen action's estimated chance to win is below the best candidate's
    (0 = it chose the best); None when the log has no estimate for the choice.
    """
    detail = record.get("detail") or {}
    use = (detail.get("lead") or {}).get("tool")
    if not use or not use.get("offered"):
        return None
    chances = detail.get("chances") or {}
    chosen = record.get("chosen")
    gap = None
    if chosen in chances:
        gap = max(total for total, _ in chances.values()) - chances[chosen][0]
    return {"used": use.get("asked") is not None, "gap": gap}


def _share(part: int, whole: int) -> float | None:
    return round(part / whole, 3) if whole else None


def diagnose(hands: list[dict[str, Any]]) -> dict[str, Any]:
    """Return the report for these hands as plain numbers (see the module text)."""
    sources: Counter = Counter()
    asked: Counter = Counter()
    failed: Counter = Counter()
    times: dict[str, list[float]] = defaultdict(list)
    weight: Counter = Counter()
    decided: Counter = Counter()
    discards: Counter = Counter()
    by_decider: dict[str, Counter] = defaultdict(Counter)
    lost: list[int] = []
    ready: Counter = Counter()
    advisors: Counter = Counter()
    followed: Counter = Counter()
    wins: Counter = Counter()
    claims: Counter = Counter()
    plans: list[int] = []
    results: Counter = Counter()
    nominal: list[int] = []
    # The lead agent's tool `win_chance`: "used" and "unused" hold the lead
    # agent's decisions with and without a call of the tool.
    tool: Counter = Counter()
    tool_by_use: dict[str, Counter] = defaultdict(Counter)

    for hand in hands:
        seat = hand.get("seat")
        texts: list[str] = []
        for record in hand.get("decisions", []):
            source = record.get("source")
            sources[source] += 1
            detail = record.get("detail") or {}
            for agent in detail.get("agents") or []:
                role = agent.get("role", "?")
                asked[role] += 1
                if agent.get("ok"):
                    times[role].append(agent.get("ms", 0.0))
                else:
                    failed[role] += 1
                weight[role] += agent.get("input_tokens", 0) * INPUT_WEIGHT
                weight[role] += agent.get("output_tokens", 0) * OUTPUT_WEIGHT
            plan = (detail.get("plan") or {}).get("text")
            if plan and (not texts or texts[-1] != plan):
                texts.append(plan)
            if source != "llm":
                continue
            who = detail.get("decided_by") or "?"
            decided[who] += 1
            use = _tool_use(record) if who == "lead" else None
            if use is not None:
                tool["offered"] += 1
                tool["used"] += use["used"]
                group = tool_by_use["used" if use["used"] else "unused"]
                group["n"] += 1
                if use["gap"] is not None:
                    group["with_chances"] += 1
                    group["top"] += use["gap"] == 0
                    group["gap"] += use["gap"]
            kinds = {c["id"]: c["kind"] for c in record.get("candidates", [])}
            kind = kinds.get(record.get("chosen"))
            if "win" in kinds.values():
                wins["offered"] += 1
                wins["taken"] += kind == "win"
                continue
            situation = record.get("situation", "")
            if situation.startswith("claim"):
                claims[kind or "?"] += 1
                continue
            facts = _discard_facts(record) if situation.startswith("discard") else None
            if facts is None:
                continue
            discards["n"] += 1
            by_decider[who]["n"] += 1
            for key in ("setback", "narrower"):
                discards[key] += facts[key]
                by_decider[who][key] += facts[key]
            if use is not None:
                group = tool_by_use["used" if use["used"] else "unused"]
                group["discards"] += 1
                group["narrower"] += facts["narrower"]
            if facts["narrower"]:
                lost.append(facts["lost"])
            if facts["ready"]:
                thin = facts["live"] <= THIN_WAIT
                ready["n"] += 1
                ready["not_widest"] += facts["narrower"]
                ready["thin"] += thin
                ready["thin_with_wider"] += thin and facts["narrower"]
            answers = [a for a in detail.get("agents") or [] if a.get("ok")]
            if len(answers) == 2:
                advisors["both_asked"] += 1
                differ = answers[0]["ranking"][0] != answers[1]["ranking"][0]
                advisors["first_choice_differs"] += differ
            if who == "lead":
                names = (detail.get("lead") or {}).get("followed") or []
                followed["+".join(names) if names else "neither"] += 1
        plans.append(len(texts))

        result = hand.get("result") or {}
        if seat is not None and result.get("nominal"):
            nominal.append(result["nominal"][seat])
        if "ledger" in result and seat is not None:
            results["hands_with_ledger"] += 1
            for line in result["ledger"]:
                if line.get("type") != "win":
                    continue
                if line.get("from") == seat and line.get("reason") in DEAL_IN_REASONS:
                    results["deal_ins"] += 1
                    results["deal_in_points"] += line.get("amount") or 0
                if line.get("to") == seat:
                    own = line.get("reason") in SELF_WIN_REASONS
                    results[
                        "points_from_self_wins" if own else "points_from_discard_wins"
                    ] += line.get("amount") or 0

    total_weight = sum(weight.values())
    return {
        "hands": len(hands),
        "decisions": sum(sources.values()),
        "sources": dict(sources),
        "llm_share": _share(sources["llm"], sum(sources.values())),
        "roles": {
            role: {
                "asked": asked[role],
                "failed": failed[role],
                "median_ms": round(statistics.median(times[role]))
                if times[role]
                else None,
                "cost_share": _share(round(weight[role]), round(total_weight)),
            }
            for role in sorted(asked)
        },
        "decided_by": dict(decided),
        "discards": {
            "n": discards["n"],
            "setback": discards["setback"],
            "narrower": discards["narrower"],
            "narrower_share": _share(discards["narrower"], discards["n"]),
            "mean_live_lost": round(statistics.mean(lost), 1) if lost else None,
            "by_decider": {
                who: {
                    "n": c["n"],
                    "setback": c["setback"],
                    "narrower": c["narrower"],
                    "narrower_share": _share(c["narrower"], c["n"]),
                }
                for who, c in sorted(by_decider.items())
            },
        },
        "ready": {
            key: ready[key] for key in ("n", "not_widest", "thin", "thin_with_wider")
        },
        "advisors": {
            "both_asked": advisors["both_asked"],
            "first_choice_differs": advisors["first_choice_differs"],
            "lead_followed": dict(followed),
        },
        "lead_tool": {
            "offered": tool["offered"],
            "used": tool["used"],
            # "used" and "unused": the lead agent's decisions with and
            # without a call of the tool.
            "groups": {
                name: {
                    "n": group["n"],
                    # How often the choice had the highest estimated chance to
                    # win among the candidates, and how far below it was on
                    # average, in percentage points.
                    "with_chances": group["with_chances"],
                    "top_chance": group["top"],
                    "mean_gap": round(group["gap"] / group["with_chances"], 1)
                    if group["with_chances"]
                    else None,
                    "discards": group["discards"],
                    "narrower": group["narrower"],
                }
                for name, group in sorted(tool_by_use.items())
            },
        },
        "wins": {"offered": wins["offered"], "taken": wins["taken"]},
        "claims": dict(claims),
        "plans": {
            "mean": round(statistics.mean(plans), 1) if plans else None,
            "max": max(plans) if plans else None,
        },
        "results": {
            "mean_nominal": round(statistics.mean(nominal), 2) if nominal else None,
            "hands_with_ledger": results["hands_with_ledger"],
            "deal_ins": results["deal_ins"],
            "deal_in_points": results["deal_in_points"],
            "points_from_self_wins": results["points_from_self_wins"],
            "points_from_discard_wins": results["points_from_discard_wins"],
        },
    }


def _percent(part: int, whole: int) -> str:
    return f"{part}/{whole}（{100 * part / whole:.0f}%）" if whole else "0/0"


def format_report(report: dict[str, Any], name: str = "") -> list[str]:
    """Return the report as lines of Chinese text, for the terminal."""
    discards, ready, advisors = report["discards"], report["ready"], report["advisors"]
    results, sources = report["results"], report["sources"]
    total = report["decisions"]
    lines = [f"== {name}：{report['hands']} 个座位局，{total} 步"]
    lines.append(
        "每一步是谁决定的："
        + "，".join(
            f"{source} {_percent(count, total)}" for source, count in sources.items()
        )
    )
    for role, facts in report["roles"].items():
        seconds = (
            "—" if facts["median_ms"] is None else f"{facts['median_ms'] / 1000:.1f} 秒"
        )
        share = (
            "—" if facts["cost_share"] is None else f"{100 * facts['cost_share']:.0f}%"
        )
        lines.append(
            f"  {role}：问了 {facts['asked']} 次，没答上来 {facts['failed']} 次，"
            f"用时中位数 {seconds}，占小 agent 花费的 {share}"
        )
    lines.append(
        "谁拍板：" + "，".join(f"{k} {v}" for k, v in report["decided_by"].items())
    )
    count = discards["n"]
    lost = (
        ""
        if discards["mean_live_lost"] is None
        else f"，平均少 {discards['mean_live_lost']} 张"
    )
    lines.append(
        f"弃牌 {count} 次：让手牌退步 {_percent(discards['setback'], count)}；"
        f"没退步但进张比最宽的少 {_percent(discards['narrower'], count)}{lost}"
    )
    for who, facts in discards["by_decider"].items():
        lines.append(
            f"  {who}：退步 {_percent(facts['setback'], facts['n'])}，"
            f"选窄 {_percent(facts['narrower'], facts['n'])}"
        )
    if ready["n"]:
        not_widest = _percent(ready["not_widest"], ready["n"])
        thin = _percent(ready["thin"], ready["n"])
        lines.append(
            f"弃后听牌 {ready['n']} 次：不是最宽的听 {not_widest}；"
            f"只剩 0 到 {THIN_WAIT} 张可胡 {thin}，"
            f"其中当时有更宽选择的 {ready['thin_with_wider']} 次"
        )
    if advisors["both_asked"]:
        lines.append(
            f"进攻和防守都问了 {advisors['both_asked']} 次，首选不同 "
            f"{_percent(advisors['first_choice_differs'], advisors['both_asked'])}"
        )
    if advisors["lead_followed"]:
        lines.append(
            "主 agent 听了谁："
            + "，".join(f"{k} {v} 次" for k, v in advisors["lead_followed"].items())
        )
    tool = report.get("lead_tool") or {}
    if tool.get("offered"):
        lines.append(
            f"主 agent 的胡牌概率工具：可以用 {tool['offered']} 次，"
            f"用了 {_percent(tool['used'], tool['offered'])}"
        )
        for key, word in (("used", "用了工具"), ("unused", "没用工具")):
            group = tool["groups"].get(key)
            if not group or not group["with_chances"]:
                continue
            gap = f"，平均比最高的低 {group['mean_gap']} 个百分点"
            lines.append(
                f"  {word}：选了胡牌概率最高的候选 "
                f"{_percent(group['top_chance'], group['with_chances'])}{gap}；"
                f"弃牌选窄 {_percent(group['narrower'], group['discards'])}"
            )
    lines.append(
        f"能胡 {report['wins']['offered']} 次，胡了 {report['wins']['taken']} 次；"
        "碰杠机会的选择：" + "，".join(f"{k} {v}" for k, v in report["claims"].items())
    )
    if report["plans"]["mean"] is not None:
        plans = report["plans"]
        lines.append(f"每局计划条数：平均 {plans['mean']}，最多 {plans['max']}")
    if results["mean_nominal"] is not None:
        lines.append(f"名义得分：平均每局 {results['mean_nominal']:+.2f}")
    if results["hands_with_ledger"]:
        own, given = (
            results["points_from_self_wins"],
            results["points_from_discard_wins"],
        )
        lines.append(
            f"放炮（{results['hands_with_ledger']} 局有付款记录）："
            f"{results['deal_ins']} 次，共付出 {results['deal_in_points']} 分；"
            f"自己胡牌收入：自摸 {own} 分，别人点炮 {given} 分"
        )
    else:
        lines.append(
            "放炮：这些日志没有付款记录，算不出来（2026-11-29 之后的日志才有）"
        )
    return lines
