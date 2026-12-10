"""The LLM agents: who is asked, how the answers are combined, and the memory.

See docs/agent/agent-behavior.zh.md, sections 6 and 7.

`LLMDecider` plugs into `Harness` as the decider. For one decision it:

1. picks the small agents to ask (section 6.1): the planning agent for the
   exchange and the missing suit; the attack agent on my turn; the claim agent
   on another player's discard; plus the defense agent when there is a threat;
2. asks them at the same time, each with its own facts, and lets an agent
   repair an invalid answer once;
3. takes the answer if there is one agent or both agree; otherwise asks the
   lead agent, and falls back to adding up the ranks if the lead agent fails.
   The lead agent may call one tool first: `win_chance`, an estimate of the
   chance to win after each candidate (decision D-30).

Two writers work beside the decisions, in the background, and are never
waited for:

- the observer agent writes the opponent notes (section 6.6);
- the planning agent reviews my plan when a red light comes on (section 6.7).
"""

from __future__ import annotations

import asyncio
import json
import time
from dataclasses import dataclass
from typing import Any

from mahjong_harness.actions import LegalActions
from mahjong_harness.analysis import rank_actions
from mahjong_harness.chance import Chance, chance_job, simulate
from mahjong_harness.harness import Choice
from mahjong_harness.llm import LLMClient, LLMError, Tool
from mahjong_harness.prompts import (
    PROMPT_VERSION,
    SUIT_WORDS,
    WIN_CHANCE_TOOL_DESCRIPTION,
    WIN_CHANCE_TOOL_NAME,
    WIN_CHANCE_TOOL_PARAMETERS,
    Prompt,
    build_agent_prompt,
    build_lead_prompt,
    build_observer_prompt,
    build_review_prompt,
    win_chance_text,
)
from mahjong_harness.shanten import distance
from mahjong_harness.state import OpponentNote, Plan, SeatState
from mahjong_harness.tiles import SUIT_NAMES, count_tiles, suit
from mahjong_harness.tools import (
    active_opponents,
    claim_report,
    discard_report,
    discards_by,
    my_player,
    plan_check,
)
from mahjong_harness.validator import (
    AgentAnswer,
    InvalidAnswer,
    parse_agent_answer,
    parse_lead_answer,
)

# I have discarded this many tiles: the middle of the hand, time to defend.
THREAT_AFTER_DISCARDS = 4
# Limits for the two memories (sections 6.6 and 6.7).
NOTES_PER_OPPONENT = 2
# What a note can be about: the hand an opponent builds, or whether they are
# ready to win (`ready`, `not_ready`).
READY_KINDS = ("ready", "not_ready")
NOTE_KINDS = ("flush", "triplets", "other") + READY_KINDS
# The roles answered by the stronger model: the lead agent, and the decision
# to win or wait (owner decision, 2026-11-29).
STRONG_ROLES = ("win", "claim")
NOTE_LENGTH = 40
PLAN_LENGTH = 40
# After this many failed observations in a row, the code checklist takes over.
OBSERVER_FAILURES = 2
# At least this many of my own discards between two reviews of the plan.
ROUNDS_BETWEEN_REVIEWS = 2
PLAN_TARGETS = ("ordinary", "triplets", "pairs", "pure")
DEFAULT_PLAN_TEXT = "尽快胡一个平胡"
# The lead agent gets its tool when the time left for this decision is at
# least the limit of one lead request plus this many seconds. A call with the
# tool makes two requests, which share that time. In 46 real calls with the
# tool the two requests together took 2.8 s (median) and at most 4.2 s.
# Before 2026-11-29 the rule asked for twice the limit of one request; with
# that, 46% of the lead agent's decisions got no tool (decision D-30).
TOOL_EXTRA_S = 1.0
# The opening steps ask one agent only, and nobody waits for a second stage.
# So that one call may use the whole time of the decision, less this margin,
# instead of the limit of one ordinary call. In 80 real hands the exchange
# agent needed 5.5 s (median) and missed the 8 s limit in 8 of 84 calls: it
# reasons about twice as long as the other agents (2026-11-30).
OPENING_ROLES = ("exchange", "missing")
OPENING_MARGIN_S = 1.0


class DeciderError(Exception):
    """No agent gave a usable answer. The harness then plays the backup move.

    `detail` holds what each agent returned, for the decision log.
    """

    def __init__(self, message: str, detail: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.detail = detail


@dataclass
class AgentResult:
    """What one small agent returned, for the decision and for the log."""

    prompt: Prompt
    answer: AgentAnswer | None = None
    raw: str = ""
    error: str = ""
    attempts: int = 0
    ms: float = 0.0
    input_tokens: int = 0
    output_tokens: int = 0

    def log(self) -> dict[str, Any]:
        """Return the entry for the decision log."""
        entry: dict[str, Any] = {
            "role": self.prompt.role,
            "ok": self.answer is not None,
            "attempts": self.attempts,
            "ms": round(self.ms, 1),
            "input_tokens": self.input_tokens,
            "output_tokens": self.output_tokens,
            "raw": self.raw,
        }
        if self.answer:
            entry.update(
                ranking=self.answer.ranking,
                why=self.answer.why,
                confidence=self.answer.confidence,
            )
        if self.error:
            entry["error"] = self.error
        return entry


def under_threat(state: SeatState) -> bool:
    """Return True when the defense agent should be asked (section 6.1).

    Either an opponent who has not won has a pung or kong, or I have discarded
    four tiles. This rule does not use the internal danger scores.
    """
    game = state.game
    assert game is not None and state.me is not None
    if any(game["players"][seat]["melds"] for seat in active_opponents(state)):
        return True
    return len(discards_by(state, state.me)) >= THREAT_AFTER_DISCARDS


def pick_roles(state: SeatState, legal: LegalActions) -> list[str]:
    """Return the small agents to ask for this decision: one or two roles."""
    situation = legal.situation
    if situation in ("exchange", "missing"):
        return [situation]
    # A possible win is one question for one agent: win now, or wait?
    if any(action.kind == "win" for action in legal.actions):
        return ["win"]
    threat = ["defense"] if under_threat(state) else []
    if situation.startswith("claim"):
        return ["claim"] + threat
    return ["attack"] + threat


def rank_sum(first: list[str], second: list[str], order: list[str]) -> str:
    """Pick an action by adding up two rankings (section 7.4).

    A first place counts 1, second 2, third 3, and not ranked 4. The lowest
    total wins. On a tie the action that the first advisor ranked higher wins.
    """

    def place(ranking: list[str], choice: str) -> int:
        return ranking.index(choice) + 1 if choice in ranking else 4

    named = [choice for choice in order if choice in first or choice in second]
    return min(
        named,
        key=lambda c: (place(first, c) + place(second, c), place(first, c)),
    )


def checklist_notes(state: SeatState) -> list[OpponentNote]:
    """Write opponent notes by the two-line code checklist (section 6.6).

    Used when the observer agent is turned off or keeps failing.
    """
    game = state.game
    assert game is not None
    notes = []
    for seat in active_opponents(state):
        player = game["players"][seat]
        shown = [m["tile"] for m in player["melds"] if m.get("tile") is not None]
        suits = {suit(tile) for tile in shown}
        thrown = discards_by(state, seat)
        if len(suits) == 1 and len(shown) == len(player["melds"]):
            one = suits.pop()
            if not any(suit(tile) == one for tile in thrown):
                word = SUIT_WORDS[one]
                text = f"副露全是{word}，从没打过{word}，可能在做{word}清一色"
                notes.append(
                    OpponentNote(
                        seat, "flush", one, text, len(state.events), "checklist"
                    )
                )
        if len(player["melds"]) >= 2:
            text = "已经碰杠了两组以上，可能在做对对胡"
            notes.append(
                OpponentNote(
                    seat, "triplets", None, text, len(state.events), "checklist"
                )
            )
    return notes


def parse_notes(text: str, state: SeatState) -> list[OpponentNote]:
    """Check the observer agent's answer and return the notes to keep.

    The whole answer must be a JSON object with a `notes` list. A single note
    that breaks a rule is dropped; the others are kept.
    """
    try:
        data = json.loads(text)
    except (TypeError, ValueError) as error:
        raise InvalidAnswer(f"the answer is not JSON: {error}") from error
    if not isinstance(data, dict) or not isinstance(data.get("notes"), list):
        raise InvalidAnswer("`notes` must be a list")
    allowed = set(active_opponents(state))
    kept: list[OpponentNote] = []
    for item in data["notes"]:
        if not isinstance(item, dict):
            continue
        seat, kind, words = item.get("seat"), item.get("kind"), item.get("text")
        if seat not in allowed or kind not in NOTE_KINDS:
            continue
        if not isinstance(words, str) or not words.strip() or len(words) > NOTE_LENGTH:
            continue
        one = None
        if kind == "flush":
            if item.get("suit") not in SUIT_NAMES:
                continue
            one = SUIT_NAMES.index(item["suit"])
        # At most two notes about the hand, and one about being ready or not.
        about_ready = kind in READY_KINDS
        same = sum(
            1
            for note in kept
            if note.seat == seat and (note.kind in READY_KINDS) == about_ready
        )
        if same >= (1 if about_ready else NOTES_PER_OPPONENT):
            continue
        kept.append(OpponentNote(seat, kind, one, words, len(state.events), "observer"))
    return kept


def parse_plan(data: Any, since: int, reviews: int = 0) -> Plan | None:
    """Read a plan from the planning agent's answer; None if it is unusable."""
    if not isinstance(data, dict):
        return None
    target, words = data.get("target"), data.get("text")
    if target not in PLAN_TARGETS or not isinstance(words, str) or not words.strip():
        return None
    one = None
    if target == "pure":
        if data.get("suit") not in SUIT_NAMES:
            return None
        one = SUIT_NAMES.index(data["suit"])
    return Plan(words[:PLAN_LENGTH], target, one, since, reviews)


def fixed_action(state: SeatState, legal: LegalActions) -> tuple[str, str] | None:
    """Return the action that a fixed rule dictates, with the reason; else None.

    One step is left to the code (decisions D-21 and D-29): on my turn, while
    I hold tiles of the missing suit, discard one of them. They can never be
    part of a win, and every player clears them first.

    Two steps that the code used to play are the agents' decisions again
    (owner decision after talking to the team, 2026-11-29; decision D-29):
    the choice of the missing suit, and whether to take a self-drawn win. The
    team wants the agents, not rules in code, to make the decisions.

    When several tiles fit the rule, the one that the baseline bot L1 would
    throw is taken (decision D-39): the ranking by tile efficiency only. The
    full ranking was used before. It threw the tile that is safest for the
    others first and kept the more dangerous ones for later.
    """
    player = my_player(state)
    if legal.situation.startswith("discard") and player["missing"] is not None:
        dead = {
            action.id
            for action in legal.actions
            if action.kind == "discard" and suit(action.tile) == player["missing"]
        }
        if dead:
            for item in rank_actions(state, legal, efficiency_only=True):
                if item.action.id in dead:
                    return item.action.id, "rule: discard the missing suit first"
    return None


def _steps_after(state: SeatState, legal: LegalActions) -> dict[str, int]:
    """Return the shanten number after each discard, pung or kong, by action id."""
    if legal.situation.startswith("discard"):
        report = {entry["tile"]: entry for entry in discard_report(state)}
        return {
            action.id: report[action.tile]["shanten_after"]
            for action in legal.actions
            if action.kind == "discard"
        }
    if legal.situation == "claim.discard":
        report = claim_report(state)
        names = {"pass": "now", "pung": "pung", "kong.exposed": "kong"}
        return {
            action.id: report[names[action.kind]]
            for action in legal.actions
            if action.kind in names and report[names[action.kind]] is not None
        }
    return {}


def _live_after(state: SeatState, legal: LegalActions) -> dict[str, int]:
    """Return, for each discard, the unseen tiles that would then help, by action id."""
    if not legal.situation.startswith("discard"):
        return {}
    report = {entry["tile"]: entry for entry in discard_report(state)}
    live = {}
    for action in legal.actions:
        if action.kind == "discard":
            entry = report[action.tile]
            if entry["shanten_after"] == 0:
                live[action.id] = sum(wait["unseen"] for wait in entry["waits"])
            else:
                live[action.id] = entry["needed_total"]
    return live


class LLMDecider:
    """Decides with the LLM agents. One object serves one seat."""

    source = "llm"
    name = "LLM"

    def __init__(
        self,
        client: LLMClient,
        call_timeout_s: float = 3.0,
        decision_budget_s: float = 10.0,
        environment: bool = True,
        observer: bool = True,
        fixed_rules: bool = True,
        planner: bool = True,
        strong_client: LLMClient | None = None,
        strong_timeout_s: float | None = None,
        lead_tool: bool = False,
    ) -> None:
        self.client = client
        # True: the lead agent may call the tool `win_chance` before it
        # answers, and the estimates are written to the decision log.
        self.lead_tool = lead_tool
        # A stronger model for the lead agent and the win-or-wait decision.
        # Without one, the ordinary client does everything.
        self.strong_client = strong_client or client
        self.strong_timeout_s = strong_timeout_s or call_timeout_s
        # True: the code plays the steps that have a fixed rule (see
        # `fixed_action`). False: the LLM is asked for those too.
        self.fixed_rules = fixed_rules
        # True: the planning agent chooses the direction of the hand when play
        # begins. False: the code's default plan stays until a review.
        self.planner = planner
        self.call_timeout_s = call_timeout_s
        self.decision_budget_s = decision_budget_s
        self.environment = environment
        self.observer = observer
        # Memory of one hand; cleared when a new hand starts.
        self._hand: str | None = None
        self._tasks: set[asyncio.Task] = set()
        self._observing = False
        self._observe_again = False
        self._observed_at = 0
        self._observer_failures = 0
        self._reviewing = False
        self._reviewed_at = 0
        self._review_round = -ROUNDS_BETWEEN_REVIEWS
        self._lights: set[str] = set()
        self._logged_key: str | None = None
        # Counters over the whole life of the decider, for reports.
        self.calls = 0
        self.observations = 0
        self.reviews = 0

    def fixed_action(
        self, state: SeatState, legal: LegalActions
    ) -> tuple[str, str] | None:
        """Called by the harness before the agents: a fixed rule, if one applies."""
        return fixed_action(state, legal) if self.fixed_rules else None

    # --- The decision --------------------------------------------------------

    async def decide(self, state: SeatState, legal: LegalActions) -> Choice:
        """Ask the agents and return the chosen action (see the module text)."""
        started = time.monotonic()
        roles = self._roles(state, legal)
        steps = self._plan_steps(state)
        after = _steps_after(state, legal)
        prompts = []
        for role in roles:
            only = None
            if role == "defense" and legal.situation.startswith("discard") and after:
                # The defense agent chooses the safest move among those that
                # do not set the hand back. It guards; it does not break up
                # the hand (decision D-23).
                best = min(after.values())
                only = [a.id for a in legal.actions if after.get(a.id, best) == best]
            prompts.append(
                build_agent_prompt(state, legal, role, steps, self.environment, only)
            )
        results = await asyncio.gather(
            *(self._ask_agent(prompt, started) for prompt in prompts)
        )
        detail: dict[str, Any] = {
            "prompt_version": PROMPT_VERSION,
            "agents": [result.log() for result in results],
            # For the evaluation only, never for a prompt: how far from ready
            # each action leaves the hand. It shows afterwards whether the
            # agents chose a move that set the hand back.
            "steps": after,
            # The plan the agents were shown, to see later which directions
            # were chosen and whether pungs followed them.
            "plan": None
            if state.plan is None
            else {
                "text": state.plan.text,
                "target": state.plan.target,
                "suit": state.plan.suit,
                "reviews": state.plan.reviews,
            },
            # Also for the evaluation only: after each discard, how many
            # unseen tiles would win (when ready) or bring the hand closer.
            "live": _live_after(state, legal),
        }
        valid = [result for result in results if result.answer]
        if not valid:
            errors = "; ".join(f"{r.prompt.role}: {r.error}" for r in results)
            raise DeciderError(f"no agent gave a valid answer ({errors})", detail)

        first = valid[0].answer
        assert first is not None
        if len(valid) == 1:
            detail["decided_by"] = "single"
            choice = first.ranking[0]
        else:
            second = valid[1].answer
            assert second is not None
            if first.ranking[0] == second.ranking[0]:
                detail["decided_by"] = "agree"
                choice = first.ranking[0]
            else:
                choice = await self._ask_lead(
                    state, legal, valid, steps, started, detail
                )

        if roles == ["missing"]:
            self._write_first_plan(state, valid[0].raw)
        return Choice(choice, detail)

    def _roles(self, state: SeatState, legal: LegalActions) -> list[str]:
        """Return the small agents to ask. A variant for the evaluation may
        leave one out (see `variants.py`)."""
        return pick_roles(state, legal)

    async def _ask_agent(self, prompt: Prompt, started: float) -> AgentResult:
        """Ask one small agent. An invalid answer may be repaired once."""
        result = AgentResult(prompt)
        user = prompt.user
        strong = prompt.role in STRONG_ROLES
        client = self.strong_client if strong else self.client
        timeout_s = self.strong_timeout_s if strong else self.call_timeout_s
        for _ in range(2):
            result.attempts += 1
            self.calls += 1
            left = self.decision_budget_s - (time.monotonic() - started)
            limit = timeout_s
            if prompt.role in OPENING_ROLES:
                # Never less than an ordinary call gets.
                limit = max(timeout_s, left - OPENING_MARGIN_S)
            elif result.attempts > 1:
                limit = min(timeout_s, max(1.0, left - 0.5))
            try:
                reply = await client.complete(prompt.system, user, limit)
            except LLMError as error:
                result.error = str(error)
                # Retry once on transient API/network failures when enough
                # decision budget remains; never retry timeouts or budget stops.
                left = self.decision_budget_s - (time.monotonic() - started)
                if (
                    result.attempts < 2
                    and result.error.startswith("API call failed:")
                    and left >= 4.0
                ):
                    continue
                return result
            result.raw = reply.text
            result.ms += reply.ms
            result.input_tokens += reply.input_tokens
            result.output_tokens += reply.output_tokens
            try:
                result.answer = parse_agent_answer(reply.text, prompt.ids)
                result.error = ""
                return result
            except InvalidAnswer as error:
                result.error = str(error)
            # Repair only while one more call still fits into the target time.
            left = self.decision_budget_s - (time.monotonic() - started)
            if left < timeout_s:
                break
            user = (
                prompt.user
                + f"\n\n【修复】你上一次的回答不能用：{result.error}。"
                + "请重新回答，只返回符合格式的 JSON。"
            )
        return result

    async def _ask_lead(
        self,
        state: SeatState,
        legal: LegalActions,
        valid: list[AgentResult],
        steps: int | None,
        started: float,
        detail: dict[str, Any],
    ) -> str:
        """Let the lead agent choose between two advisors; else add up the ranks."""
        advisors = [
            (result.prompt, result.answer.ranking, result.answer.why)  # type: ignore[union-attr]
            for result in valid
        ]
        order = [action.id for action in legal.actions]
        fallback = rank_sum(advisors[0][1], advisors[1][1], order)
        left = self.decision_budget_s - (time.monotonic() - started)
        if left < self.strong_timeout_s:
            detail.update(decided_by="rank_sum", lead={"error": "no time left"})
            return fallback
        # The tool needs time for a second request. Without that time the
        # lead agent answers as before, without the tool.
        offered = self.lead_tool and left >= self.strong_timeout_s + TOOL_EXTRA_S
        prompt = build_lead_prompt(
            state, legal, advisors, steps, self.environment, tool=offered
        )
        estimate: asyncio.Task[dict[str, Chance]] | None = None
        tool = None
        asked: list[list[str]] = []
        if self.lead_tool:
            # Start the simulation now, in a worker thread, so that the
            # numbers are ready when the model asks. They are also logged
            # when it does not ask, to see later what the tool would have said.
            named = [action for action in legal.actions if action.id in prompt.ids]
            job = chance_job(state, named)
            estimate = asyncio.create_task(asyncio.to_thread(simulate, job))
            self._tasks.add(estimate)
            estimate.add_done_callback(self._tasks.discard)
        if offered and estimate is not None:
            labels = {action.id: action.label for action in legal.actions}

            async def run(arguments: dict[str, Any]) -> str:
                """Answer one call of `win_chance` from the finished simulation."""
                chances = await estimate
                wanted = arguments.get("ids")
                ids = [
                    c for c in prompt.ids if isinstance(wanted, list) and c in wanted
                ]
                # No usable id: answer for every candidate.
                ids = ids or prompt.ids
                asked.append(ids)
                return win_chance_text(
                    {name: chance.percent() for name, chance in chances.items()},
                    labels,
                    ids,
                    next(iter(chances.values())).trials if chances else 0,
                )

            tool = Tool(
                WIN_CHANCE_TOOL_NAME,
                WIN_CHANCE_TOOL_DESCRIPTION,
                WIN_CHANCE_TOOL_PARAMETERS,
                run,
            )

        self.calls += 1
        reply = None
        error: Exception | None = None
        try:
            if tool is None:
                reply = await self.strong_client.complete(
                    prompt.system, prompt.user, self.strong_timeout_s
                )
            else:
                # Both requests together must end inside this decision's time.
                total = self.decision_budget_s - (time.monotonic() - started)
                reply = await self.strong_client.complete(
                    prompt.system,
                    prompt.user,
                    self.strong_timeout_s,
                    tool,
                    min(total, 2 * self.strong_timeout_s),
                )
            answer = parse_lead_answer(reply.text, prompt.ids)
        except (LLMError, InvalidAnswer) as problem:
            error = problem
        if estimate is not None:
            # For the evaluation only: the estimate for every candidate, as
            # [chance to win, part won by my own draw] in percent.
            chances = await estimate
            detail["chances"] = {
                name: list(chance.percent()) for name, chance in chances.items()
            }
        used = {"offered": offered, "asked": asked[0] if asked else None}
        if error is not None:
            lead: dict[str, Any] = {"error": str(error)}
            if self.lead_tool:
                lead["tool"] = used
            detail.update(decided_by="rank_sum", lead=lead)
            return fallback
        assert reply is not None
        lead = {
            "choice": answer.choice,
            "why": answer.why,
            "confidence": answer.confidence,
            "ms": round(reply.ms, 1),
            "input_tokens": reply.input_tokens,
            "output_tokens": reply.output_tokens,
            "requests": reply.requests,
            "raw": reply.text,
            # Whose first choice the lead agent took, if either.
            "followed": [
                result.prompt.role
                for result in valid
                if result.answer and result.answer.ranking[0] == answer.choice
            ],
        }
        if self.lead_tool:
            lead["tool"] = used
        detail.update(decided_by="lead", lead=lead)
        return answer.choice

    # --- My plan --------------------------------------------------------------

    def _plan_steps(self, state: SeatState) -> int | None:
        """Return the steps to ready along my plan, for the prompt line."""
        game = state.game
        if (
            state.plan is None
            or game is None
            or game["phase"] not in ("discard", "claim")
        ):
            return None
        return plan_check(state, self._reviewed_at)["steps"]

    def _write_first_plan(self, state: SeatState, raw: str) -> None:
        """Store the plan that came with the choice of missing suit."""
        try:
            data = json.loads(raw).get("plan")
        except (ValueError, AttributeError):
            data = None
        plan = parse_plan(data, len(state.events))
        state.plan = plan or Plan(
            DEFAULT_PLAN_TEXT, "ordinary", None, len(state.events), 0
        )

    # --- Work beside the decisions -------------------------------------------

    def on_snapshot(self, state: SeatState, events: list[dict[str, Any]]) -> None:
        """Called by the harness for every snapshot, after the state is updated.

        Starts the background work when it is due. Nothing here is waited for.
        """
        game = state.game
        if game is None:
            self._cancel_tasks()
            self._hand = None
            return
        hand = game["key"].rsplit("/", 1)[0]
        if hand != self._hand or any(e["type"] == "redeal" for e in events):
            self._start_hand(hand)
        if game["phase"] not in ("discard", "claim"):
            return
        player = my_player(state)
        if player.get("win"):
            return
        me = state.me

        # A plan must exist once play begins. The code writes a default one at
        # once; the planning agent then chooses the direction of the hand in
        # the background (decision D-24).
        if state.plan is None:
            state.plan = Plan(DEFAULT_PLAN_TEXT, "ordinary", None, len(state.events), 0)
            if self.planner and not self._reviewing:
                start = plan_check(state, 0)
                start["lights"] = ["start"]
                self._reviewing = True
                self._spawn(self._review(state, hand, start, first=True))

        # Remember my shanten number at each of my turns (for 【环境】).
        if "discard" in game["options"] and game["key"] != self._logged_key:
            self._logged_key = game["key"]
            counts = count_tiles(player["hand"])
            shanten = distance(counts, len(player["melds"]), player["missing"]) - 1
            state.shanten_log.append(shanten)

        # The observer: once a round (after my own discard), and at once when
        # anyone pungs, kongs or wins.
        melded = ("pung", "kong", "addedKong", "concealedKong", "win")
        due = any(
            event["type"] in melded
            or (event["type"] == "discard" and event.get("seat") == me)
            for event in events
        )
        if due:
            if not self.observer or self._observer_failures >= OBSERVER_FAILURES:
                state.notes = checklist_notes(state)
            elif self._observing:
                self._observe_again = True
            else:
                self._spawn(self._observe(state, hand))

        # The plan: review it when a red light has just come on.
        if events and not self._reviewing:
            check = plan_check(state, self._reviewed_at)
            lights = set(check["lights"])
            fresh = lights - self._lights
            self._lights = lights
            my_round = len(discards_by(state, me)) if me is not None else 0
            if fresh and my_round - self._review_round >= ROUNDS_BETWEEN_REVIEWS:
                self._review_round = my_round
                self._spawn(self._review(state, hand, check))

    def _start_hand(self, hand: str) -> None:
        """Forget everything that belonged to the previous hand."""
        self._cancel_tasks()
        self._hand = hand
        self._observing = self._observe_again = self._reviewing = False
        self._observed_at = self._reviewed_at = 0
        self._observer_failures = 0
        self._review_round = -ROUNDS_BETWEEN_REVIEWS
        self._lights = set()
        self._logged_key = None

    def _spawn(self, work: Any) -> None:
        """Start background work and keep a reference until it is done."""
        task = asyncio.ensure_future(work)
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    def _cancel_tasks(self) -> None:
        for task in list(self._tasks):
            task.cancel()

    async def wait_for_background(self) -> None:
        """Wait until the observer and the plan review are idle. For tests."""
        while self._tasks:
            await asyncio.gather(*list(self._tasks), return_exceptions=True)

    async def _observe(self, state: SeatState, hand: str) -> None:
        """Run the observer agent once and replace the opponent notes."""
        self._observing = True
        try:
            prompt = build_observer_prompt(state, self._observed_at)
            seen_until = len(state.events)
            self.calls += 1
            self.observations += 1
            try:
                reply = await self.client.complete(
                    prompt.system, prompt.user, self.call_timeout_s
                )
                notes = parse_notes(reply.text, state)
            except (LLMError, InvalidAnswer):
                # Keep the old notes. After repeated failures the checklist
                # takes over (see `on_snapshot`).
                self._observer_failures += 1
                return
            self._observer_failures = 0
            # The hand may have ended while the observer was thinking.
            if self._hand != hand or state.game is None:
                return
            self._observed_at = seen_until
            state.notes = notes
            state.clean_notes()
        finally:
            self._observing = False
        if self._observe_again and self._hand == hand and state.game is not None:
            self._observe_again = False
            self._spawn(self._observe(state, hand))

    async def _review(
        self, state: SeatState, hand: str, check: dict[str, Any], first: bool = False
    ) -> None:
        """Let the planning agent choose or review my plan.

        `first` is the choice at the start of play. A failure keeps the old
        plan. The stronger model answers: there are few of these calls, and
        every later decision follows the plan.
        """
        self._reviewing = True
        try:
            old = state.plan
            if old is None:
                return
            prompt = build_review_prompt(state, check, self.environment)
            self.calls += 1
            self.reviews += 1
            try:
                reply = await self.strong_client.complete(
                    prompt.system, prompt.user, self.strong_timeout_s
                )
                data = json.loads(reply.text)
                choice, words = data.get("choice"), data.get("text")
            except (LLMError, ValueError, AttributeError):
                return
            if choice not in prompt.directions or not isinstance(words, str):
                return
            if self._hand != hand or state.game is None or not words.strip():
                return
            target, one = prompt.directions[choice]
            self._reviewed_at = len(state.events)
            reviews = 0 if first else old.reviews + 1
            state.plan = Plan(
                words[:PLAN_LENGTH], target, one, len(state.events), reviews
            )
        finally:
            self._reviewing = False
