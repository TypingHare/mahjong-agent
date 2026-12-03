# 单个座位的工作进程

在 `harness/` 中用安装了本项目依赖的 Python 运行。预检不发送模型请求。

```sh
python -m mahjong_harness.fleet_worker local --preflight
python -m mahjong_harness.fleet_worker team --preflight
python -m mahjong_harness.fleet_worker claude --preflight
```

去掉 `--preflight` 后从标准输入读取 JSONL，每行是一个独立决定。控制器提供
`attemptId`、`seat`、`view`、`history`、`legalMoves`、`evidence`、
`deadlineAt`（Unix 毫秒）和 `budgetUsd`（**本次尝试**的美元上限）。
进程根据座位可见历史重建状态，复核合法动作，并返回完整排序、说明、公开事件引用和本次用量。
任意错误作废本次提案；如返回 `usage: null`，控制器保留预留费用，交由操作员核对。
向供应商发送请求之前的拒绝记零费用；已有用量回执的失败仍计费。

| 模式 | 实际算法与准备 |
| --- | --- |
| `local` | 无需密钥，使用团队的手牌进度与危险度排序。用于离线验收。 |
| `team` | 使用团队的 B 配置（一个完整决策 agent），从私有 `harness/.env` 或 `MAHJONG_HARNESS_ENV` 读取配置，复用评测器校验过的模型、价格、输出上限与请求级预留。每个工作进程独立，根据当前快照和可见历史决策，不发起额外的后台观察调用。 |
| `claude` | 设置 `ANTHROPIC_API_KEY` 与 `FLEET_CLAUDE_VERSION`（已安装的原生 Claude Code 精确版本）。支持用 `FLEET_CLAUDE_BIN` 指定可执行文件。模型固定为 `claude-haiku-4-5-20251001`。程序先核对版本与 CLI 能力，再以非交互方式在独立临时目录运行，关闭工具、MCP、指令发现与会话保留。 |

团队模型给出至多三个首选动作；其余合法动作按团队的确定性评分补全。生产 harness 使用相同的候选解释与补全规则。只有模型实际引用的合法公开事件才作为引用返回，团队 B 原有回答没有结构化事件 ID，引用栏留空。

团队实验可把预检的 `version` 传为 `FLEET_TEAM_FINGERPRINT`，每次发起请求前复核模型、价格和运行参数。

Claude Code 的 `--max-budget-usd` 是工具估算值。每次尝试使用一次性本地代理，仅允许一个标准文本 Messages 请求，固定供应商、模型和 1,024 个输出 token 的上限。Claude 进程只获得临时本地凭据。上游请求剔除工具、缓存标记和其他计费选项。按 200,000 输入 token、每百万输入 token 2 美元、每百万输出 token 5 美元保守预留 **0.40512 美元**，成功后记录 CLI 的实际用量与估算金额。版本或定价方案变化须重审再启用。详见 [Claude Code CLI 参考](https://code.claude.com/docs/en/cli-reference)、[非交互模式](https://code.claude.com/docs/en/headless) 与 [模型价格](https://platform.claude.com/docs/en/about-claude/pricing)。

运行 `python -m pytest -q tests/test_fleet_workers.py` 可测试三个接口、预算与隔离。测试只访问本机回环地址，模拟两个付费服务。真正的模型质量和响应时间需要另行进行获准的付费试验。
