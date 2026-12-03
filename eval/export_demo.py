"""Export the completed, free Friday benchmarks and their replay inputs."""

import argparse
import hashlib
import json
import tempfile
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

EVAL = Path(__file__).resolve().parent
RUNS = EVAL / "runs"
FRIDAY = RUNS / "friday-demo"
DEST = EVAL / "demo"
FIXED = ("ebony", "joaquin", "tog", "tog-clear-first")
MIXED = ("ebony", "joaquin", "team-l2-qa", "tog")
ROUND_INPUTS = ("archive.json", "manifest.json", "trace.json")


def round_files(prefix, source, players, mode, deals, table_trace=True):
    """Select the exact scheduled cells. A missing file aborts the export."""
    suite = json.loads((source / "suite.json").read_bytes())
    if suite["matchCount"] != deals or suite["roundsPerMatch"] != 4:
        raise ValueError(f"Unexpected schedule for {prefix}")
    files = {"suite.json": source / "suite.json"}
    for candidate in players:
        name = f"candidates/{candidate}/candidate.json"
        registration = source / name
        if json.loads(registration.read_bytes())["id"] != candidate:
            raise ValueError(f"Unexpected candidate in {registration}")
        files[name] = registration
    directories = ["table"] if mode == "mixed" else [f"candidates/{p}" for p in players]
    inputs = (*ROUND_INPUTS, "table-trace.json") if table_trace else ROUND_INPUTS
    for directory in directories:
        for deal in range(1, deals + 1):
            for seat in range(4):
                cell = f"{directory}/deal-{deal:02d}-rotation-{seat}"
                for filename in inputs:
                    name = f"{cell}/{filename}"
                    files[name] = source / name
    return {f"{prefix}/{name}": path for name, path in files.items()}


def evidence_files():
    # QA agreement was run with the single-candidate benchmark. Its round
    # archives are stored separately from the Friday dashboard's copied chart.
    files = round_files("fixed", FRIDAY / "fixed", FIXED, "fixed", 25)
    files.update(round_files("qa/mixed", FRIDAY / "qa/mixed", MIXED, "mixed", 1))
    files.update(round_files("qa/agreement", RUNS / "agreement-v3-simple-control",
                             ("simple",), "fixed", 2, table_trace=False))
    for name in ("fixed/results.json", "qa/mixed/results.json", "qa/agreement/agreement.json"):
        files[name] = FRIDAY / name
    return files


PRESENTATION = (
    "fixed/results.md", "fixed/results.json", "fixed/totals.svg",
    "qa/agreement/agreement.md", "qa/agreement/agreement.svg",
    "qa/mixed/results.md", "qa/mixed/results.json", "qa/mixed/totals.svg",
)


def export():
    files = evidence_files()
    # The five-entrant release owns its dashboard. Refreshing the free examples
    # must preserve that page, including while the next local run is partial.
    presentation = PRESENTATION
    if not any((directory / "fixed" / "leaderboard.json").exists() for directory in (FRIDAY, DEST)):
        presentation = ("index.html", *presentation)
    DEST.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=DEST) as tmp:
        pending = Path(tmp)
        archive = pending / "evidence.zip"
        with ZipFile(archive, "w", compression=ZIP_DEFLATED, compresslevel=9) as z:
            for name, source in sorted(files.items()):
                # Fixed metadata makes independent exports of the same run byte-identical.
                info = ZipInfo(name, (1980, 1, 1, 0, 0, 0))
                info.create_system = 3
                info.external_attr = 0o100644 << 16
                z.writestr(info, source.read_bytes(), compress_type=ZIP_DEFLATED, compresslevel=9)
        digest = hashlib.sha256(archive.read_bytes()).hexdigest()
        (pending / "evidence.sha256").write_bytes(f"{digest}  evidence.zip\n".encode("ascii"))
        for name in presentation:
            target = pending / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes((FRIDAY / name).read_bytes())
        for name in (*presentation, "evidence.zip", "evidence.sha256"):
            (DEST / name).parent.mkdir(parents=True, exist_ok=True)
            (pending / name).replace(DEST / name)
    print(f"Exported {len(files)} evidence files and {len(presentation)} presentation files to {DEST}")


def check():
    archive = DEST / "evidence.zip"
    expected = (DEST / "evidence.sha256").read_text(encoding="ascii").strip()
    actual = hashlib.sha256(archive.read_bytes()).hexdigest()
    if expected.split() != [actual, "evidence.zip"]:
        raise ValueError("Published evidence.zip differs from evidence.sha256")
    with ZipFile(archive) as z:
        bad = z.testzip()
        if bad:
            raise ValueError(f"ZIP member failed its integrity check: {bad}")
        print(f"Verified SHA-256 {actual} and {len(z.namelist())} ZIP members")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="verify the published ZIP without the original run directories")
    if parser.parse_args().check:
        check()
    else:
        export()
