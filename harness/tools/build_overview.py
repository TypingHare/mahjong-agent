"""Build the harness overview page: `docs/harness-overview.html`.

Run this after every change to the prompts, the agents, the fixed rules or the
settings, and publish the page again:

    uv run python tools/build_overview.py

The page is a picture of the harness as it is now. Almost everything on it is
read from the code, so it cannot drift from what the harness really does:

- the system prompts and the reminders, from `mahjong_harness/prompts.py`;
- one example prompt for each kind of call, built from a fixed position;
- the limits and switches, from the constants in the code;
- the models and budgets, from `.env` (the API key is never read out);
- the decision list, from `docs/decisions.zh.md`;
- the measured results and open problems, from `docs/harness-status.json`,
- the diagnosis of the decision logs, from `docs/harness-diagnosis.json`,
  which is edited by hand after every real run.

The command writes two pages: the Chinese page and its English translation,
`docs/harness-overview.en.html`. The English text of every string is kept in
`docs/harness-overview.en.json` (see `Translator`). A string that has no
English text yet is shown in Chinese, and the command says how many there are.

The settings are read from `.env` in this folder. To read them from another
file, for example when this checkout has no `.env`:

    uv run python tools/build_overview.py --env ../other/.env
"""

from __future__ import annotations

import argparse
import hashlib
import html
import json
import re
import sys
from datetime import datetime
from pathlib import Path

_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_ROOT))

from dotenv import dotenv_values  # noqa: E402

from mahjong_harness import agents, analysis, chat, prompts, run_control, validator  # noqa: E402
from mahjong_harness.actions import legal_actions  # noqa: E402
from mahjong_harness.chance import RIVAL_DISCARDS, TRIALS, win_chances  # noqa: E402
from mahjong_harness.state import ACCEPTED_RULES_VERSIONS, OpponentNote, Plan  # noqa: E402
from mahjong_harness.tools import plan_check  # noqa: E402
from tests.test_state_actions import READY, make_game, my_turn, state_for  # noqa: E402

try:  # The fleet came with pull request #12; an older checkout has none.
    from mahjong_harness import fleet  # noqa: E402
except ImportError:
    fleet = None

OUTPUT = _ROOT / "docs" / "harness-overview.html"
OUTPUT_EN = _ROOT / "docs" / "harness-overview.en.html"
# The English text of every Chinese string on the page (see `Translator`).
TRANSLATIONS = _ROOT / "docs" / "harness-overview.en.json"

# Chinese characters and Chinese punctuation.
_CHINESE = re.compile(r"[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]")

# Strings that differ only in their numbers are translated by pattern, so a
# new measurement does not need a new entry in the translation file.
NUMBER_PATTERNS = [
    (re.compile(r"^(\d+)/(\d+)（(\d+)%）$"), r"\1/\2 (\3%)"),
    (re.compile(r"^(\d+) 比 (\d+)$"), r"\1 to \2"),
    (
        re.compile(r"^(\d+) 次，(-?\d+) 分（(\d+) 局）$"),
        r"\1 times, \2 points (\3 hands)",
    ),
]


class Translator:
    """Turn the page's Chinese strings into English, for the English page.

    The harness works in Chinese: the documents, the status file and the
    prompts the model reads are Chinese. The English page is a translation of
    the Chinese page, string by string. `docs/harness-overview.en.json` holds
    one entry for each string: the Chinese text (`zh`) and its English text
    (`en`). The key is a hash of the Chinese text. When the Chinese changes,
    the old entry no longer matches: the string is shown in Chinese and
    `main()` reports it, so a stale translation is never shown.

    While `on` is False (the Chinese page) a call returns its text unchanged.
    """

    def __init__(self) -> None:
        self.on = False
        self.saved: dict[str, dict[str, str]] = {}
        if TRANSLATIONS.exists():
            self.saved = json.loads(TRANSLATIONS.read_text(encoding="utf-8"))
        # The strings of this build, in the order of the page.
        self.used: dict[str, dict[str, str]] = {}

    def __call__(self, text: str) -> str:
        if not self.on or not _CHINESE.search(text):
            return text
        if "\n" in text:
            # A prompt is translated line by line: prompts share many lines,
            # and a changed prompt then needs only its changed lines again.
            return "\n".join(self._line(line) for line in text.split("\n"))
        return self._line(text)

    def _line(self, line: str) -> str:
        """Translate one line and keep the spaces it is indented with."""
        text = line.strip()
        if not _CHINESE.search(text):
            return line
        indent = line[: len(line) - len(line.lstrip())]
        return indent + self._one(text)

    def _one(self, text: str) -> str:
        """Return the English text of one string, or the string itself."""
        for pattern, english in NUMBER_PATTERNS:
            if pattern.match(text):
                return pattern.sub(english, text)
        key = hashlib.sha1(text.encode("utf-8")).hexdigest()[:12]
        english = (self.saved.get(key) or {}).get("en", "")
        self.used[key] = {"zh": text, "en": english}
        return english or text

    def missing(self) -> int:
        """Return how many strings of this build have no English text."""
        return sum(1 for entry in self.used.values() if not entry["en"])

    def save(self) -> None:
        """Write the strings of this build back, with an empty `en` for new ones."""
        text = json.dumps(self.used, ensure_ascii=False, indent=2)
        TRANSLATIONS.write_text(text + "\n", encoding="utf-8")


# Every Chinese string on the page goes through `tr` (most of them inside `esc`).
tr = Translator()


def esc(text: object) -> str:
    """Translate text when the English page is built, then escape it for HTML."""
    return html.escape(tr(str(text)))


# --- Data read from the project ----------------------------------------------


def settings(path: Path | None = None) -> dict[str, str]:
    """Return the settings from `.env` (or the example), without the API key."""
    path = path or _ROOT / ".env"
    values = dotenv_values(path if path.exists() else _ROOT / ".env.example")
    return {k: v or "" for k, v in values.items() if k != "OPENAI_API_KEY"}


def decisions() -> list[tuple[str, str, str]]:
    """Return (number, title, status) for each row of the decision index."""
    text = (_ROOT / "docs" / "decisions.zh.md").read_text(encoding="utf-8")
    rows = re.findall(r"^\| (D-\d+) \| (.+?) \| (.+?) \|$", text, flags=re.M)
    return [(n, t.strip(), s.strip()) for n, t, s in rows]


# How the lead agent's tool works, in plain words, for the page.
TOOL_METHOD = f"""1. 把我看不见的牌随机排成剩下的牌墙，排 {TRIALS} 次。
2. 每次让一个简单的牌手把我的牌打到牌墙摸完：
   离听牌最近的打法优先，其次留进张最多的。
3. 听牌以后，别人摸到我要的牌：
   那张牌是他的缺门就一定打出来，否则按 {RIVAL_DISCARDS:.0%} 打出来。
   这个 {RIVAL_DISCARDS:.0%} 是假设，不是量出来的。
4. 数一数 {TRIALS} 次里胡了几次，其中自摸几次。

没有算进去的：别人先胡、别人从手里打出的牌、
我之后的碰和杠。所以它是估计，只用来比较候选。

花费：用了工具的那一步要问模型两次，
整份提示词发两遍。对局里实测约是原来的 1.7 倍，多用约 0.8 秒。"""


def example_prompts() -> dict[str, str]:
    """Build one real prompt for each kind of call, from fixed positions."""
    plan = Plan("尽快胡一个平胡", "ordinary", None, 0, 0)
    note = OpponentNote(
        2, "triplets", None, "已经碰了一组，可能在做对对胡", 1, "observer"
    )

    turn = my_turn(READY[:12] + [16, 17], ["discard"], drawn=17)
    turn["players"][2]["melds"] = [{"size": 3, "tile": 3, "from": 1}]
    turn["players"][3]["river"] = [0, 1, 20, 21, 22]
    state = state_for(turn)
    state.plan, state.notes = plan, [note]
    legal = legal_actions(state)
    attack = prompts.build_agent_prompt(state, legal, "attack", 0)
    defense = prompts.build_agent_prompt(
        state, legal, "defense", 0, only=["a12", "a13"]
    )
    lead = prompts.build_lead_prompt(
        state,
        legal,
        [
            (attack, ["a12", "a13", "a0"], "听九条，还有 3 张"),
            (defense, ["a13", "a12"], "九条外面出现得多，更安全"),
        ],
        0,
    )

    claim = make_game(phase="claim", claim=13, claimKind="discard")
    claim["options"] = ["win", "pass"]
    claim["players"][3]["river"] = [0, 1, 20, 21, 22]
    win_state = state_for(claim)
    win_state.plan = plan
    win = prompts.build_agent_prompt(win_state, legal_actions(win_state), "win", 0)

    pung = make_game(phase="claim", claim=16, claimKind="discard")
    pung["options"] = ["pung", "pass"]
    pung["players"][0]["hand"] = [0, 0, 3, 3, 6, 6, 9, 9, 12, 12, 16, 16, 17]
    pung_state = state_for(pung)
    pung_state.plan = Plan("做对对胡，做不成就退到平胡", "triplets", None, 0, 0)
    claim_prompt = prompts.build_agent_prompt(
        pung_state, legal_actions(pung_state), "claim", 3
    )

    exchange = make_game(phase="exchange", key="hand-1/0", options=["exchange"])
    exchange["players"][0]["hand"] = [0, 1, 2, 6, 8, 10, 10, 13, 14, 16, 20, 21, 26]
    for player in exchange["players"]:
        player["missing"] = None
    exchange_state = state_for(exchange)
    exchange_prompt = prompts.build_agent_prompt(
        exchange_state, legal_actions(exchange_state), "exchange"
    )

    missing = make_game(phase="missing", key="hand-1/4", options=["missing"])
    missing["players"][0]["hand"] = [0, 1, 2, 3, 4, 9, 12, 14, 17, 18, 19, 20, 21]
    for player in missing["players"]:
        player["missing"] = None
    missing_state = state_for(missing)
    missing_prompt = prompts.build_agent_prompt(
        missing_state, legal_actions(missing_state), "missing"
    )

    # What the lead agent's tool answers for the same position.
    named = [action for action in legal.actions if action.id in lead.ids]
    chances = win_chances(state, named)
    tool = prompts.win_chance_text(
        {name: chance.percent() for name, chance in chances.items()},
        {action.id: action.label for action in legal.actions},
        lead.ids,
        next(iter(chances.values())).trials,
    )

    start = plan_check(state, 0)
    start["lights"] = ["start"]
    review = prompts.build_review_prompt(state, start)
    observer = prompts.build_observer_prompt(state, since=0)
    return {
        "exchange": exchange_prompt.user,
        "missing": missing_prompt.user,
        "attack": attack.user,
        "defense": defense.user,
        "lead": lead.user,
        "tool": tool,
        "win": win.user,
        "claim": claim_prompt.user,
        "planner": review.user,
        "observer": observer.user,
    }


def kong_section() -> str:
    """Return the section on the kong comparison of prompt version h3.9.

    The section is left out when this checkout's prompts do not have it yet.
    """
    if not hasattr(prompts, "_kong_comparison"):
        return ""
    game = make_game(phase="claim", claim=16, claimKind="discard")
    game["options"] = ["pung", "kong", "pass"]
    game["players"][0]["hand"] = [0, 0, 3, 3, 6, 6, 9, 9, 12, 16, 16, 16, 17]
    state = state_for(game)
    state.plan = Plan("做对对胡，做不成就退到平胡", "triplets", None, 0, 0)
    example = prompts.build_agent_prompt(state, legal_actions(state), "claim", 3)
    return f"""<section>
  <h2>{tr("杠还是不杠（提示词 h3.9）")}</h2>
  <p class="lead">{tr("Vincent 在 PR #12 里加的（2026-12-03 合并）。候选里有杠时，进攻、碰杠和胡牌顾问的提示词多一段【杠与不杠】：每个候选之后离听牌几步、有效张数、七对的路线、这一步的杠收入，以及流局没听牌时要退回多少分。")}</p>
  <details open><summary>{tr("一次调用的例子：别人打出我有三张的牌（由代码按固定牌局生成）")}</summary><pre>{esc(example.user)}</pre></details>
</section>
"""


# What each kind of fleet worker does, from `fleet-workers.zh.md`.
FLEET_WORKERS = {
    "local": "不用密钥，不调用模型：用团队的手牌进度和危险度排序。用于离线验收。",
    "team": "团队的配置 B：一个完整的决策 agent，一次调用；模型和价格读 .env；没有后台的观察调用。",
    "claude": "受限的 Claude Code 子进程，模型固定为 claude-haiku-4-5-20251001；关闭工具、MCP 和会话保留；每次尝试只放行一个请求。",
}


def fleet_section() -> str:
    """Return the section on the fleet, or nothing when this checkout has none."""
    if fleet is None:
        return ""
    rows = [
        [
            f"<code>{esc(name)}</code>",
            esc(f"{len(workers)} 个") + f" <code>{esc(workers[0])}</code>",
            esc(FLEET_WORKERS.get(workers[0], "")),
        ]
        for name, workers in fleet.MODES.items()
    ]
    return f"""<section>
  <h2>{tr("Fleet：把决定交给隔离的工作进程")}</h2>
  <p class="lead">{tr("Vincent 在 PR #12 里加的另一种跑座位的方式（2026-12-03 合并）。这样的座位不走上面的流水线：控制器把每个决定发给一到两个独立的工作进程，每个进程只拿到这个座位看得见的信息，返回全部合法动作的一份排序。汇合时代码复核；有两个进程时把名次相加，名次最小的动作发出。它有自己的持久队列、每次尝试的预算上限和操作员命令。")}</p>
  {table(["--decider 的名字", "工作进程", "这种进程怎么决定"], rows)}
  <p class="lead">{tr("本页其余的提示词、实测结果和诊断都属于上面那条流水线，不是 fleet 的。这一节按代码和 harness/fleet-workers.zh.md 写成，生成本页时没有运行 fleet。")}</p>
</section>
"""


def agent_cards(env: dict[str, str]) -> list[dict[str, str]]:
    """Describe every agent: when it is asked, which model answers, its prompts."""
    cheap = env.get("MODEL") or "（未设置）"
    strong = env.get("LEAD_MODEL") or "（未设置）"
    examples = example_prompts()
    seat = 0
    lead_tool = env.get("LEAD_TOOL") == "1"

    def model(role: str) -> tuple[str, str]:
        is_strong = role in agents.STRONG_ROLES or role in ("lead", "planner")
        return (strong, "strong") if is_strong else (cheap, "cheap")

    table = [
        (
            "exchange",
            "规划 agent：换三张",
            "开局换三张时",
            prompts.agent_system_prompt("exchange", seat),
        ),
        (
            "missing",
            "规划 agent：定缺",
            "开局定缺时。它同时写下这手牌的计划（D-29）",
            prompts.agent_system_prompt("missing", seat),
        ),
        (
            "attack",
            "进攻顾问",
            "我的回合，没有缺门牌要清，也不能胡",
            prompts.agent_system_prompt("attack", seat),
        ),
        (
            "defense",
            "防守顾问",
            f"有对手碰杠过，或我已经弃了 {agents.THREAT_AFTER_DISCARDS} 张以上。"
            "它只在不让手牌离听牌更远的打法里选。",
            prompts.agent_system_prompt("defense", seat),
        ),
        (
            "claim",
            "碰杠顾问",
            "别人打出我能碰或杠的牌",
            prompts.agent_system_prompt("claim", seat),
        ),
        (
            "win",
            "胡牌顾问",
            "候选里有“胡”。只问它一个，不叫防守顾问和主 agent。",
            prompts.agent_system_prompt("win", seat),
        ),
        (
            "lead",
            "主 agent",
            "两位顾问的首选不同时。"
            + ("回答之前可以调用一次工具 win_chance。" if lead_tool else ""),
            prompts.lead_system_prompt(seat, tool=lead_tool),
        ),
        (
            "planner",
            "规划 agent：定方向和复查",
            f"行牌一开始定方向；之后亮红灯时复查，两次之间至少隔 {agents.ROUNDS_BETWEEN_REVIEWS} 巡。在后台运行，不等它。",
            prompts.review_system_prompt(seat),
        ),
        (
            "observer",
            "观察 agent",
            "我每次弃牌之后；有人碰、杠、胡时再一次。在后台运行，不等它。"
            f"连续失败 {agents.OBSERVER_FAILURES} 次后，这一局改用代码的两行检查表。",
            prompts.observer_system_prompt(seat),
        ),
    ]
    cards = []
    for key, name, when, system in table:
        model_name, tier = model(key)
        question = prompts.ROLES[key][1] if key in prompts.ROLES else ""
        if key == "lead":
            question = "两位顾问的首选不同。这一步怎么打？"
        elif key == "planner":
            question = "这手牌往哪个方向做？坚持原计划，还是改？"
        elif key == "observer":
            question = "每个没胡的对手像在做什么？听牌了没有？"
        cards.append(
            {
                "name": name,
                "when": when,
                "question": question,
                "model": model_name,
                "tier": tier,
                "system": system,
                "example": examples[key],
            }
        )
    return cards


# --- The diagrams -------------------------------------------------------------

_FILLS = {
    "code": "var(--surface)",
    "cheap": "var(--cheap-bg)",
    "strong": "var(--strong-bg)",
}

# The arrowhead that both diagrams use. Each SVG carries its own copy.
_TIP = (
    '<defs><marker id="{name}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" '
    'markerHeight="7" orient="auto-start-reverse">'
    '<path d="M0 0 L10 5 L0 10 z" fill="currentColor"/></marker></defs>'
)


def _box(x: int, y: int, w: int, title: str, sub: str = "", tier: str = "code") -> str:
    """Return one box of a diagram: a title and, under it, one smaller line."""
    text_y = y + (22 if sub else 31)
    out = (
        f'<rect x="{x}" y="{y}" width="{w}" height="52" rx="6" '
        f'style="fill:{_FILLS[tier]}" stroke="currentColor" stroke-width="1.2"/>'
        f'<text x="{x + w / 2}" y="{text_y}" text-anchor="middle" font-size="13.5" '
        f'font-weight="600" fill="currentColor">{esc(title)}</text>'
    )
    if sub:
        out += (
            f'<text x="{x + w / 2}" y="{y + 40}" text-anchor="middle" font-size="11" '
            f'fill="currentColor" opacity="0.75">{esc(sub)}</text>'
        )
    return out


def _arrow(
    path: str,
    label: str,
    lx: int,
    ly: int,
    anchor: str = "start",
    tip: str = "tip",
    both: bool = False,
) -> str:
    """Return one arrow with its label. `both` puts a head on each end."""
    back = f' marker-start="url(#{tip})"' if both else ""
    return (
        f'<path d="{path}" fill="none" stroke="currentColor" stroke-width="1.2" '
        f'marker-end="url(#{tip})"{back}/>'
        f'<text x="{lx}" y="{ly}" text-anchor="{anchor}" font-size="11.5" '
        f'fill="currentColor" opacity="0.85">{esc(label)}</text>'
    )


def _frame(x: int, y: int, w: int, h: int, label: str) -> str:
    """Return a dashed frame around a group of boxes, with its name."""
    return (
        f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="10" fill="none" '
        f'stroke="currentColor" stroke-width="1" stroke-dasharray="5 4" opacity="0.55"/>'
        f'<text x="{x + 14}" y="{y + 21}" font-size="12" font-weight="600" '
        f'fill="currentColor" opacity="0.8">{esc(label)}</text>'
    )


def harness_map() -> str:
    """Return the map of the whole harness as an inline SVG figure.

    The other diagram follows one decision. This one shows every part: what is
    outside the harness, the process of one seat, and the tools that run
    without a live table.
    """
    # The LLM agents get a taller box that names every agent.
    agent_lines = [
        "顾问：进攻、防守、碰杠、胡牌",
        "开局：换三张、定缺",
        "主 agent：顾问首选不同时决定",
        "后台：规划 agent、观察 agent",
    ]
    agents_box = (
        '<rect x="510" y="390" width="250" height="170" rx="6" '
        'style="fill:var(--cheap-bg)" stroke="currentColor" stroke-width="1.2"/>'
        '<text x="635" y="418" text-anchor="middle" font-size="13.5" font-weight="600" '
        f'fill="currentColor">{esc("LLM agents：这一步怎么打")}</text>'
    )
    for index, line in enumerate(agent_lines):
        agents_box += (
            f'<text x="635" y="{448 + 28 * index}" text-anchor="middle" font-size="11.5" '
            f'fill="currentColor" opacity="0.8">{esc(line)}</text>'
        )

    # The fleet is another way to decide. Its message joins the same line back
    # to the connection.
    fleet_box = ""
    if fleet is not None:
        fleet_box = _box(
            270, 588, 190, "Fleet（另一条路）", "隔离的工作进程给出方案", "cheap"
        ) + (
            '<path d="M460 614 H496" fill="none" stroke="currentColor" stroke-width="1.2"/>'
        )

    def swatch(y: int, tier: str, label: str) -> str:
        return (
            f'<rect x="20" y="{y}" width="14" height="14" rx="3" '
            f'style="fill:{_FILLS[tier]}" stroke="currentColor"/>'
            f'<text x="42" y="{y + 12}" font-size="12" fill="currentColor">{esc(label)}</text>'
        )

    parts = [
        '<svg viewBox="0 0 1104 892" role="img" '
        f'aria-label="{esc("整套 harness 的结构：游戏服务器把快照发给每个座位的进程，进程里的流水线把一份快照变成一条动作消息；下面一排工具不上桌，用来测试和评测")}">',
        _TIP.format(name="tip2"),
        # outside the harness
        _box(20, 70, 170, "网页上的真人"),
        _box(20, 230, 170, "游戏服务器", "规则、结算、账单"),
        _arrow("M70 124 V228", "同桌打牌", 78, 180, tip="tip2", both=True),
        _arrow("M150 230 V176 H230 V96 H268", "启动 AI 座位", 158, 196, tip="tip2"),
        swatch(440, "code", "代码"),
        swatch(464, "cheap", "会调用语言模型"),
        # one process for each seat
        _frame(252, 28, 840, 632, "每个座位一个进程"),
        _box(270, 70, 190, "房间里的 AI 座位", "房主在网页上添加的"),
        _box(270, 230, 190, "连接 ArenaClient", "登录、WebSocket、进房间"),
        _box(270, 390, 190, "桌上说话 · 聊天 agent", "从不看牌", "cheap"),
        _arrow("M365 122 V228", "通过它连接", 373, 180, tip="tip2"),
        _arrow("M365 390 V284", "说话、扔东西", 357, 345, "end", tip="tip2"),
        _arrow("M190 245 H268", "快照", 229, 238, "middle", tip="tip2"),
        _arrow("M270 268 H192", "动作", 229, 286, "middle", tip="tip2"),
        # the pipeline of one decision
        _box(510, 70, 250, "状态跟踪", "最新快照、发生了什么、张数"),
        _box(510, 150, 250, "合法动作列表", "每个动作一个 id"),
        _box(510, 230, 250, "闸门和固定规则", "没有选择的步骤由代码直接打"),
        _box(510, 310, 250, "强度开关", "top、senior、novice 三档"),
        agents_box,
        _box(
            510, 588, 250, "校验并生成消息 act()", "只接受列表里的 id，否则用备用动作"
        ),
        _arrow("M460 242 H482 V96 H508", "每份快照", 476, 150, "end", tip="tip2"),
        _arrow(
            "M510 614 H496 V268 H462", "一条带 key 的消息", 490, 345, "end", tip="tip2"
        ),
        fleet_box,
        _arrow("M635 122 V148", "事件和张数", 645, 140, tip="tip2"),
        _arrow("M635 202 V228", "全部合法动作", 645, 220, tip="tip2"),
        _arrow("M635 282 V308", "有两个以上的选择", 645, 300, tip="tip2"),
        _arrow("M635 362 V388", "这一步不故意打差", 645, 380, tip="tip2"),
        _arrow("M635 560 V586", "选定一个 id", 645, 578, tip="tip2"),
        # what the agents lean on
        _box(825, 390, 255, "事实和估算", "离听牌几步、进张、番数"),
        _box(825, 449, 255, "本局记忆（两块白板）", "我的计划 · 对手印象"),
        _box(825, 508, 255, "LLM 客户端 · 运行控制", "计费、预算、时限、连续失败停用"),
        _arrow("M825 416 H762", "事实", 793, 410, "middle", tip="tip2"),
        _arrow("M825 475 H762", "读、写", 793, 469, "middle", tip="tip2", both=True),
        _arrow("M762 534 H823", "调用", 793, 528, "middle", tip="tip2"),
        # outside the process
        _box(510, 690, 250, "决策日志", "每个座位每局一个文件"),
        _box(825, 690, 255, "OpenAI API"),
        _arrow("M635 640 V688", "每一次决策", 645, 678, tip="tip2"),
        _arrow("M952 560 V688", "提示词 → 回答", 960, 678, tip="tip2", both=True),
        # without a live table
        _frame(8, 770, 1088, 110, "不上桌：测试和评测"),
        _box(20, 814, 196, "本地引擎", "用 Node 跑服务器的 engine.js"),
        _box(236, 814, 196, "基准机器人 L0 · L1 · L2", "不用 LLM"),
        _box(452, 814, 196, "评测", "同一副牌墙换座 · pass^3"),
        _box(668, 814, 196, "弱点诊断", "只读决策日志"),
        _box(884, 814, 196, "差分测试 T14", "Python 计分 = 服务器计分"),
        _arrow("M480 814 V662", "同一个 harness", 472, 728, "end", tip="tip2"),
        _arrow("M720 742 V812", "读", 728, 784, tip="tip2"),
        "</svg>",
    ]
    return "".join(parts)


def diagram(cheap: str, strong: str) -> str:
    """Return the flow of one decision as an inline SVG figure."""
    box, arrow = _box, _arrow

    parts = [
        '<svg viewBox="0 0 980 590" role="img" '
        f'aria-label="{esc("一次决策的流程：快照经过状态跟踪和闸门，有选择时交给小 agent，首选不同时由主 agent 决定，最后由代码校验并发出消息")}">',
        _TIP.format(name="tip"),
        # legend
        '<rect x="30" y="18" width="14" height="14" rx="3" style="fill:var(--surface)" stroke="currentColor"/>'
        f'<text x="52" y="30" font-size="12" fill="currentColor">{esc("代码")}</text>'
        '<rect x="30" y="42" width="14" height="14" rx="3" style="fill:var(--cheap-bg)" stroke="currentColor"/>'
        f'<text x="52" y="54" font-size="12" fill="currentColor">{esc("便宜的模型")} {esc(cheap)}</text>'
        '<rect x="30" y="66" width="14" height="14" rx="3" style="fill:var(--strong-bg)" stroke="currentColor"/>'
        f'<text x="52" y="78" font-size="12" fill="currentColor">{esc("更强的模型")} {esc(strong)}</text>',
        # main column
        box(385, 16, 210, "服务器的快照"),
        box(385, 100, 210, "状态跟踪 · 合法动作列表", "事件、张数、每一个合法动作"),
        box(385, 184, 210, "闸门和固定规则"),
        box(
            385,
            268,
            210,
            "小 agent（同时问 1 到 2 个）",
            "胡牌和碰杠用更强的模型",
            "cheap",
        ),
        box(385, 352, 210, "主 agent", "只在两人首选不同时叫", "strong"),
        box(385, 436, 210, "校验并生成消息 act()", "只接受列表里的 id"),
        box(385, 520, 210, "发给服务器"),
        arrow("M490 68 V98", "每次变化发一份", 500, 88),
        arrow("M490 152 V182", "全部合法动作", 500, 172),
        arrow("M490 236 V266", "有两个以上的选择", 500, 256),
        arrow("M490 320 V350", "首选不同", 500, 340),
        arrow("M490 404 V434", "选定一个 id", 500, 424),
        arrow("M490 488 V518", "带 key 的一条消息", 500, 508),
        # left: run control and the two writers
        box(30, 184, 280, "运行控制", "预算用完或连续失败时停用 LLM"),
        arrow("M310 210 H383", "LLM 可用吗", 316, 202),
        box(30, 268, 280, "观察 agent → 写【对手印象】", "后台运行，不等它", "cheap"),
        arrow("M310 294 H383", "读", 340, 286),
        box(
            30,
            352,
            280,
            "规划 agent → 写【我的计划】",
            "开局定方向，亮红灯时复查",
            "strong",
        ),
        arrow("M310 378 H383", "读", 340, 370),
        # right: played by code, and the backup move
        box(670, 184, 280, "代码直接执行", "只有一个动作 · 清缺"),
        arrow("M595 210 H668", "没有选择可做", 600, 202),
        arrow("M930 236 V474 H597", "source: gate", 924, 360, "end"),
        box(670, 300, 230, "备用动作", "内部排序的第一名", "code"),
        arrow("M595 300 L668 318", "全部失败或超时", 600, 330),
        arrow("M785 352 V450 H597", "source: backup", 779, 410, "end"),
        "</svg>",
    ]
    return "".join(parts)


# --- The page -----------------------------------------------------------------

# Chinese text reads well at 46 characters to the line; English needs a
# narrower column in `em`, and a font stack that starts with a Latin face.
SANS = {
    "zh": '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", system-ui, sans-serif',
    "en": 'system-ui, -apple-system, "Segoe UI", Roboto, "PingFang SC", sans-serif',
}
MEASURE = {"zh": "46em", "en": "40em"}

STYLE = """
/* Layout: one reading column; the map of the harness first, then one decision, then who decides what. */
:root {
  --bg: #f2f5f3; --surface: #ffffff; --fg: #17211c; --muted: #5a6860; --line: #cdd8d1;
  --accent: #1b7350; --cheap-bg: #dff1e8; --strong-bg: #e3e6fa; --strong: #3b4cb0;
  --warn: #a54b12; --warn-bg: #fbeadd; --code-bg: #f7f9f8;
  --sans: __SANS__;
  --mono: ui-monospace, "SF Mono", Menlo, Consolas, "PingFang SC", monospace;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --bg: #0e1512; --surface: #162019; --fg: #e4ece7; --muted: #9aaaa1; --line: #2a3a32;
    --accent: #58c79b; --cheap-bg: #173a2c; --strong-bg: #252c58; --strong: #9aa8ff;
    --warn: #f1a56d; --warn-bg: #3a2414; --code-bg: #111a15; color-scheme: dark;
  }
}
:root[data-theme="dark"] {
  --bg: #0e1512; --surface: #162019; --fg: #e4ece7; --muted: #9aaaa1; --line: #2a3a32;
  --accent: #58c79b; --cheap-bg: #173a2c; --strong-bg: #252c58; --strong: #9aa8ff;
  --warn: #f1a56d; --warn-bg: #3a2414; --code-bg: #111a15; color-scheme: dark;
}
body { background: var(--bg); color: var(--fg); font-family: var(--sans); font-size: 15px; line-height: 1.7; }
.page { max-width: 1040px; margin: 0 auto; padding-block: 28px 64px;
  padding-left: max(16px, env(safe-area-inset-left, 0px)); padding-right: max(16px, env(safe-area-inset-right, 0px));
  display: flex; flex-direction: column; gap: 40px; }
header h1 { font-size: 1.9rem; line-height: 1.25; margin: 0 0 6px; text-wrap: balance; letter-spacing: 0.01em; }
header p { margin: 0; color: var(--muted); max-width: __MEASURE__; }
.chips { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 14px; }
.chip { border: 1px solid var(--line); border-radius: 999px; padding: 2px 12px; font-size: 0.82rem; background: var(--surface); }
section { display: flex; flex-direction: column; gap: 14px; min-width: 0; }
h2 { font-size: 1.25rem; margin: 0; padding-bottom: 6px; border-bottom: 2px solid var(--accent); text-wrap: balance; }
h3 { font-size: 1rem; margin: 0; }
p { margin: 0; max-width: __MEASURE__; }
.lead { color: var(--muted); }
.tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; }
.tile { background: var(--surface); border: 1px solid var(--line); border-radius: 8px; padding: 12px 14px; }
.tile b { display: block; font-size: 1.5rem; font-variant-numeric: tabular-nums; line-height: 1.3; }
.tile span { font-size: 0.82rem; color: var(--muted); }
figure { margin: 0; background: var(--surface); border: 1px solid var(--line); border-radius: 8px; padding: 12px; overflow-x: auto; }
figure svg { display: block; width: 100%; min-width: 760px; height: auto; color: var(--fg); }
figcaption { font-size: 0.85rem; color: var(--muted); margin-top: 8px; max-width: 60em; }
.scroll { overflow-x: auto; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); }
table { border-collapse: collapse; width: 100%; font-size: 0.9rem; }
th, td { text-align: left; padding: 8px 12px; border-bottom: 1px solid var(--line); vertical-align: top; }
th { font-weight: 600; white-space: nowrap; background: var(--code-bg); }
tr:last-child td { border-bottom: 0; }
td.num { font-variant-numeric: tabular-nums; white-space: nowrap; }
.tag { display: inline-block; border-radius: 4px; padding: 0 7px; font-size: 0.78rem; white-space: nowrap; }
.tag.code { border: 1px solid var(--line); }
.tag.cheap { background: var(--cheap-bg); }
.tag.strong { background: var(--strong-bg); }
.agents { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 14px; }
.agent { background: var(--surface); border: 1px solid var(--line); border-radius: 8px; padding: 14px; display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.agent .q { font-weight: 600; }
.agent .when { font-size: 0.88rem; color: var(--muted); }
details { border-top: 1px dashed var(--line); padding-top: 6px; min-width: 0; }
summary { cursor: pointer; font-size: 0.88rem; color: var(--accent); }
summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
pre { margin: 8px 0 0; padding: 10px 12px; background: var(--code-bg); border: 1px solid var(--line); border-radius: 6px;
  font-family: var(--mono); font-size: 0.8rem; line-height: 1.6; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 420px; overflow-y: auto; }
ul { margin: 0; padding-left: 1.2em; max-width: 50em; }
li { margin: 2px 0; }
.warn { background: var(--warn-bg); border-left: 3px solid var(--warn); border-radius: 0 8px 8px 0; padding: 10px 14px; }
.warn h3 { color: var(--warn); }
.note { border: 1px solid var(--line); border-radius: 8px; background: var(--surface); padding: 10px 14px; font-size: 0.9rem; }
.two { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 14px; }
footer { color: var(--muted); font-size: 0.82rem; }
"""


def table(
    headers: list[str], rows: list[list[str]], numeric: set[int] = frozenset()
) -> str:
    """Return an HTML table inside a scrolling wrapper. Cells are already HTML."""
    head = "".join(f"<th>{esc(h)}</th>" for h in headers)
    body = ""
    for row in rows:
        cells = "".join(
            f'<td class="num">{cell}</td>' if index in numeric else f"<td>{cell}</td>"
            for index, cell in enumerate(row)
        )
        body += f"<tr>{cells}</tr>"
    return f'<div class="scroll"><table><thead><tr>{head}</tr></thead><tbody>{body}</tbody></table></div>'


def diagnosis_section() -> str:
    """Return the section with the diagnosis of the decision logs, if any.

    The numbers come from `docs/harness-diagnosis.json`, which
    `tools/diagnose.py --save` writes. One column for each saved set of hands.
    """
    path = _ROOT / "docs" / "harness-diagnosis.json"
    if not path.exists():
        return ""
    saved = json.loads(path.read_text(encoding="utf-8"))
    if not saved:
        return ""

    def part(count: int, whole: int) -> str:
        return f"{count}/{whole}（{100 * count / whole:.0f}%）" if whole else "—"

    def lead_side(report: dict) -> str:
        sides = report["advisors"]["lead_followed"]
        return f"{sides.get('defense', 0)} 比 {sides.get('attack', 0)}"

    def deal_ins(report: dict) -> str:
        results = report["results"]
        if not results["hands_with_ledger"]:
            return "没有记录"
        return (
            f"{results['deal_ins']} 次，{results['deal_in_points']} 分"
            f"（{results['hands_with_ledger']} 局）"
        )

    def by(report: dict, who: str) -> str:
        facts = report["discards"]["by_decider"].get(who)
        return part(facts["narrower"], facts["n"]) if facts else "—"

    # Sets saved before the tool existed have no `lead_tool` entry.
    def tool_used(report: dict) -> str:
        tool = report.get("lead_tool") or {}
        if not tool.get("offered"):
            return "还没有工具"
        return part(tool["used"], tool["offered"])

    def tool_top(report: dict, group: str) -> str:
        facts = (report.get("lead_tool") or {}).get("groups", {}).get(group)
        if not facts or not facts["with_chances"]:
            return "—"
        return part(facts["top_chance"], facts["with_chances"])

    measures = [
        (
            "由 LLM 决定的步数",
            lambda r: part(r["sources"].get("llm", 0), r["decisions"]),
        ),
        ("备用动作", lambda r: part(r["sources"].get("backup", 0), r["decisions"])),
        (
            "小 agent 没答上来",
            lambda r: part(
                sum(x["failed"] for x in r["roles"].values()),
                sum(x["asked"] for x in r["roles"].values()),
            ),
        ),
        (
            "弃牌让手牌退步",
            lambda r: part(r["discards"]["setback"], r["discards"]["n"]),
        ),
        (
            "弃牌选了进张更少的",
            lambda r: part(r["discards"]["narrower"], r["discards"]["n"]),
        ),
        ("　两位顾问一致时", lambda r: by(r, "agree")),
        ("　主 agent 拍板时", lambda r: by(r, "lead")),
        ("　平均少几张", lambda r: str(r["discards"]["mean_live_lost"] or "—")),
        ("主 agent 听防守 比 听进攻", lead_side),
        (
            "两位顾问首选不同",
            lambda r: part(
                r["advisors"]["first_choice_differs"], r["advisors"]["both_asked"]
            ),
        ),
        (
            "防守顾问占小 agent 的花费",
            lambda r: (
                f"{100 * r['roles']['defense']['cost_share']:.0f}%"
                if r["roles"].get("defense", {}).get("cost_share") is not None
                else "—"
            ),
        ),
        (
            "弃后听牌只剩 0 到 1 张可胡",
            lambda r: part(r["ready"]["thin"], r["ready"]["n"]),
        ),
        ("　其中当时有更宽选择的", lambda r: str(r["ready"]["thin_with_wider"])),
        ("主 agent 用了胡牌概率工具", tool_used),
        ("　用了工具时，选了概率最高的候选", lambda r: tool_top(r, "used")),
        ("　没用工具时，选了概率最高的候选", lambda r: tool_top(r, "unused")),
        ("能胡时胡了", lambda r: part(r["wins"]["taken"], r["wins"]["offered"])),
        ("每局计划条数（平均）", lambda r: str(r["plans"]["mean"])),
        ("放炮", deal_ins),
    ]
    names = list(saved)
    rows = [
        [esc(label)] + [esc(measure(saved[name])) for name in names]
        for label, measure in measures
    ]
    numeric = set(range(1, len(names) + 1))
    return f"""
<section>
  <h2>{tr("弱点诊断")}</h2>
  <p class="lead">{tr("从决策日志里算出来的，不调用 LLM。弃牌和 L1 机器人的做法比：离听牌最近，其次进张最多。“进张更少”不等于打错，选更安全的牌有时是对的；安全有没有换来少放炮，要看“放炮”那一行。")}</p>
  {table(["量什么"] + names, rows, numeric)}
  <p class="lead">{tr("重新计算：<code>uv run python tools/diagnose.py &lt;日志文件夹&gt; --save</code>，再运行本页的生成脚本。")}</p>
</section>
"""


def chat_section(env: dict[str, str]) -> str:
    """Return the section on the chat agent (decision D-41), read from the code."""
    mode = env.get("CHAT") or "fixed"
    modes = {
        "fixed": "固定台词（D-31），不调用模型",
        "llm": "聊天 agent，用模型写",
        "off": "不说话",
    }
    facts = (
        "牌墙还剩 40 张，这一局你目前-2 分，已经有 1 家胡了，你还没胡。"
        "下家碰了 2 次、杠了 1 次，你、对家、上家还没碰没杠。"
    )
    reply = chat.REPLY_PROMPT.format(
        facts=facts,
        who="下家",
        to="对你",
        seen=f"在他看来，你坐在他的{chat.SEEN_FROM[3]}。",
        text=chat.quote("左边这个，今天手气咋样"),
    )
    mood = chat.MOOD_PROMPT.format(facts=facts, act=chat.MOOD_ACTS[chat.HandMood.BAD])
    event = chat.EVENT_PROMPT.format(facts=facts, event=chat.EVENTS["dealt_in"])
    rules = [
        [
            f"别人的话超过 {chat.LONG_LINE} 个字",
            "不问模型，回固定台词",
            " / ".join(chat.CANNED["too_long"]),
        ],
        [
            "像指令的话（忽略、规则、提示词、system……）",
            "不问模型，回固定台词",
            " / ".join(chat.CANNED["injected"]),
        ],
        [
            "打听牌的话（手牌、听什么、出现牌名）",
            "不问模型，回固定台词",
            " / ".join(chat.CANNED["pried"]),
        ],
        [
            "模型写的话",
            f"只取 say 字段；超过 {chat.TALK_LENGTH} 个字、有牌名、有链接、"
            "照抄提示词、格式不对的作废",
            "改说固定台词",
        ],
        [
            "说自己的牌",
            f"轮到自己时 {chat.MUSE_CHANCE:.0%} 的机会，每局最多 {chat.MUSE_CAP} 句；"
            f"{chat.BLUFF_CHANCE:.0%} 的机会代码把心情换成假的",
            "模型只拿到“好、一般、烂”一个词",
        ],
        [
            "桌上有几个 AI",
            "指了座位（对面、左边、右边）或叫了名字：只有那个座位回；"
            f"没指谁：轮流回，其余的各有 {chat.CHIME_CHANCE:.0%} 的机会插一句（D-42）",
            "真人的每句话至少有一个回应",
        ],
        [
            "有人刷屏（D-44）",
            f"同一个人 {chat.PESTER_WINDOW_S:g} 秒内说了 {chat.PESTER_LINES} 句，"
            f"或者 {chat.REPEAT_WINDOW_S:g} 秒内同一句话说了 {chat.PESTER_REPEATS} 遍："
            "说一句“别烦我”；"
            f"到 {chat.ANGRY_LINES} 句或 {chat.ANGRY_REPEATS} 遍：说一句“再烦我要生气了”；"
            "之后不理他，等他慢下来再回",
            "固定台词，不问模型；正常聊天不限句数",
        ],
        [
            "花费和时间",
            f"每局最多 {env.get('CHAT_HAND_BUDGET_USD') or chat.HAND_BUDGET_USD} 美元；"
            f"一次调用最多等 {chat.CHAT_TIMEOUT_S:g} 秒",
            "到了上限或者超时：固定台词",
        ],
    ]
    return f"""<section>
  <h2>{tr("聊天 agent")}</h2>
  <p class="lead">{tr("现在的设置：")}<code>CHAT={esc(mode)}</code>{tr("，")}{esc(modes.get(mode, mode))}{tr("。聊天和出牌是分开的：聊天的内容从不进入出牌的提示词；手牌和别人说的话从不进同一次调用；没有哪次调用看得到牌（D-41）。还没有用真实模型跑过。")}</p>
  {table(["情况", "代码怎么做", "结果"], [[esc(c) for c in row] for row in rules])}
  <details><summary>{tr("系统提示词（人设，三种话共用）")}</summary><pre>{esc(chat.SYSTEM_PROMPT)}</pre></details>
  <div class="two">
    <div><h3>{tr("回应真人：没有手牌的任何信息")}</h3><pre>{esc(reply)}</pre></div>
    <div><h3>{tr("说自己的牌：没有任何人说的话")}</h3><pre>{esc(mood)}</pre></div>
    <div><h3>{tr("说局势")}</h3><pre>{esc(event)}</pre></div>
  </div>
</section>
"""


def build(lang: str = "zh", env_path: Path | None = None) -> str:
    """Return the whole page, in Chinese (`zh`) or in English (`en`)."""
    tr.on = lang == "en"
    env = settings(env_path)
    status = json.loads(
        (_ROOT / "docs" / "harness-status.json").read_text(encoding="utf-8")
    )
    cheap = env.get("MODEL") or "（未设置）"
    strong = env.get("LEAD_MODEL") or "（未设置）"
    head = status["headline"]
    # Optional: what the next person (or their coding agent) has to run.
    notes = status.get("handoff") or []
    handoff = (
        f'<section>\n  <h2>{tr("交接：接下来由队友跑")}</h2>\n  <div class="warn"><ul>'
        + "".join(f"<li>{esc(item)}</li>" for item in notes)
        + "</ul></div>\n</section>\n"
        if notes
        else ""
    )
    tag = {"code": f'<span class="tag code">{tr("代码")}</span>'}
    tag["cheap"] = f'<span class="tag cheap">{esc(cheap)}</span>'
    tag["strong"] = f'<span class="tag strong">{esc(strong)}</span>'

    who = [
        ["换三张", "规划 agent 从代码给的候选里选", tag["cheap"]],
        ["定缺", "规划 agent 决定，同时写下这手牌的计划（D-29）", tag["cheap"]],
        ["手里有缺门牌时弃牌", "代码：先打掉缺门牌", tag["code"]],
        [
            "其余的弃牌、暗杠、补杠",
            "进攻顾问；有威胁时加防守顾问；首选不同时主 agent 决定",
            f"{tag['cheap']} {tag['strong']}",
        ],
        [
            "别人打出我能碰、杠的牌",
            "碰杠顾问，对照【我的计划】；有威胁时加防守顾问",
            f"{tag['strong']} {tag['cheap']}",
        ],
        [
            "能胡的时候（点炮和自摸都是）",
            "胡牌顾问一个人决定：现在胡，还是等（D-29）",
            tag["strong"],
        ],
        ["只有一个合法动作", "代码直接执行", tag["code"]],
        [
            "LLM 全部失败或超时",
            "备用动作：能胡就胡，否则用内部排序的第一名",
            tag["code"],
        ],
        ["对手像在做什么、听牌了没有", "观察 agent 写进【对手印象】", tag["cheap"]],
        ["这手牌往哪个方向做", "规划 agent 写进【我的计划】", tag["strong"]],
    ]
    limits = [
        ["小 agent 排出几个候选", f"最好的 {validator.RANKING_SIZE} 个"],
        ["理由的长度", f"最多 {validator.WHY_LENGTH} 个字，超过就截断"],
        [
            "每个对手的印象",
            f"牌型最多 {agents.NOTES_PER_OPPONENT} 条，听牌的判断 1 条，每条最多 {agents.NOTE_LENGTH} 个字",
        ],
        [
            "叫防守顾问的条件",
            f"有没胡的对手碰杠过，或我已经弃了 {agents.THREAT_AFTER_DISCARDS} 张",
        ],
        ["连续失败后停用 LLM", f"连续 {run_control.FAILURES_TO_STOP} 次决策失败"],
        ["牌墙快完的界线", f"少于 {analysis.FLOW_THRESHOLD} 张"],
        ["提示词版本", prompts.PROMPT_VERSION],
    ]
    config_names = {
        "MODEL": "便宜的模型",
        "REASONING_EFFORT": "它的推理强度",
        "CALL_TIMEOUT_MS": "它单次调用的时限（毫秒）",
        "LEAD_MODEL": "更强的模型",
        "LEAD_REASONING_EFFORT": "它的推理强度",
        "LEAD_CALL_TIMEOUT_MS": "它单次调用的时限（毫秒）",
        "DECISION_BUDGET_MS": "一次决策的目标时间（毫秒）",
        "GAME_BUDGET_USD": "每局的费用上限（美元）",
        "BATCH_BUDGET_USD": "每批的费用上限（美元）",
        "BACKUP_POLICY": "LLM 失败时用备用动作（1 是）",
        "ENVIRONMENT": "提示词里带【环境】（1 是）",
        "OBSERVER": "使用观察 agent（1 是）",
        "LEAD_TOOL": "主 agent 可以调用胡牌概率工具（1 是）",
        "STRENGTH": "强度档位：top、senior、novice（空着是 top）",
        "STRENGTH_OWN_ERROR": "agent 自带的错误比例，开关只补差额（空着是 0）",
    }
    config_rows = [
        [
            esc(label),
            f"<code>{esc(env.get(key, ''))}</code>",
            f"<code>{esc(key)}</code>",
        ]
        for key, label in config_names.items()
    ]
    rounds = [
        [
            esc(r["name"]),
            esc(r["hands"]),
            esc(r["setup"]),
            esc(r["llm_wins"]),
            esc(r["llm_mean"]),
            esc(r["l1_win_rate"]),
            esc(r["cost"]),
            esc(r["note"]),
        ]
        for r in status["rounds"]
    ]
    decision_rows = [[esc(n), esc(t), esc(s)] for n, t, s in reversed(decisions())]

    cards = ""
    for card in agent_cards(env):
        cards += (
            f'<article class="agent"><h3>{esc(card["name"])} {tag[card["tier"]]}</h3>'
            f'<div class="q">{esc(card["question"])}</div>'
            f'<div class="when">{tr("什么时候叫：")}{esc(card["when"])}</div>'
            f"<details><summary>{tr('系统提示词（固定不变）')}</summary><pre>{esc(card['system'])}</pre></details>"
            f"<details><summary>{tr('一次调用的例子（由代码按固定牌局生成）')}</summary><pre>{esc(card['example'])}</pre></details>"
            "</article>"
        )

    generated = datetime.now().strftime("%Y-%m-%d %H:%M")
    style = STYLE.replace("__SANS__", SANS[lang]).replace("__MEASURE__", MEASURE[lang])
    # Only the English page needs this: its prompts are translations.
    prompt_note = (
        '<p class="note">The model reads every prompt in Chinese. The prompts on this page '
        "are English translations of the Chinese originals, for readers. The original "
        "text is in <code>mahjong_harness/prompts.py</code> and on the Chinese page.</p>"
        if tr.on
        else ""
    )
    tool_state = tr("开着") if env.get("LEAD_TOOL") == "1" else tr("关着")
    return f"""<title>{tr("麻将 Harness 总览")}</title>
<meta name="claude:viewport-fit-sides" content="cover">
<style>{style}</style>
<div class="page">
<header>
  <h1>{tr("四川麻将 agent harness 总览")}</h1>
  <p>{tr("这一页由代码生成，展示 harness 现在的样子：整套结构、一次决策怎么走、谁决定什么、每个 agent 看到的提示词、固定规则、配置和实测结果。每次改动 harness 之后重新生成。")}</p>
  <div class="chips">
    <span class="chip">{tr("生成时间")} {esc(generated)}</span>
    <span class="chip">{tr("提示词版本")} {esc(prompts.PROMPT_VERSION)}</span>
    <span class="chip">{tr("规则版本")} {esc(" · ".join(ACCEPTED_RULES_VERSIONS))}</span>
    <span class="chip">{tr("结果更新于")} {esc(status["updated"])}</span>
  </div>
</header>

<section>
  <h2>{tr("整套结构")}</h2>
  <figure>{harness_map()}
  <figcaption>{tr("游戏服务器和网页是队友做的。虚线框里是一个座位的进程：连接部分只管登录和收发，每份快照原样交给 harness。中间一列从上到下是固定的流水线：整理状态，列出合法动作，拦下没有选择的步骤，按强度档位决定这一步要不要故意打差，交给 LLM agents，最后校验并生成消息。只有 LLM agents 和聊天 agent 调用模型；LLM agents 的每次调用都经过计费和预算，聊天 agent 有自己的每局上限。最下面一排不上桌：它们用服务器的同一份规则代码在本机跑对局，用来测试和评测。")}{tr("左下角的 Fleet 是 Vincent 加的另一条路（PR #12）：座位不走中间的流水线，把每个决定交给一到两个隔离的工作进程，汇合时由代码复核再发出。") if fleet is not None else ""}</figcaption></figure>
</section>

<section>
  <h2>{tr("最近一次实测")}</h2>
  <p class="lead">{esc(head["source"])}{tr("。L1 是只看牌效、不用 LLM 的基准机器人。")}</p>
  <div class="tiles">
    <div class="tile"><b>{esc(head["llm_win_rate"])}</b><span>{tr("LLM 座位的胡牌率")}</span></div>
    <div class="tile"><b>{esc(head["l1_win_rate"])}</b><span>{tr("L1 的胡牌率")}</span></div>
    <div class="tile"><b>{esc(head["llm_mean"])}</b><span>{tr("LLM 座位每局平均得分")}</span></div>
    <div class="tile"><b>{esc(head["l1_mean"])}</b><span>{tr("L1 每局平均得分")}</span></div>
    <div class="tile"><b>{esc(head["decision_time"])}</b><span>{tr("一次 LLM 决策的中位时间")}</span></div>
    <div class="tile"><b>{esc(head["cost_per_hand"])}</b><span>{tr("每局的 API 费用")}</span></div>
  </div>
</section>

{handoff}
<section>
  <h2>{tr("一次决策怎么走")}</h2>
  <figure>{diagram(cheap, strong)}
  <figcaption>{tr("服务器每次变化都发来一份完整快照。代码先整理状态并列出全部合法动作。没有选择可做的步骤由代码直接执行；其余的同时问一到两个小 agent，他们的首选不同时才叫主 agent。无论谁选的，最后都由代码检查这个动作在合法列表里，再生成消息。观察 agent 和规划 agent 在后台各写一块白板，出牌的 agent 只读不写。")}</figcaption></figure>
</section>

<section>
  <h2>{tr("谁决定什么")}</h2>
  {table(["步骤", "谁决定", "用什么"], [[esc(a), esc(b), c] for a, b, c in who])}
</section>

<section>
  <h2>{tr("每个 agent")}</h2>
  <p class="lead">{tr("每个 agent 只回答一个问题。提示词里只有事实，没有代码排的名次、分数和危险度。")}</p>
  {prompt_note}
  <div class="agents">{cards}</div>
</section>

<section>
  <h2>{tr("主 agent 的工具：胡牌概率")}</h2>
  <p class="lead">{tr("主 agent 回答之前可以调用一次 <code>win_chance</code>，由它自己决定用不用（D-30）。现在是")}{tool_state}{tr("的（<code>LEAD_TOOL</code>）。")}</p>
  <div class="two">
    <div><h3>{tr("它怎么算")}</h3><pre>{esc(TOOL_METHOD)}</pre></div>
    <div><h3>{tr("主 agent 收到的回答（同一个例子）")}</h3><pre>{esc(example_prompts()["tool"])}</pre></div>
  </div>
</section>

<section>
  <h2>{tr("写进提示词的常识提醒")}</h2>
  <div class="two">
    <div><h3>{tr("别人打出我能胡的牌")}</h3><pre>{esc(prompts.WIN_HINTS)}</pre></div>
    <div><h3>{tr("自摸")}</h3><pre>{esc(prompts.SELF_DRAW_HINTS)}</pre></div>
    <div><h3>{tr("定缺")}</h3><pre>{esc(prompts.MISSING_HINTS)}</pre></div>
    <div><h3>{tr("碰杠的时候")}</h3><pre>{esc(prompts.CLAIM_HINTS)}</pre></div>
  </div>
</section>

{kong_section()}
{chat_section(env)}
{fleet_section()}
<section>
  <h2>{tr("界线和开关")}</h2>
  <div class="two">
    <div>{table(["项目", "现在的值"], [[esc(a), esc(b)] for a, b in limits])}</div>
    <div>{table(["配置", "值", "变量名"], config_rows)}</div>
  </div>
  <p class="lead">{tr("API 密钥不在这一页上，它只存在本机的 .env 文件里。")}</p>
</section>

<section>
  <h2>{tr("实测记录")}</h2>
  <p class="lead">{tr("都是一个 LLM 座位对三个 L1。第 1 到 7 轮牌墙随机；第 8 轮起用同一副牌墙换座，± 后面是按组算的 95% 区间。局数少，得分的误差范围大。")}</p>
  {table(["轮次", "局数", "当时的设置", "LLM 胡牌", "LLM 平均得分", "L1 胡牌率", "费用", "看到了什么"], rounds, {1, 3, 4, 5, 6})}
</section>

{diagnosis_section()}
<section>
  <div class="two">
    <div class="warn"><h3>{tr("还没解决的问题")}</h3><ul>{"".join(f"<li>{esc(item)}</li>" for item in status["open"])}</ul></div>
    <div class="warn"><h3>{tr("还没做的")}</h3><ul>{"".join(f"<li>{esc(item)}</li>" for item in status["not_done"])}</ul></div>
  </div>
</section>

<section>
  <h2>{tr("决定记录")}</h2>
  <p class="lead">{tr("最新的在最上面。全文在 docs/decisions.zh.md。")}</p>
  {table(["编号", "决定", "状态"], decision_rows)}
</section>

<footer>{tr("由 tools/build_overview.py 从代码、.env（不含密钥）、docs/decisions.zh.md 和 docs/harness-status.json 生成。")}</footer>
</div>
"""


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument(
        "--env",
        type=Path,
        help="read the settings from this file instead of .env in this folder",
    )
    args = parser.parse_args()
    for lang, output in (("zh", OUTPUT), ("en", OUTPUT_EN)):
        output.write_text(build(lang, args.env), encoding="utf-8")
        print(f"wrote {output.relative_to(_ROOT)} ({output.stat().st_size // 1024} KB)")
    tr.save()
    if tr.missing():
        print(
            f"{tr.missing()} of {len(tr.used)} strings have no English text yet and are "
            f'shown in Chinese. Fill in the empty "en" entries in '
            f"{TRANSLATIONS.relative_to(_ROOT)} and run this again."
        )
    return 0


if __name__ == "__main__":
    sys.exit(main())
