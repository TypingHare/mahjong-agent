# 归档：最早的四川麻将行为设计 v0.1

这个文件夹保存项目最早的 agent 行为设计。它写于团队确定 `RULES.zh.md` 之前，其中的规则细节和计分默认值与现在的规则不完全一致。

只供参考，不要按它来实现。现行设计是 [agent-behavior.zh.md](../../agent/agent-behavior.zh.md)（v0.3），现行规则是 [RULES.zh.md](../../RULES.zh.md)。

| 文件 | 内容 |
|---|---|
| `agent-behavior-v0.1.md` | 行为设计 v0.1（英文） |
| `agent-behavior-v0.1.zh.md` | v0.1 的中文版 |

沿用到现行设计里的想法：

- 代码算数，LLM 判断：确定性的工具计算合法动作和数字，LLM 只选一个动作。
- 校验器加代码兜底。
- 危险度分数、有效进张，以及"同一副牌换座位"的评测方式。

四川麻将阶段的调研笔记：

- 没有公开的血战到底·换三张 agent 基准。最接近的论文是 Gao & Li 2021（`../../references/gao-li-2021-bloody-mahjong.pdf`），它只在非公开数据上报告了模仿准确率。
