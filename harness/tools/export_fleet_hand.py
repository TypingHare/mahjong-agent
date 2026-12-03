"""Package a completed live fleet hand and verify it with the archive evaluator.

The output includes all four hands and the original server archive. Use a
synthetic demo game or obtain player consent before sharing a package.
"""

import argparse
import json
import shutil
import sqlite3
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def export(archive_file, database, out):
    archive = json.loads(archive_file.read_text(encoding="utf-8-sig"))
    game = archive["game"]
    # Read receipts from the original run, without creating a new state database.
    db = sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True)
    db.row_factory = sqlite3.Row
    try:
        jobs = db.execute(
            "SELECT * FROM jobs WHERE hand=? AND state='accepted' ORDER BY step",
            (game["id"],),
        ).fetchall()
        if not jobs or len({(r["scope"], r["seat"]) for r in jobs}) != 1:
            raise ValueError("Expected exactly one accepted fleet seat in this hand")
        seat = jobs[0]["seat"]
        decisions = [d for d in game["decisions"] if d["seat"] == seat]
        if {r["id"] for r in jobs} != {d.get("actionId") for d in decisions}:
            raise ValueError("The live archive and fleet receipts differ")
        trace = []
        for job in jobs:
            result, receipt = json.loads(job["result"]), json.loads(job["receipt"])
            if receipt["actionId"] != job["id"] or receipt["status"] != "accepted":
                raise ValueError("Invalid server receipt")
            trace.append(
                dict(
                    result,
                    receipt=receipt,
                    gameId=game["id"],
                    seat=seat,
                    attemptId=job["id"],
                    key=receipt["key"],
                    status="accepted",
                    human=bool(result["fallback"]),
                )
            )
    finally:
        db.close()
    # These metadata describe the offline policy only. Model trials carry
    # their own frozen manifest and provider configuration in the study runner.
    kinds = {w["kind"] for t in trace for w in t["workers"]}
    if kinds != {"local"}:
        raise ValueError("This demonstration exporter requires local-only workers")
    nworkers = max(len(t["workers"]) for t in trace)
    if nworkers not in (1, 2) or sorted(
        player["name"] for i, player in enumerate(game["players"]) if i != seat
    ) != ["Ebony1", "Ebony2", "Ebony3"]:
        raise ValueError("Expected the local demo with three named Ebony bots")
    manifest = dict(
        trialId="live-" + game["id"],
        configuration={1: "local-one", 2: "local-two"}[nworkers],
        revision="mahjong-fleet-worker-v1",
        rulesVersion=game["version"],
        gameId=game["id"],
        promptRevision="deterministic-ranking",
        candidate=dict(seat=seat, account=game["players"][seat]["name"]),
        opponents=[
            dict(seat=i, account=p["name"], version="vendored-ebony72")
            for i, p in enumerate(game["players"])
            if i != seat
        ],
        model=None,
        settings={"workers": nworkers},
        limits={"providerUsd": 0},
    )
    out.parent.mkdir(parents=True, exist_ok=True)
    if out.exists():
        raise FileExistsError("Choose a fresh evidence directory")
    with tempfile.TemporaryDirectory(dir=out.parent) as tmp:
        stage = Path(tmp) / "hand"
        stage.mkdir()
        for name, value in (
            ("archive", archive),
            ("manifest", manifest),
            ("trace", trace),
        ):
            (stage / f"{name}.json").write_text(
                json.dumps(value, ensure_ascii=True, separators=(",", ":")) + "\n",
                encoding="utf-8",
            )
        report_dir = Path(tmp) / "audit"
        subprocess.run(
            [
                "node",
                str(ROOT / "eval" / "evaluate.mjs"),
                "--archive",
                str(stage / "archive.json"),
                "--manifest",
                str(stage / "manifest.json"),
                "--trace",
                str(stage / "trace.json"),
                "--out",
                str(report_dir),
            ],
            check=True,
        )
        report = json.loads((report_dir / "report.json").read_text(encoding="utf-8"))
        if (
            not report["ledgerVerified"]
            or not report["replay"]["verified"]
            or len(report["decisions"]) != len(trace)
            or any(d["origin"] != "harness" for d in report["decisions"])
        ):
            raise ValueError("Replay or attribution verification failed")
        shutil.copyfile(report_dir / "report.md", stage / "report.md")
        stage.rename(out)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("archive", "database", "out"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    export(args.archive, args.database, args.out)
