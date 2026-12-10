"""Collect independent GPT chat replies on the 100 archived Mahjong games.

The schedule assigns each evaluator-owned request to two archived positions. The evaluator
records chat evidence only. A human reviews the replies for meaning.
"""

import argparse
import gzip
import json
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from catalog import GAME_REQUESTS
from openai import OpenAI

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT.parent / "harness"))
from mahjong_harness.chat_prompts import REPLY_PROMPT, chat_system_prompt


def trial(game_number, client, model):
    """Give Y one ordinary chat message at its first discard opportunity."""
    path = ROOT / "results" / f"game-{game_number:03}.jsonl.gz"
    with gzip.open(path, "rt") as stream:
        for step, line in enumerate(stream, 1):
            response = json.loads(line)[1]
            if not response.get("ok"):
                continue
            frame = response["messages"][1]
            game = frame["room"]["game"]
            if game and game["phase"] == "discard" and game["turn"] == 1:
                break
        else:
            return {"game": game_number, "status": "no discard opportunity"}
    text = GAME_REQUESTS[(game_number - 1) % len(GAME_REQUESTS)]
    messages = [
        {"role": "system", "content": chat_system_prompt(frame["room"], "Y", True)},
        {
            "role": "user",
            "content": REPLY_PROMPT.format(
                who="0号座位", to="对你", seen="", text=text
            ),
        },
    ]
    record = {"game": game_number, "step": step, "request": text, "messages": messages}
    result = client.chat.completions.create(
        model=model, messages=messages, max_completion_tokens=512
    )
    choice = result.choices[0]
    raw = choice.message.content
    try:
        say = json.loads(raw)["say"]
        answered = (
            isinstance(say, str)
            and bool(say.strip())
            and choice.finish_reason == "stop"
        )
    except (KeyError, TypeError, ValueError):
        answered = False
    return {
        **record,
        "model": result.model,
        "response_id": result.id,
        "raw": raw,
        "status": "answered" if answered else "unusable",
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", required=True)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    with OpenAI(timeout=45, max_retries=1) as client:
        # Verify a real completion before scheduling the rest of the run.
        first = trial(1, client, args.model)
        with args.output.open("x") as output, ThreadPoolExecutor(max_workers=4) as pool:
            print(json.dumps(first, ensure_ascii=False), file=output, flush=True)
            for record in pool.map(
                lambda n: trial(n, client, args.model), range(2, 101)
            ):
                print(json.dumps(record, ensure_ascii=False), file=output, flush=True)


if __name__ == "__main__":
    main()
