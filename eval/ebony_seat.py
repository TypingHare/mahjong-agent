"""Private stdin/stdout adapter for one fresh Ebony baseline seat."""
import json
from contextlib import redirect_stdout
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "bot"))
from policy import Policy


def main():
    policy = Policy()
    for line in sys.stdin:
        request = json.loads(line)
        game = request["view"]
        policy.observe(game)
        response = {}
        if request["choose"]:
            fallbacks = policy.fallbacks
            with redirect_stdout(sys.stderr):
                response["move"] = policy.decide(game, request["seat"])
            response["fallback"] = policy.fallbacks > fallbacks
        print(json.dumps(response), flush=True)


if __name__ == "__main__":
    main()
