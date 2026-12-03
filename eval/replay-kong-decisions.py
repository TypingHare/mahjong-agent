"""Replay two archived pre-kong seat views. Pass --run to call both nano workers."""

import argparse
import asyncio
import json
import os
import sqlite3
import sys
import tempfile
from contextlib import closing
from pathlib import Path
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
HARNESS = ROOT / "harness"
sys.path.insert(0, str(HARNESS))

from dotenv import dotenv_values, set_key
from llm_budget import checked_config
from mahjong_harness.actions import legal_actions
from mahjong_harness.fleet import FleetController
from mahjong_harness.prompts import PROMPT_VERSION
from mahjong_harness.state import SeatState
from mahjong_harness.variants import build_full_prompt

COHORT = ROOT / "eval/runs/team-two-simple-clear-first-100"
CASES = [("deal-20-rotation-2", 1, 4), ("deal-14-rotation-2", 3, 27)]


def snapshots(cell, seat, step, hand):
    """Read only this seat's observations through the original decision."""
    db = COHORT / "journals" / cell / "fleet.sqlite3"
    with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as conn:
        rows = conn.execute(
            "SELECT step, view FROM views WHERE hand=? AND seat=? AND step<=? ORDER BY step",
            (hand, seat, step),
        ).fetchall()
    if [i for i, _ in rows] != list(range(step + 1)):
        raise ValueError("Missing or duplicate archived seat observations")
    views = [json.loads(raw) for _, raw in rows]
    for view in views:
        view.pop("deadline", None)
    return views


def prepare(cell, seat, step):
    archive_dir = COHORT / "rounds" / cell
    manifest = json.loads((archive_dir / "manifest.json").read_text())
    hand = manifest["gameId"]
    assert manifest["candidate"]["seat"] == seat
    views = snapshots(cell, seat, step, hand)
    key = f"{hand}/{step}"
    assert views[-1]["key"] == key and "kong" in views[-1]["options"]
    old = next(
        t
        for t in json.loads((archive_dir / "trace.json").read_text("utf-8"))
        if t["key"] == key and t["seat"] == seat and t["status"] == "accepted"
    )
    state = SeatState()
    for v in views:
        state.update({"name": f"seat{seat}", "room": {"game": v}})
    prompt = build_full_prompt(state, legal_actions(state))
    comparison = next(
        s for s in prompt.user.split("\n\n") if s.startswith("【杠与不杠】")
    )
    result = dict(
        cell=cell,
        seat=seat,
        step=step,
        key=key,
        model=manifest["model"],
        promptVersion=PROMPT_VERSION,
        comparison=comparison,
        original=old["controller"]["move"],
    )
    return result, views


async def replay(result, views, out):
    cell, seat = result["cell"], result["seat"]
    hand = result["key"].split("/")[0]
    fleet = FleetController.from_env(
        "team-two", namespace=f"kong-replay/{out.name}/{hand}"
    )
    try:
        for v in views[:-1]:
            await fleet.observe(seat, v)
        reply = await fleet.choose(seat, views[-1])
    finally:
        await fleet.close()
    result["replayed"] = reply
    (out / (cell + ".json")).write_text(
        json.dumps(result, indent=2, ensure_ascii=False), "utf-8"
    )
    if (
        len(reply["workers"]) != 2
        or reply["controller"]["source"] != "fleet"
        or not all(
            w["status"] == "valid" and w["usage"]["costUsd"] > 0
            for w in reply["workers"]
        )
    ):
        raise RuntimeError("Two metered worker responses required. Inspect " + str(out))
    print(json.dumps(result, ensure_ascii=True), flush=True)


async def main(cases):
    suite = json.loads((COHORT / "suite.json").read_text())
    with tempfile.TemporaryDirectory() as tmp:
        # Pin the archived nano settings without editing the user's active mini config.
        path = Path(tmp) / "worker.env"
        source = Path(os.environ.get("MAHJONG_HARNESS_ENV") or HARNESS / ".env")
        path.write_bytes((HARNESS / ".env.example").read_bytes())
        # Full-role decisions go to the primary nano client in both workers.
        # The archived profile also pins mini for its unused lead role.
        key = dotenv_values(source, interpolate=False, encoding="utf-8-sig")[
            "OPENAI_API_KEY"
        ]
        for k, v in {
            "MODEL": suite["candidate"]["model"],
            "LEAD_MODEL": "gpt-5.4-mini",
            "INPUT_PRICE_USD_PER_MTOK": "0.20",
            "OUTPUT_PRICE_USD_PER_MTOK": "1.25",
            "CHAT": "fixed",
            "OPENAI_API_KEY": key,
        }.items():
            set_key(str(path), k, v)
        os.environ.update(
            MAHJONG_HARNESS_ENV=str(path),
            FLEET_MODEL_STUDY="0",
            FLEET_SHARE_FRIDAY_BUDGET="1",
        )
        _, cheap, _, profile = checked_config(HARNESS)
        expected = suite["candidate"]["settings"]["workerRuntime"]
        if (
            cheap.model != suite["candidate"]["model"]
            or profile["fingerprint"] != expected
        ):
            raise RuntimeError(
                "Configuration differs from the archived two-worker nano cohort"
            )
        out = ROOT / "eval/runs/kong-decision-replay" / uuid4().hex
        out.mkdir(parents=True)
        os.environ.update(
            FLEET_DB=str(out / "fleet.sqlite3"),
            FLEET_NAMESPACE=out.name,
            FLEET_TEAM_FINGERPRINT=expected,
            FLEET_TIMEOUT_MS=str(suite["timeoutMs"]),
        )
        for name, cap in suite["limits"].items():
            os.environ[f"FLEET_{name.upper()}_USD"] = str(cap)
        print(out, flush=True)
        for cell, seat, step in cases:
            await replay(*prepare(cell, seat, step), out)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--run", action="store_true")
    parser.add_argument("--deal", choices=["14", "20"], help="Replay only this deal")
    args = parser.parse_args()
    cases = [
        c
        for c in CASES
        if args.deal is None or c[0].startswith("deal-" + args.deal + "-")
    ]
    if args.run:
        asyncio.run(main(cases))
    else:
        for case in cases:
            print(json.dumps(prepare(*case)[0], ensure_ascii=True))
