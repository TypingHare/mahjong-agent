"""Play one tournament seat using the actual team Harness.on_state entry point."""
import argparse
import asyncio
import json
import signal
import random
import sys
from pathlib import Path

HARNESS = Path(__file__).resolve().parents[1] / "harness"
sys.path.insert(0, str(HARNESS))
from mahjong_harness.harness import BotDecider, Harness
from mahjong_harness.bots import make_bot

FLEET_MODES = ("team-one", "team-two", "claude", "local-one", "local-two")


async def serve_fleet(mode):
    """Preserve worker proposals and the controller's aggregate usage on the wire."""
    from mahjong_harness.fleet import FleetController

    fleet, hand = None, None
    if sys.platform != "win32":
        asyncio.get_running_loop().add_signal_handler(signal.SIGTERM, asyncio.current_task().cancel)
    try:
        while line := await asyncio.to_thread(sys.stdin.readline):
            req = json.loads(line)
            reply = {}
            incoming = (req["receipt"]["gameId"] if "receipt" in req
                        else req["view"]["key"].rsplit("/", 1)[0])
            if incoming != hand:
                if fleet is not None:
                    await fleet.close()
                hand = incoming
                fleet = FleetController.from_env(mode, namespace=f"benchmark-{mode}/{hand}")
            if "receipt" in req:
                receipt = req["receipt"]
                fleet.confirm(receipt["actionId"], receipt)
            elif req.get("error"):
                raise RuntimeError("Benchmark rejected a fleet decision")
            else:
                seat, view = req["seat"], req["view"]
                # Completed archives may reveal everyone's hand. Workers need
                # only the in-play seat views, just as on the live socket.
                if view["phase"] != "finished":
                    await fleet.observe(seat, view)
                    if req["choose"]:
                        reply = await fleet.choose(seat, view, deadline_at=req.get("deadlineAt"))
            print(json.dumps(reply, allow_nan=False), flush=True)
    finally:
        if fleet is not None:
            await fleet.close()


class Trace:
    """Capture the harness' own controller decision without writing private logs twice."""

    def __init__(self):
        self.last = {}

    def add(self, record):
        self.last = record

    def start_hand(self, *args):
        self.last = {}

    def finish_hand(self, result):
        pass

    def save(self):
        pass


async def serve(mode):
    if mode in FLEET_MODES:
        return await serve_fleet(mode)
    setup = None
    trace = Trace()
    if mode == "LLM":
        from llm_budget import create_paid_setup
        setup = create_paid_setup(HARNESS)
        decider = setup.make_decider()
        harness = Harness(decider, control=setup.control, log=trace,
                          backup_policy=setup.config.backup_policy)
    else:
        decider = BotDecider(make_bot("L2"), random.Random(0))
        harness = Harness(decider, log=trace)
    accounted = (0, 0, 0)
    model_moves = 0
    last_choice_key = None
    while line := await asyncio.to_thread(sys.stdin.readline):
        req = json.loads(line)
        view, seat = req["view"], req["seat"]
        done = view["phase"] == "finished"
        if req.get("error"):
            harness.on_error({"error": req["error"]})
            raise RuntimeError("Arena rejected the harness submission: " + req["error"])
        if req["choose"] and view["key"] == last_choice_key:
            # Replay the already-sent move via the harness' own transport retry.
            harness.on_reconnect()
        if done and setup:
            # The live harness cancels outstanding observers when game becomes
            # None. Settle their paid requests before delivering the last frame.
            await decider.wait_for_background()
        frame = {"type": "state", "name": view["players"][seat]["name"],
                 "room": {"id": 0, "game": None if done else view}}
        action = await harness.on_state(frame, observe_only=not req["choose"])
        reply = {}
        if req["choose"]:
            if not action or action.get("key") != view["key"]:
                raise RuntimeError("Team harness did not submit a move for this decision")
            source = trace.last.get("source")
            if (trace.last.get("key") != view["key"] or trace.last.get("sent") != action
                    or source not in {"gate", "backup", decider.source}):
                raise RuntimeError("Team harness did not log the source of the submitted move")
            if source == "llm" and last_choice_key != view["key"]:
                model_moves += 1
            last_choice_key = view["key"]
            reply = {"move": {k: v for k, v in action.items() if k != "key"},
                     "controller": {"source": source, "chosen": trace.last.get("chosen")},
                     "fallback": source == "backup"}
        if req["choose"] or (done and setup):
            now = (setup.control.input_tokens, setup.control.output_tokens,
                   setup.control.batch_spent) if setup else (0, 0, 0)
            reply["usage"] = dict(zip(("inputTokens", "outputTokens", "costUsd"),
                                      (b - a for a, b in zip(accounted, now))))
            accounted = now
        if done and setup is not None:
            if not model_moves or setup.control.stopped:
                raise RuntimeError("No healthy live LLM decision stream; unranked round")
        if setup is not None and getattr(setup, "check_budget", None):
            setup.check_budget()
        print(json.dumps(reply, ensure_ascii=True), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=["LLM", "L2", *FLEET_MODES])
    asyncio.run(serve(parser.parse_args().mode))
