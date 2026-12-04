# 旧版完整 harness 复跑

这是历史 100 局合计 +205 分的双 worker 完整策略。提示词版本为 h3.8。每个 worker 使用配置 B，常规决策使用
`gpt-5.4-nano-2026-03-17`，可胡时使用 `gpt-5.4-mini-2026-03-17`。固定赛程取
`friday-demo-v3` 的 25 副牌，每副轮换四个座位，对手为三名 Simple。

[`source-manifest.json`](source-manifest.json)
记录 35 个 Python 模块和 9 个评测源文件的指纹与出处。组合 SHA-256 为
`4502e2a029db6a40dcacccc1e07de9fb76ca44e7d02435662256d353ea72450f`，与历史比赛清单一致。

在此团队仓库的根目录运行以下离线命令，核对源码、模型配置和共享账本。

```powershell
node eval/runs/nano-old-full-repeat-100/run.mjs --check
```

以下命令启动或续跑此次付费复测。相同输出目录会复用已完成的对局。完成后运行第二条命令生成逐局统计。

```powershell
node eval/runs/nano-old-full-repeat-100/run.mjs --run
node eval/runs/nano-old-full-repeat-100/report.mjs
```

[复跑入口](../eval/runs/nano-old-full-repeat-100/run.mjs)
使用仓库现有的 Python 虚拟环境。它从本目录加载历史决策代码，通过[座位适配器](../eval/runs/nano-old-full-repeat-100/team_seat.py)向两个 worker 传入已验证的历史模型配置，沿用团队原有的 Friday 共享预算和凭据加载方式。凭据保留在原来的私有配置位置。`_eval/`
存放用于核对历史指纹的评测源码。

[查看 100 局对照报告](../harness_baseline/results/gpt-5.4-nano-old-full-repeat-100/comparison.md)。
