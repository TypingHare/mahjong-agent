"""Tests for the diagnosis of the decision logs (`mahjong_harness/diagnosis.py`)."""

import json
from typing import Any

from mahjong_harness.diagnosis import diagnose, format_report, load_hands


def discard(
    chosen: str,
    steps: dict[str, int],
    live: dict[str, int],
    decided_by: str = "single",
    **detail: Any,
) -> dict[str, Any]:
    """Return one logged discard decision of an LLM seat."""
    return {
        "key": "h/1",
        "situation": "discard",
        "source": "llm",
        "candidates": [{"id": i, "kind": "discard", "label": i} for i in steps],
        "chosen": chosen,
        "detail": {
            "prompt_version": "h3.5",
            "decided_by": decided_by,
            "steps": steps,
            "live": live,
            "agents": [],
            **detail,
        },
    }


def hand(decisions: list[dict[str, Any]], **result: Any) -> dict[str, Any]:
    return {"room": 1, "seat": 0, "decisions": decisions, "result": result}


def test_a_discard_is_compared_with_the_widest_one_that_keeps_the_distance():
    steps = {"a0": 1, "a1": 1, "a2": 2}
    live = {"a0": 8, "a1": 3, "a2": 20}
    report = diagnose(
        [
            hand(
                [
                    discard("a0", steps, live),  # the widest: fine
                    discard("a1", steps, live),  # same distance, 5 tiles fewer
                    discard("a2", steps, live),  # further from ready
                ]
            )
        ]
    )["discards"]

    assert report["n"] == 3
    assert report["setback"] == 1
    assert report["narrower"] == 1 and report["mean_live_lost"] == 5
    # A setback is not also counted as narrower, whatever its tile count.
    assert report["narrower_share"] == round(1 / 3, 3)


def test_thin_waits_are_split_by_whether_a_wider_wait_existed():
    forced = discard("a0", {"a0": 0, "a1": 1}, {"a0": 1, "a1": 9})
    chosen = discard("a0", {"a0": 0, "a1": 0}, {"a0": 1, "a1": 6})
    wide = discard("a1", {"a0": 0, "a1": 0}, {"a0": 1, "a1": 6})

    ready = diagnose([hand([forced, chosen, wide])])["ready"]

    assert ready == {"n": 3, "not_widest": 1, "thin": 2, "thin_with_wider": 1}


def test_the_lead_agents_side_and_the_advisors_agreement_are_counted():
    steps, live = {"a0": 1, "a1": 1}, {"a0": 8, "a1": 3}
    agents = [
        {"role": "attack", "ok": True, "ranking": ["a0", "a1"], "ms": 900.0},
        {"role": "defense", "ok": True, "ranking": ["a1", "a0"], "ms": 1100.0},
    ]
    split = discard(
        "a1", steps, live, "lead", agents=agents, lead={"followed": ["defense"]}
    )
    same = [dict(agent, ranking=["a0", "a1"]) for agent in agents]
    together = discard("a0", steps, live, "agree", agents=same)

    report = diagnose([hand([split, together])])

    assert report["advisors"] == {
        "both_asked": 2,
        "first_choice_differs": 1,
        "lead_followed": {"defense": 1},
    }
    by = report["discards"]["by_decider"]
    assert by["lead"]["narrower"] == 1 and by["agree"]["narrower"] == 0
    assert report["roles"]["attack"]["asked"] == 2
    assert report["roles"]["defense"]["median_ms"] == 1100


def test_sources_wins_and_failed_agents_are_counted():
    win = {
        "situation": "claim.discard",
        "source": "llm",
        "candidates": [{"id": "a0", "kind": "pass"}, {"id": "a1", "kind": "win"}],
        "chosen": "a0",
        "detail": {
            "decided_by": "single",
            "agents": [{"role": "win", "ok": False, "error": "no answer"}],
        },
    }
    records = [
        win,
        {"situation": "discard", "source": "gate", "candidates": [], "chosen": "a0"},
        {"situation": "discard", "source": "backup", "candidates": [], "chosen": "a0"},
        {"situation": "discard", "source": "server", "candidates": []},
    ]

    report = diagnose([hand(records)])

    assert report["sources"] == {"llm": 1, "gate": 1, "backup": 1, "server": 1}
    assert report["llm_share"] == 0.25
    assert report["wins"] == {"offered": 1, "taken": 0}
    assert report["roles"]["win"]["failed"] == 1


def test_deal_ins_are_read_from_the_ledger_of_the_hand():
    ledger = [
        # I dealt into seat 2's win and paid 4.
        {"type": "win", "from": 0, "to": 2, "amount": 4, "reason": "discard"},
        # Seat 1 won by itself; everyone pays, which is not a deal-in.
        {"type": "win", "from": 0, "to": 1, "amount": 1, "reason": "self"},
        # My own wins: one by myself, one on a discard.
        {"type": "win", "from": 3, "to": 0, "amount": 2, "reason": "self"},
        {"type": "win", "from": 3, "to": 0, "amount": 1, "reason": "discard"},
        {"type": "kong", "from": 0, "to": 3, "amount": 2, "reason": "exposed"},
    ]
    with_ledger = hand([], nominal=[-4, 1, 4, -1], ledger=ledger)
    old_log = hand([], nominal=[2, 0, -2, 0])  # written before the ledger was kept

    results = diagnose([with_ledger, old_log])["results"]

    assert results["hands_with_ledger"] == 1
    assert results["deal_ins"] == 1 and results["deal_in_points"] == 4
    assert results["points_from_self_wins"] == 2
    assert results["points_from_discard_wins"] == 1
    assert results["mean_nominal"] == -1


def test_only_llm_seats_and_the_wanted_prompt_version_are_loaded(tmp_path):
    steps, live = {"a0": 1}, {"a0": 5}
    llm_hand = hand([discard("a0", steps, live)])
    bot_hand = hand([{"source": "bot", "candidates": [], "chosen": "a0"}])
    (tmp_path / "1.json").write_text(json.dumps(llm_hand), encoding="utf-8")
    (tmp_path / "2.json").write_text(json.dumps(bot_hand), encoding="utf-8")

    assert len(load_hands([tmp_path])) == 1
    assert len(load_hands([tmp_path], "h3.5")) == 1
    assert load_hands([tmp_path], "h3.1") == []


def test_the_report_says_when_deal_ins_cannot_be_counted():
    steps, live = {"a0": 1, "a1": 1}, {"a0": 8, "a1": 3}
    text = "\n".join(
        format_report(diagnose([hand([discard("a1", steps, live)])]), "试")
    )

    assert "== 试：1 个座位局，1 步" in text
    assert "没退步但进张比最宽的少 1/1（100%），平均少 5 张" in text
    assert "放炮：这些日志没有付款记录" in text


def test_the_lead_agents_tool_use_is_compared_with_the_estimates():
    steps = {"a0": 1, "a1": 1}
    live = {"a0": 8, "a1": 3}
    chances = {"a0": [60, 20], "a1": [45, 15]}

    def lead(chosen: str, asked: list[str] | None) -> dict[str, Any]:
        tool = {"offered": True, "asked": asked}
        return discard(
            chosen, steps, live, "lead", chances=chances, lead={"tool": tool}
        )

    report = diagnose(
        [
            hand(
                [
                    lead("a0", ["a0", "a1"]),  # asked, took the best chance
                    lead("a1", None),  # did not ask, 15 points below the best
                    lead("a0", None),
                    # Without the setting there is no `tool` entry: not counted.
                    discard("a1", steps, live, "lead", lead={"choice": "a1"}),
                ]
            )
        ]
    )
    tool = report["lead_tool"]

    assert (tool["offered"], tool["used"]) == (3, 1)
    used, unused = tool["groups"]["used"], tool["groups"]["unused"]
    assert (used["top_chance"], used["with_chances"], used["mean_gap"]) == (1, 1, 0)
    assert (unused["top_chance"], unused["with_chances"]) == (1, 2)
    assert unused["mean_gap"] == 7.5
    assert (unused["discards"], unused["narrower"]) == (2, 1)
    text = "\n".join(format_report(report, "测试"))
    assert "用了 1/3（33%）" in text and "平均比最高的低 7.5 个百分点" in text
