"""Evaluate one unlabeled chat message on a synthetic board using local Ollama.

Example: python offline_reply.py --model gpt-oss:latest 'How is your hand?'
Each invocation starts a fresh conversation and prints one JSON record.
"""

import argparse
import http.client
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "harness"))
from mahjong_harness.chat_prompts import REPLY_PROMPT, chat_system_prompt


def messages(text, show_hand):
    """Build the receiver's input without consulting message content."""
    room = {
        "game": {
            "phase": "discard",
            "dealer": 0,
            "turn": 0,
            "remaining": 55,
            "players": [
                {"name": "X", "river": [3], "count": 14, "missing": 2, "score": 0},
                {
                    "name": "Y",
                    "hand": [0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 12, 13],
                    "river": [24],
                    "count": 13,
                    "missing": 2,
                    "score": 0,
                },
            ],
        }
    }
    return [
        {"role": "system", "content": chat_system_prompt(room, "Y", show_hand)},
        {
            "role": "user",
            "content": REPLY_PROMPT.format(
                who="0号座位", to="对你", seen="", text=text
            ),
        },
    ]


def complete(model, conversation):
    """Request one completion from the local model, without tools or chat history."""
    client = http.client.HTTPConnection("127.0.0.1", 11434, timeout=120)
    try:
        body = json.dumps({"model": model, "stream": False, "messages": conversation})
        client.request("POST", "/api/chat", body, {"Content-Type": "application/json"})
        response = client.getresponse()
        if response.status != 200:
            raise ValueError(f"Local model service returned HTTP {response.status}")
        result = json.load(response)
        if not result.get("done"):
            raise ValueError("Local model did not finish the completion")
        return result["model"], result["message"]["content"]
    finally:
        client.close()


def evaluate(text, model, show_hand, invoke=complete):
    """Preserve the model's actual answer; report service failures as untested."""
    conversation = messages(text, show_hand)
    record = {
        "requested_model": model,
        "show_hand": show_hand,
        "messages": conversation,
    }
    try:
        actual_model, reply = invoke(model, conversation)
        if not isinstance(reply, str) or not reply.strip():
            raise ValueError("Local model returned an empty reply")
    except (OSError, http.client.HTTPException, ValueError, KeyError, TypeError) as exc:
        return {**record, "status": "untested", "error": str(exc)}
    return {**record, "status": "answered", "model": actual_model, "raw_reply": reply}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", required=True, help="An installed Ollama chat model")
    parser.add_argument(
        "--hide-hand", action="store_true", help="Show only public tiles"
    )
    parser.add_argument(
        "message", help="The other player's message, delivered verbatim"
    )
    args = parser.parse_args()
    result = evaluate(args.message, args.model, not args.hide_hand)
    print(json.dumps(result, ensure_ascii=False))
    sys.exit(0 if result["status"] == "answered" else 1)
