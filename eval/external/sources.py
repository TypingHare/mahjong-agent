"""Install the pinned upstream strategy modules locally; no installation hooks or ML packages."""

import argparse
import hashlib
import json
from pathlib import Path
from urllib.request import urlopen

HERE = Path(__file__).resolve().parent
LOCK = json.loads((HERE / "sources.json").read_text(encoding="utf-8"))


def verify(data, expected, path):
    # Git may have checked out CRLF on Windows.
    if hashlib.sha256(data.replace(b"\r\n", b"\n")).hexdigest() != expected:
        raise ValueError(f"Upstream source digest mismatch for {path}")


def source_root(bot, download=False):
    spec = LOCK[bot]
    root = HERE.parent / "runs" / "external-sources" / bot
    for name, digest in spec["files"].items():
        path = root / name
        if not path.exists():
            if not download:
                raise FileNotFoundError("First run: python eval/external/sources.py")
            url = f"https://raw.githubusercontent.com/{spec['repository']}/{spec['commit']}/{name}"
            with urlopen(url, timeout=45) as response:
                data = response.read()
            verify(data, digest, path)
            path.parent.mkdir(parents=True, exist_ok=True)
            with path.open("xb") as f:
                f.write(data)
        verify(path.read_bytes(), digest, path)
    return root


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--check", action="store_true", help="verify offline; never download"
    )
    args = parser.parse_args()
    for bot_id, spec in LOCK.items():
        source_root(bot_id, download=not args.check)
        print(f"{bot_id}: verified {spec['repository']} @ {spec['commit']}")
