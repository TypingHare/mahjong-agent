"""The evaluation runner: fair matches between configurations, and pass^3.

See docs/evaluation.zh.md, sections 3, 6 and 7. The command line is
`tools/evaluate.py`.

**Match** (section 3.2). One tested player sits with three copies of one
baseline bot. A *group* is one wall played four times: the tested player takes
seat 0, 1, 2 and 3 in turn, while the wall and the dealer stay the same. Most
of the luck of the deal cancels inside a group, so the result is reported by
group: the tested player's average nominal points, with a 95% interval over
the group averages. Two configurations that played the same walls (the same
`seed`) are compared group by group.

**pass^3** (section 6, H-AC18 and H-AC19). A test decision is a real position
from a hand between baseline bots. The tested configuration answers it three
times, each time from a fresh harness. A case passes when all three answers
came in time, were accepted by the server's engine, and were made by the
decider itself (not by the backup move).

Points are nominal points: the ledger's `amount`, zero in total over the table
(decision D-16). The snapshot's `score` is not used.

Every game starts with fresh harnesses. Memory from one hand to the next is
left out on purpose: the same wall is played four times in a row, and the
result of one seating must not reach the next.
"""

from __future__ import annotations

import asyncio
import math
import random
import time
from collections import Counter
from collections.abc import Callable
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

from mahjong_harness.actions import legal_actions
from mahjong_harness.agents import fixed_action
from mahjong_harness.bots import BOTS, make_bot
from mahjong_harness.decision_log import DEFAULT_DIRECTORY, DecisionLog
from mahjong_harness.factory import LLMSetup
from mahjong_harness.harness import BotDecider, Decider, Harness
from mahjong_harness.local_engine import EngineBridge
from mahjong_harness.local_match import play_hand
from mahjong_harness.run_control import RunControl
from mahjong_harness.strength import SOURCE as STRENGTH_SOURCE
from mahjong_harness.strength import TIERS, split_tier, with_strength
from mahjong_harness.variants import VARIANTS

SEATS = 4
# Configuration C of the evaluation plan is "no LLM, the analyzer only": bot L2.
BOT_ALIASES = {"C": "L2"}
BOT_CONFIGS = tuple(BOTS) + tuple(BOT_ALIASES)
LLM_CONFIGS = tuple(VARIANTS)
CONFIGS = BOT_CONFIGS + LLM_CONFIGS

# Returns the decider of one seat: (configuration name, random source).
DeciderFactory = Callable[[str, random.Random], Decider]

# H-AC19: 95% of the decisions within 10 seconds, all within 15 seconds.
LATENCY_P95_LIMIT_MS = 10_000
LATENCY_MAX_LIMIT_MS = 15_000
# H-AC18: at least 95% of the test decisions pass three times out of three.
PASS3_TARGET = 0.95
# A run with an LLM ends early when the LLM looks unreachable: this many games
# in a row in which run control turned it off, or this many failed answers in
# a row in pass^3. Playing on would only produce backup moves.
STOPPED_GAMES_TO_END = 3
FAILED_TRIALS_TO_END = 10

# Two-sided 95% values of Student's t for 1 to 30 degrees of freedom.
_T_95 = (
    12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228,
    2.201, 2.179, 2.160, 2.145, 2.131, 2.120, 2.110, 2.101, 2.093, 2.086,
    2.080, 2.074, 2.069, 2.064, 2.060, 2.056, 2.052, 2.048, 2.045, 2.042,
)  # fmt: skip


# --- Small statistics --------------------------------------------------------


def t_value(degrees: int) -> float:
    """Return the two-sided 95% value of Student's t for `degrees` of freedom."""
    if degrees < 1:
        return math.inf
    if degrees <= len(_T_95):
        return _T_95[degrees - 1]
    # Above the table, a standard correction of the normal value 1.96 is exact
    # to three decimals.
    z = 1.959964
    return (
        z
        + (z**3 + z) / (4 * degrees)
        + (5 * z**5 + 16 * z**3 + 3 * z) / (96 * degrees**2)
    )


def mean_interval(values: list[float]) -> tuple[float, float]:
    """Return the mean of independent values and the half-width of its 95% interval.

    The interval uses Student's t. With fewer than two values there is no
    interval, and the half-width is infinite.
    """
    count = len(values)
    if count == 0:
        return 0.0, math.inf
    mean = sum(values) / count
    if count == 1:
        return mean, math.inf
    variance = sum((value - mean) ** 2 for value in values) / (count - 1)
    return mean, t_value(count - 1) * math.sqrt(variance / count)


def percentile(values: list[float], percent: float) -> float | None:
    """Return the value below which `percent` of the values lie (nearest rank)."""
    if not values:
        return None
    ordered = sorted(values)
    rank = max(1, math.ceil(percent / 100 * len(ordered)))
    return ordered[rank - 1]


def latency_summary(ms: list[float]) -> dict[str, Any]:
    """Return the numbers of H-AC19 for a list of decision times in milliseconds."""
    p95, longest = percentile(ms, 95), max(ms, default=None)
    return {
        "decisions": len(ms),
        "median_ms": percentile(ms, 50),
        "p95_ms": p95,
        "max_ms": longest,
        "within_10s": sum(1 for v in ms if v <= LATENCY_P95_LIMIT_MS) / len(ms)
        if ms
        else None,
        # None when nothing was measured: no claim either way.
        "h_ac19": None
        if p95 is None or longest is None
        else p95 <= LATENCY_P95_LIMIT_MS and longest <= LATENCY_MAX_LIMIT_MS,
    }


# --- Deciders ----------------------------------------------------------------


def known_config(name: str, bots_only: bool = False) -> bool:
    """Return True for a configuration name, with or without a strength tier.

    "A@senior" is configuration A at the senior tier; "L1@novice" is the
    benchmark bot of the novice tier (see `mahjong_harness/strength.py`).
    """
    base, tier = split_tier(name)
    return tier in TIERS and base in (BOT_CONFIGS if bots_only else CONFIGS)


def is_llm_config(name: str) -> bool:
    """Return True when the configuration calls the LLM (and so costs money)."""
    return split_tier(name)[0] in VARIANTS


def bot_decider_factory(name: str, rng: random.Random) -> Decider:
    """Return the decider of a configuration that needs no LLM: L0, L1, L2 or C.

    With a tier, such as "L1@senior", the bot plays through the strength
    switch. The switch and the bot share the seat's random numbers.
    """
    base, tier = split_tier(name)
    bot = BotDecider(make_bot(BOT_ALIASES.get(base, base)), rng)
    return with_strength(bot, tier, rng)


def llm_decider_factory(setup: LLMSetup, background: bool = True) -> DeciderFactory:
    """Return a factory that also knows the LLM configurations (`variants.py`).

    All LLM seats share the budget of `setup`. With `background=False` the
    observer and the planning agent are off: pass^3 tests single decisions,
    and those two work beside the decisions.
    """

    def make(name: str, rng: random.Random) -> Decider:
        base, tier = split_tier(name)
        if base not in VARIANTS:
            return bot_decider_factory(name, rng)
        kind, changes = VARIANTS[base]
        if not background:
            changes = {**changes, "observer": False, "planner": False}
        # The tier comes from the name, never from `.env`: a plain "A" is the
        # top tier in every evaluation.
        return setup.make_decider(kind, strength=tier, rng=rng, **changes)

    return make


class RecordingLog(DecisionLog):
    """A decision log that keeps its records in memory.

    The evaluation reads them for the sources and the times of the decisions.
    With a folder, the usual files are written too (for `tools/diagnose.py`).
    """

    def __init__(self, directory: Path | None = None) -> None:
        super().__init__(directory or DEFAULT_DIRECTORY)
        self.to_disk = directory is not None
        self.records: list[dict[str, Any]] = []

    def start_hand(self, room: Any, seat: int, version: str) -> None:
        if self.to_disk:
            super().start_hand(room, seat, version)

    def add(self, record: dict[str, Any]) -> None:
        self.records.append(record)
        if self.to_disk:
            super().add(record)

    def finish_hand(self, result: dict[str, Any]) -> None:
        if self.to_disk:
            super().finish_hand(result)

    def save(self) -> None:
        if self.to_disk:
            super().save()


def wall_seed(seed: int, number: int) -> int:
    """Return the seed of wall `number` in a run. The same inputs give the same wall."""
    return random.Random(f"wall/{seed}/{number}").getrandbits(32)


# --- Match -------------------------------------------------------------------


@dataclass
class GameResult:
    """One game of a match, from the tested player's side."""

    config: str
    group: int
    seat: int  # where the tested player sat
    dealer: int
    wall_seed: int
    nominal: int = 0  # the tested player's nominal points
    table: list[int] = field(default_factory=list)  # nominal points by seat
    won: bool = False
    opponent_wins: int = 0  # how many of the three opponents won
    deal_ins: int = 0  # wins the tested player gave away
    deal_in_points: int = 0  # nominal points paid for them
    end: str = ""
    redeals: int = 0
    rejected: int = 0  # messages of the tested player the engine refused
    sources: dict[str, int] = field(default_factory=dict)  # its decisions
    # Time of each decision that asked the decider, in milliseconds.
    decision_ms: list[float] = field(default_factory=list)
    error: str = ""  # why the game did not finish, or ""


async def play_game(
    bridge: EngineBridge,
    result: GameResult,
    opponent: str,
    make_decider: DeciderFactory,
    seed: int,
    control: RunControl | None = None,
    log_directory: Path | None = None,
) -> GameResult:
    """Play the game that `result` describes and fill in what happened."""
    harnesses, log = [], RecordingLog(log_directory)
    for seat in range(SEATS):
        tested = seat == result.seat
        # A seat's random numbers do not depend on who sits there.
        rng = random.Random(f"seat/{seed}/{result.group}/{seat}")
        decider = make_decider(result.config if tested else opponent, rng)
        harnesses.append(Harness(decider, log=log if tested else None, control=control))
    try:
        hand = await play_hand(
            bridge,
            harnesses,
            # The order in which seats answer the same decision key.
            random.Random(f"order/{seed}/{result.group}"),
            dealer=result.dealer,
            wall_seed=result.wall_seed,
        )
    except RuntimeError as error:
        result.error = str(error)
        return result
    finally:
        for harness in harnesses:
            # An LLM seat may still have its observer or plan review running.
            cancel = getattr(harness.decider, "_cancel_tasks", None)
            if cancel:
                cancel()
    me = result.seat
    result.nominal = hand.nominal[me]
    result.table = hand.nominal
    result.won = hand.won[me]
    result.opponent_wins = sum(hand.won) - hand.won[me]
    result.deal_ins = hand.deal_ins[me]
    result.deal_in_points = hand.deal_in_points[me]
    result.end = hand.end
    result.redeals = hand.redeals
    result.rejected = sum(1 for record in log.records if record.get("rejected"))
    result.sources = dict(Counter(record["source"] for record in log.records))
    result.decision_ms = [
        record["ms"]
        for record in log.records
        if record["source"] not in ("gate", "server", STRENGTH_SOURCE)
        and "ms" in record
    ]
    return result


async def run_match_async(
    config: str,
    opponent: str,
    groups: int,
    seed: int = 1,
    make_decider: DeciderFactory = bot_decider_factory,
    control: RunControl | None = None,
    log_directory: Path | None = None,
    parallel: int = 1,
    progress: Callable[[GameResult], None] | None = None,
) -> list[GameResult]:
    """Play `groups` groups of four games and return the games that were started.

    `parallel` games run at the same time, each on its own copy of the engine.
    This only helps LLM seats, which spend their time waiting for the API.
    With `control`, the run stops starting games when the batch budget is used
    up; with `parallel` above 1, the budget of one game is shared by the games
    in progress, and only the batch budget is exact.

    Run control turns the LLM off after two failed decisions in a row. In a
    match that lasts for the rest of the game only: every game starts with the
    LLM on again, so one bad moment does not turn the rest of a paid run into
    backup moves. After `STOPPED_GAMES_TO_END` such games in a row the run ends.
    """
    waiting = [
        GameResult(config, group, seat, group % SEATS, wall_seed(seed, group))
        for group in range(groups)
        for seat in range(SEATS)
    ]
    waiting.reverse()  # so that `pop()` takes them in order
    done: list[GameResult] = []
    stopped_in_a_row = 0

    async def worker() -> None:
        nonlocal stopped_in_a_row
        with EngineBridge() as bridge:
            while waiting:
                if control:
                    stopped_in_a_row = stopped_in_a_row + 1 if control.stopped else 0
                    if (
                        control.batch_exhausted
                        or stopped_in_a_row >= STOPPED_GAMES_TO_END
                    ):
                        return
                    control.resume()
                    control.start_game()
                game = waiting.pop()
                done.append(game)
                await play_game(
                    bridge, game, opponent, make_decider, seed, control, log_directory
                )
                if progress:
                    progress(game)

    await asyncio.gather(*(worker() for _ in range(max(1, parallel))))
    return sorted(done, key=lambda game: (game.group, game.seat))


def run_match(*args: Any, **options: Any) -> list[GameResult]:
    """Play a match and return its games (see `run_match_async`)."""
    return asyncio.run(run_match_async(*args, **options))


def group_means(games: list[GameResult]) -> dict[int, float]:
    """Return the tested player's average points in each complete group.

    A group counts only when all four of its games finished. Otherwise the
    seats would not be balanced.
    """
    by_group: dict[int, list[int]] = {}
    for game in games:
        if not game.error:
            by_group.setdefault(game.group, []).append(game.nominal)
    return {
        group: sum(points) / SEATS
        for group, points in sorted(by_group.items())
        if len(points) == SEATS
    }


def summarize_match(games: list[GameResult]) -> dict[str, Any]:
    """Return the numbers of one configuration's match (section 3.2)."""
    finished = [game for game in games if not game.error]
    means = group_means(games)
    mean, interval = mean_interval(list(means.values()))
    count = len(finished)
    sources: Counter = Counter()
    redeals_by_group: dict[int, set[int]] = {}
    for game in finished:
        sources.update(game.sources)
        redeals_by_group.setdefault(game.group, set()).add(game.redeals)

    def per_game(total: float) -> float | None:
        return total / count if count else None

    return {
        "games": count,
        "unfinished": len(games) - count,
        "groups": len(means),
        # The main number: average nominal points of the tested player in one
        # game, and the half-width of its 95% interval over the groups.
        "mean": mean,
        "interval": interval,
        "win_rate": per_game(sum(game.won for game in finished)),
        # The three opponents share what the tested player wins or loses.
        "opponent_mean": -mean / (SEATS - 1) if means else None,
        "opponent_win_rate": per_game(
            sum(game.opponent_wins for game in finished) / (SEATS - 1)
        ),
        "deal_ins": per_game(sum(game.deal_ins for game in finished)),
        "deal_in_points": per_game(sum(game.deal_in_points for game in finished)),
        "sources": dict(sources),
        "backup": sources["backup"],
        "server": sources["server"],
        "rejected": sum(game.rejected for game in finished),
        "ends": dict(Counter(game.end for game in finished)),
        "redeals": sum(game.redeals for game in finished),
        # Groups in which a redeal happened in some seatings but not in all:
        # those four games did not all end up on the same wall.
        "mixed_wall_groups": sum(
            1 for values in redeals_by_group.values() if len(values) > 1
        ),
        "latency": latency_summary(
            [ms for game in finished for ms in game.decision_ms]
        ),
    }


def compare(games: list[GameResult], control: list[GameResult]) -> dict[str, Any]:
    """Compare two configurations that played the same walls, group by group.

    Returns the average difference in points for one game (first minus
    control) and its 95% interval. The verdict is "better" or "worse" only
    when the whole interval is on one side of zero; otherwise the test did
    not show a difference (docs/evaluation.zh.md, section 3.2).
    """
    first, second = group_means(games), group_means(control)
    walls = {game.group: game.wall_seed for game in games}
    shared = [
        group
        for group in first
        if group in second
        and all(g.wall_seed == walls[group] for g in control if g.group == group)
    ]
    difference, interval = mean_interval([first[g] - second[g] for g in shared])
    if difference - interval > 0:
        verdict = "better"
    elif difference + interval < 0:
        verdict = "worse"
    else:
        verdict = "not shown"
    return {
        "groups": len(shared),
        "difference": difference,
        "interval": interval,
        "verdict": verdict,
    }


def _action_matches(
    action: dict[str, Any] | None, reference: dict[str, Any] | None
) -> bool:
    """Return True when a submitted wire action matches the reference action."""
    if action is None or reference is None:
        return False
    if action.get("action") != reference.get("action"):
        return False
    if action.get("action") == "exchange":
        return sorted(action.get("tiles", [])) == sorted(reference.get("tiles", []))
    return action == reference


def estimate_pass_at_k(total: int, passed: int, k: int) -> float | None:
    """Return the unbiased pass@k estimator for one case: 1 - C(n - c, k) / C(n, k).

    Returns None when fewer than `k` trials were recorded for the case.
    """
    if k < 1 or total < k:
        return None
    if total - passed < k:
        return 1.0
    return 1.0 - math.comb(total - passed, k) / math.comb(total, k)


def pass_at_k_rate(
    cases: list[Case],
    k: int,
    predicate: Callable[[Trial], bool] = lambda trial: trial.passed,
) -> float | None:
    """Average unbiased pass@k across all cases that have at least `k` trials."""
    scores = [
        score
        for case in cases
        if (
            score := estimate_pass_at_k(
                len(case.trials), sum(1 for t in case.trials if predicate(t)), k
            )
        )
        is not None
    ]
    return sum(scores) / len(scores) if scores else None


# --- pass^3 / pass@k ---------------------------------------------------------


@dataclass
class Trial:
    """One answer to a test decision."""

    passed: bool
    # "" when it passed. Otherwise the first thing that went wrong: "none" (no
    # answer), "backup" (the backup move or anything but the decider), "late",
    # or "illegal" (the engine refused the message).
    failure: str
    source: str  # the decision log's source of the answer
    ms: float
    action: dict[str, Any] | None  # the message, without its key
    # True when this trial passed reliability checks and matched the reference
    # policy (L2 analyzer) on the same seat-visible snapshot.
    matched_reference: bool | None = None
    # Diagnostic reason recorded by Harness when a trial falls back or fails.
    error: str = ""


@dataclass
class Case:
    """One test decision and its trials."""

    hand: int  # number of the hand in the run
    seat: int
    step: int  # the step number in the decision key
    situation: str
    candidates: int
    trials: list[Trial] = field(default_factory=list)
    # Reference policy (L2) action on the exact same seat-visible snapshot,
    # used to compute strategic-quality pass@1 and pass@k alongside reliability.
    reference_action: dict[str, Any] | None = None

    @property
    def passed(self) -> bool:
        return all(trial.passed for trial in self.trials)


async def run_trial(
    bridge: EngineBridge,
    seat: int,
    history: list[dict[str, Any]],
    decider: Decider,
    limit_s: float,
    control: RunControl | None = None,
    reference_action: dict[str, Any] | None = None,
) -> Trial:
    """Answer the decision of the last snapshot in `history` once, from scratch.

    A fresh harness first reads everything this seat saw before, without
    deciding anything, and then handles the last snapshot as in real play. The
    engine must be at that same position: the answer is tried on a copy of the
    game, which does not change.
    """
    log = RecordingLog()
    if control:
        # Each answer is a test of its own: a failure before it must not have
        # turned the LLM off (run control does that after two in a row).
        control.resume()
    harness = Harness(decider, log=log, control=control)
    for message in history[:-1]:
        harness.state.update(message)
    started = time.perf_counter()
    out = await harness.on_state(history[-1])
    ms = (time.perf_counter() - started) * 1000
    # A plan review may have started beside the decision (a red light in this
    # position). Let it finish, outside the measured time, so that its cost is
    # counted like every other call.
    wait = getattr(decider, "wait_for_background", None)
    if wait:
        await wait()
    source = log.records[-1]["source"] if log.records else "none"
    failure = ""
    if out is None:
        failure = "none"
    elif source not in (decider.source, STRENGTH_SOURCE):
        # A step the strength switch played is an answer of this configuration.
        failure = "backup"
    elif ms > limit_s * 1000:
        failure = "late"
    elif not bridge.send({"cmd": "probe", "seat": seat, "message": out})["ok"]:
        failure = "illegal"
    action = None
    if out is not None:
        action = {name: value for name, value in out.items() if name != "key"}
    matched = (
        None
        if reference_action is None
        else (not failure and _action_matches(action, reference_action))
    )
    error = (
        str(log.records[-1].get("reason", "")) if (failure and log.records) else ""
    )
    return Trial(not failure, failure, source, round(ms, 1), action, matched, error)


class _WatchedHarness(Harness):
    """A baseline bot's harness that hands some of its decisions to a callback.

    It keeps every snapshot of its seat. When the bot had a real choice (two
    or more legal actions and no fixed rule), `on_choice` is called before the
    bot's own answer is returned to the table.
    """

    def __init__(self, decider: Decider, on_choice: Callable[..., Any]) -> None:
        super().__init__(decider)
        self.history: list[dict[str, Any]] = []
        self.on_choice = on_choice

    async def on_state(self, message: dict[str, Any]) -> dict[str, Any] | None:
        self.history.append(message)
        asked = self.counts[self.decider.source]
        out = await super().on_state(message)
        if out is not None and self.counts[self.decider.source] > asked:
            legal = legal_actions(self.state)
            # The agent's fixed rule plays this step without the LLM, so it is
            # not a test decision (docs/evaluation.zh.md, section 6).
            if fixed_action(self.state, legal) is None:
                await self.on_choice(self, legal)
        return out


async def run_pass3_async(
    config: str,
    cases: int = 100,
    repeats: int = 3,
    seed: int = 1,
    limit_s: float = LATENCY_MAX_LIMIT_MS / 1000,
    make_decider: DeciderFactory = bot_decider_factory,
    control: RunControl | None = None,
    driver: str = "L1",
    share: float = 0.25,
    progress: Callable[[Case], None] | None = None,
) -> list[Case]:
    """Collect `cases` test decisions and answer each of them `repeats` times.

    Hands are played by four `driver` bots on seeded walls, so every
    configuration is tested on the same decisions for the same `seed`. In each
    hand one seat is watched, and each of its real choices becomes a test
    decision with probability `share`; this spreads the cases over many hands
    and over every kind of decision. The bots' own moves carry the hand on.

    The run ends early when the batch budget is used up, or after
    `FAILED_TRIALS_TO_END` failed answers in a row (the LLM looks unreachable).
    """
    found: list[Case] = []
    picker = random.Random(f"cases/{seed}")
    number = 0
    # Failed answers in a row; a list so that the callback below can change it.
    failed_in_a_row = [0]

    with EngineBridge() as bridge:

        async def on_choice(harness: _WatchedHarness, legal: Any) -> None:
            if len(found) >= cases or picker.random() >= share:
                return
            if control and control.batch_exhausted:
                return
            if failed_in_a_row[0] >= FAILED_TRIALS_TO_END:
                return
            seat = harness.state.me
            assert seat is not None
            # Compute the deterministic L2 reference move on the exact same
            # seat-visible state (no hidden tiles or future wall info).
            ref_bot = make_bot("L2")
            ref_move = ref_bot.choose(harness.state, legal, random.Random(0))
            ref_wire = dict(ref_move.message)
            case = Case(
                hand=number,
                seat=seat,
                step=int(legal.key.rsplit("/", 1)[1]),
                situation=legal.situation,
                candidates=len(legal.actions),
                reference_action=ref_wire,
            )
            found.append(case)
            for trial in range(repeats):
                rng = random.Random(f"trial/{seed}/{number}/{case.step}/{trial}")
                decider = make_decider(config, rng)
                case.trials.append(
                    await run_trial(
                        bridge,
                        seat,
                        harness.history,
                        decider,
                        limit_s,
                        control,
                        reference_action=ref_wire,
                    )
                )
                failed_in_a_row[0] = (
                    0 if case.trials[-1].passed else failed_in_a_row[0] + 1
                )
            if progress:
                progress(case)

        # A generous stop, in case real choices are rarer than expected.
        while len(found) < cases and number < 40 * cases:
            if failed_in_a_row[0] >= FAILED_TRIALS_TO_END:
                break
            if control:
                if control.batch_exhausted:
                    break
                control.start_game()
            watched = number % SEATS
            harnesses: list[Harness] = []
            for seat in range(SEATS):
                rng = random.Random(f"driver/{seed}/{number}/{seat}")
                decider = bot_decider_factory(driver, rng)
                if seat == watched:
                    harnesses.append(_WatchedHarness(decider, on_choice))
                else:
                    harnesses.append(Harness(decider))
            await play_hand(
                bridge,
                harnesses,
                random.Random(f"order/{seed}/{number}"),
                dealer=number % SEATS,
                wall_seed=wall_seed(seed, number),
            )
            number += 1
    return found


def run_pass3(*args: Any, **options: Any) -> list[Case]:
    """Run the pass^3 test and return its cases (see `run_pass3_async`)."""
    return asyncio.run(run_pass3_async(*args, **options))


def summarize_pass3(cases: list[Case]) -> dict[str, Any]:
    """Return H-AC18, H-AC19, pass@1, pass@k, pass^k, and quality pass@k metrics."""
    trials = [trial for case in cases for trial in case.trials]
    count = len(cases)
    passed = sum(case.passed for case in cases)
    illegal = sum(1 for trial in trials if trial.failure == "illegal")
    rate = passed / count if count else None
    repeats = max((len(case.trials) for case in cases), default=0)
    # Cases where every trial chose the same action: how repeatable the agent is.
    same = sum(
        1
        for case in cases
        if case.trials and all(t.action == case.trials[0].action for t in case.trials)
    )
    # Operational reliability pass@k (legal, on-time, non-backup).
    op_pass_at_1 = pass_at_k_rate(cases, 1)
    op_pass_at_k = pass_at_k_rate(cases, repeats) if repeats >= 1 else None
    # Strategic quality pass@k (reliability pass AND matches L2 reference policy).
    quality_cases = [
        case
        for case in cases
        if case.trials and all(t.matched_reference is not None for t in case.trials)
    ]
    quality_pass_at_1 = (
        pass_at_k_rate(quality_cases, 1, lambda t: bool(t.matched_reference))
        if quality_cases
        else None
    )
    quality_pass_at_k = (
        pass_at_k_rate(quality_cases, repeats, lambda t: bool(t.matched_reference))
        if quality_cases and repeats >= 1
        else None
    )
    return {
        "cases": count,
        "repeats": repeats,
        "trials": len(trials),
        "passed_cases": passed,
        "pass_rate": rate,
        "pass_pow_k": rate,
        "pass_at_1": op_pass_at_1,
        "pass_at_k": op_pass_at_k,
        "quality_pass_at_1": quality_pass_at_1,
        "quality_pass_at_k": quality_pass_at_k,
        "trial_pass_rate": sum(t.passed for t in trials) / len(trials)
        if trials
        else None,
        "failures": dict(Counter(t.failure for t in trials if t.failure)),
        "sources": dict(Counter(t.source for t in trials)),
        "illegal": illegal,
        "same_action_cases": same,
        "situations": dict(Counter(case.situation for case in cases)),
        # None when there were no cases: no claim either way.
        "h_ac18": None if rate is None else rate >= PASS3_TARGET and illegal == 0,
        "latency": latency_summary([trial.ms for trial in trials]),
    }


def to_json(items: list[Any]) -> list[dict[str, Any]]:
    """Return dataclass objects (games or cases) as plain data for a JSON file."""
    return [asdict(item) for item in items]
