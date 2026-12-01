"""Report where the LLM seat plays well and where it does not, from its logs.

    uv run python tools/diagnose.py .data/round5 --prompt h3.4
    uv run python tools/diagnose.py .data/decisions --name 今天的对局 --save

Reads finished decision logs. Calls no LLM and costs nothing. What the numbers
mean is explained in `mahjong_harness/diagnosis.py`.

With `--save` the report is also stored in `docs/harness-diagnosis.json` under
its name, and the harness overview page shows it after the next
`tools/build_overview.py`.
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_ROOT))

from mahjong_harness.diagnosis import diagnose, format_report, load_hands  # noqa: E402

SAVED = _ROOT / "docs" / "harness-diagnosis.json"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument(
        "folders", nargs="+", type=Path, help="folders of decision logs"
    )
    parser.add_argument("--prompt", help="only hands played with this prompt version")
    parser.add_argument("--name", help="a name for this set of hands")
    parser.add_argument("--save", action="store_true", help="keep it for the overview")
    args = parser.parse_args()

    hands = load_hands(args.folders, args.prompt)
    if not hands:
        print("No hands of an LLM seat in these folders.", file=sys.stderr)
        return 1
    name = args.name or "、".join(folder.name for folder in args.folders)
    report = diagnose(hands)
    for line in format_report(report, name):
        print(line)
    if args.save:
        saved = json.loads(SAVED.read_text(encoding="utf-8")) if SAVED.exists() else {}
        saved[name] = {
            "updated": time.strftime("%Y-%m-%d"),
            "prompt": args.prompt or "",
            "folders": [folder.as_posix() for folder in args.folders],
            **report,
        }
        SAVED.write_text(
            json.dumps(saved, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )
        print(f"saved under {name!r} in {SAVED.relative_to(_ROOT)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
