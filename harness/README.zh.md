# 四川麻将 agent harness

一个会打四川麻将（血战到底·换三张）的 LLM
agent。它了解规则，记得牌局，会读对手，并且只通过工具行动。工具列出每一个合法动作。

本文件夹负责
**harness**，即 agent 内部的决策系统。网页和服务器已由队友完成，适配器由另一位队友负责。

**状态：**
设计文档 v0.4。代码完成了 H0 到 H3：判胡和计分（与服务器逐手核对）、状态跟踪、合法动作列表、分析工具、闸门、校验器、备用动作、决策日志、基准机器人、本地对局，以及接入 LLM 的小 agent、主 agent、观察 agent 和计划。LLM 部分只用假的 LLM 测试过，还没有用真实的 API 打过牌。H5 的评测运行器也已写好（同一副牌墙换座、配置比较、pass^3），真实模型只跑过配置 A 的基线（10 组，比 L1 弱，见
[docs/evaluation.zh.md](docs/evaluation.zh.md)
第 3.6 节）和去掉防守顾问的一次（没有测出差别，第 3.7 节）。

**课程：** COMS W4995 Agentic
Engineering 期末项目。集成冲刺 2026-12-04，演示 2026-12-11。

**语言：** 文档先用中文写，后缀为 `.zh.md`，项目结束前统一翻译成英文。

## 与团队仓库的关系

- 团队的代码仓库是 `TypingHare/mahjong-agent`（私有）。它有根目录的
  `RULES.zh.md`、`AGENTS.md`、`.prettierrc.json`，以及 `game/`
  工作区（网页和服务器）。
- 本文件夹对应团队仓库里的一个工作区，名字提议为
  `harness/`。它还没有放进团队仓库。
- 团队的设计文档和规格在课程仓库的 `final-project/design/`。
- 本文件夹遵守团队仓库的规范，见 [docs/decisions.zh.md](docs/decisions.zh.md)
  的 D-13。

## 安装和运行

需要 [uv](https://docs.astral.sh/uv/)。它按 `.python-version` 准备 Python 3.12。

| 做什么                                                                                                                                             | 命令                                                                                                                                  |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| 安装依赖                                                                                                                                           | `uv sync`                                                                                                                             |
| 运行测试                                                                                                                                           | `uv run pytest`                                                                                                                       |
| 检查并格式化 Python                                                                                                                                | `uv run ruff check . && uv run ruff format .`                                                                                         |
| 格式化文档                                                                                                                                         | `npx --yes prettier@3 --write .`                                                                                                      |
| 检查配置                                                                                                                                           | `uv run python -m mahjong_harness`                                                                                                    |
| 重新生成 harness 总览页面（中文页和英文页；英文文字在 `docs/harness-overview.en.json`）                                                            | `uv run python tools/build_overview.py`                                                                                               |
| 试一次真实的 LLM 调用（不到 1 美分）                                                                                                               | `uv run python -m mahjong_harness --call`                                                                                             |
| 与服务器代码对照测试                                                                                                                               | `MAHJONG_GAME_DIR=<团队仓库>/game uv run pytest`                                                                                      |
| 重新录制测试数据                                                                                                                                   | `MAHJONG_GAME_DIR=<团队仓库>/game uv run python tools/make_fixtures.py`                                                               |
| 基准机器人本地对局                                                                                                                                 | `MAHJONG_GAME_DIR=<团队仓库>/game uv run python -m mahjong_harness.local_match --seats L2,L1,L1,L1 --hands 100`                       |
| LLM agent 本地对局（要花 API 费用）                                                                                                                | `MAHJONG_GAME_DIR=<团队仓库>/game uv run python -m mahjong_harness.local_match --seats LLM,L1,L1,L1 --hands 2 --logs .data/decisions` |
| 连接真实的服务器打牌                                                                                                                               | `uv run python -m mahjong_harness.arena --url <服务器地址> --name <账号> --create --start-with 4 --decider LLM`                       |
| 在本机起真实的服务器并打几局（需要 Bun）                                                                                                           | `uv run python tools/server_trial.py --seats L1,L1,L1,L1 --hands 2`                                                                   |
| 试验服务器超时代打：一个座位故意答得太慢                                                                                                           | `uv run python tools/server_trial.py --seats SLOW,L1,L1,L1 --turn-seconds 1 --claim-seconds 1`                                        |
| 弱点诊断：从决策日志里看 LLM 座位哪里做得好、哪里不好（不花钱）                                                                                    | `uv run python tools/diagnose.py .data/decisions --save`                                                                              |
| 评测：同一副牌墙换座，比较几种配置（L0、L1、L2、C 不花钱）                                                                                         | `uv run python tools/evaluate.py match --configs C,L1 --opponent L1 --groups 500`                                                     |
| 评测：比较 LLM 的配置 A、B、D 和 C（要花 API 费用，必须用 `--budget` 给出这次最多花多少美元）                                                      | `uv run python tools/evaluate.py match --configs A,B,D,C --groups 25 --parallel 4 --budget 10`                                        |
| 强度三档的基准机器人（不花钱）；LLM agent 的某一档写成 `A@senior`，要花 API 费用                                                                   | `uv run python tools/evaluate.py match --configs L1@senior,L1@novice,L1 --opponent L1 --groups 250`                                   |
| 可靠性 pass^3 和决策用时（H-AC18、H-AC19；LLM 的配置同样要 `--budget`）                                                                            | `uv run python tools/evaluate.py pass3 --config C --cases 100`                                                                        |
| 自适应评测：替身每 50 局换一档，看 agent 跟不跟（D-45，只用机器人，不花钱）                                                                        | `uv run python tools/evaluate.py adapt --runs 30 --parallel 6 --seed 2026`                                                            |
| 和队友的三个 Ebony 规则机器人对打（在本机起服务器；`--decider LLM` 要花 API 费用）                                                                 | `uv run python tools/ebony_match.py --decider L1 --hands 10 --save .data/ebony/run1`                                                  |
| 免费集成验收：同一房间打完两局，核对座位与出牌，重放服务器存档并核对结算（需要 Bun 和 Node.js）                                                    | `uv run python tools/ebony_match.py --decider L1 --hands 2 --verify`                                                                  |
| 某一档的基准机器人对三个 Ebony（不花钱）                                                                                                           | `uv run python tools/ebony_match.py --decider L1@senior --hands 100`                                                                  |
| 让 agent 加入你在网页上开的房间（自己的回合至少 10 秒，可用 `--min-turn-seconds` 改；agent 会说几句话、回丢东西，`--quiet` 关掉）                  | `uv run python tools/join_agents.py --room <房间号> --seats LLM,LLM,LLM --hands 3`                                                    |
| 房主在网页上添加 AI 时，由游戏服务器启动的座位程序（不用手动运行；自动调档见 D-40；所有房间 agent 共用每日花费上限 `--daily-budget`，默认 2 美元） | `uv run python tools/room_agent.py`                                                                                                   |

第一次使用时，把 `.env.example` 复制成 `.env`，填上 `OPENAI_API_KEY` 和
`MODEL`。`.env` 不进 git。

代码在 `mahjong_harness/`，测试在
`tests/`。所有命令都要在本文件夹里运行，因为这个包不安装，直接从文件夹里读取。各个文件的内容和测试结果见
[docs/agent-tools.zh.md](docs/agent-tools.zh.md) 第 9 节。

有几个测试和本地对局要用服务器的真实代码，需要 Node.js 和团队仓库的 `game/`
目录。团队仓库克隆在本文件夹旁边的 `mahjong-agent/` 时会自动找到，这时命令里的
`MAHJONG_GAME_DIR=...` 可以省略。没有它们时这两个测试会跳过，其余测试用
`tests/data/`
里录制好的数据照常运行。服务器的 `game/lib/` 变了之后，要重新录制。

## 文档

| 文档                                                               | 内容                                                                                              | 状态                |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- | ------------------- |
| [docs/RULES.zh.md](docs/RULES.zh.md)                               | 规则的本地镜像。以团队仓库根目录的 `RULES.zh.md` 为准。                                           | 镜像，不要在这里改  |
| [docs/decisions.zh.md](docs/decisions.zh.md)                       | 关键决定和考虑过的方案                                                                            | D-11 到 D-15 已接受 |
| [docs/architecture.zh.md](docs/architecture.zh.md)                 | harness 的组成部分、与服务器和适配器的接口、安全、配置、日志                                      | 提议 v0.4           |
| [docs/agent-tools.zh.md](docs/agent-tools.zh.md)                   | 服务器给的数据、能发回的消息、harness 的工具和测试                                                | 提议 v0.4           |
| [docs/agent/agent-behavior.zh.md](docs/agent/agent-behavior.zh.md) | agent 如何决策：闸门、分析器、并行小 agent、主 agent、运行控制                                    | 草稿 v0.4           |
| [docs/agent/agent-inputs.zh.md](docs/agent/agent-inputs.zh.md)     | 每种调用的提示词里放哪些事实、来源和完整例子                                                      | 提议                |
| [docs/evaluation.zh.md](docs/evaluation.zh.md)                     | 正确性关卡、强度、可靠性、配置比较                                                                | 提议 v0.4           |
| [docs/build-plan.zh.md](docs/build-plan.zh.md)                     | harness 的里程碑、依赖和风险                                                                      | 提议 v0.4           |
| [docs/team-questions.zh.md](docs/team-questions.zh.md)             | 给队友的 8 个问题，以及答复记录                                                                   | 未发送              |
| [docs/prompts/harness/](docs/prompts/harness/)                     | 负责人给 Claude 的主要要求，原话，按阶段分成 4 份；提 PR 时移到团队仓库的 `docs/prompts/harness/` | 由人维护            |
| [docs/archive/sichuan/](docs/archive/sichuan/)                     | 最早的四川麻将行为设计 v0.1（已被取代）                                                           | 归档                |
| [docs/references/](docs/references/)                               | 论文                                                                                              | —                   |

**阅读顺序：** 规则 → 决定 → 架构 → 工具接口 → 行为设计 → 评测 → 构建计划。

## 团队分工

| 部分                | 内容                                                                   | 状态                 |
| ------------------- | ---------------------------------------------------------------------- | -------------------- |
| 网页与服务器        | 网页客户端、游戏服务器、规则引擎、结算                                 | 已完成，在 `game/`   |
| 适配器              | 登录，保持 WebSocket，把快照交给 harness，把动作发给服务器             | 团队仓库里还没有代码 |
| harness（本文件夹） | 状态跟踪、闸门、分析器、并行小 agent、主 agent、校验器、运行控制、日志 | H0 到 H3 完成        |

## 待确认的事项

需要团队确认：

1. **服务器：** 4 个问题（[architecture.zh.md](docs/architecture.zh.md)
   第 5.4 节），其中"发牌时指定牌墙"决定评测能不能用同一副牌换座。本地评测已经不依赖它（D-32：在我们自己的引擎桥里固定随机源）；线上服务器的评测仍然需要。
2. **适配器：** 4 个问题（[architecture.zh.md](docs/architecture.zh.md)
   第 5.5 节），首先是适配器用什么语言。
3. **与团队设计文档的 4 处差异：**
   分角色的小 agent、闸门、主 agent、同时进行的调用数（[decisions.zh.md](docs/decisions.zh.md)
   的 D-14）。
4. **模型：** 具体用哪个便宜的 GPT 模型。
5. **不在 harness 范围里的规格项：** production
   harness 对照运行（FR-8）由谁负责。牌桌聊天（FR-12）有两个版本：固定台词，按局势触发（D-31）；聊天 agent，用语言模型写台词并回应真人，`CHAT=llm`
   打开（D-41，还没有用真实模型跑过）。

已经决定：harness 用 Python（D-12，2026-11-28）。服务器是 JavaScript，所以判胡和计分要移植一份，并用差分测试核对。

## 与课程的对应

| 课程内容      | 位置                                                           |
| ------------- | -------------------------------------------------------------- |
| 反馈回路      | 校验器和备用动作、与服务器账目对账、运行控制                   |
| 上下文管理    | 每次决策生成新的短提示词；记忆分事实、计算、推测三层           |
| 多 agent 协作 | 并行小 agent 加主 agent；每个座位一份独立的 harness            |
| 评测          | 基准机器人、同一副牌墙换座、配置比较、pass^3                   |
| 安全          | 座位隔离、提示词里没有用户名、不会发出非法动作、故障与攻击测试 |

## 说明

本文件夹目前仍叫
`mcr-mahjong-agent`，这是规则变更之前起的名字。放进团队仓库时会改成工作区的名字。
