# Meta-Harness 论文复现与 PenguinHarness 插件技术报告

[English Version](reproduction-report.md)

> **参考论文**：*Meta-Harness: End-to-End Optimization of Model Harnesses*（Yoonho Lee 等，斯坦福大学，2026；[arXiv:2603.28052](https://arxiv.org/abs/2603.28052)；[项目主页](https://yoonholee.com/meta-harness/)；上游开源仓库：[`stanford-iris-lab/meta-harness`](https://github.com/stanford-iris-lab/meta-harness)，校验提交 `f805ad3` / `8123ccabe2b19fa1123090b2e5f1bacc20963ce8`）。  
> **插件产物**：`meta-harness-rsi-toolkit`（遵循 RFC-0003 的 PenguinHarness RSI 插件；源码仓：[`fanggejiaba/meta-harness-rsi-toolkit`](https://github.com/fanggejiaba/meta-harness-rsi-toolkit)；社区插件索引 PR：[`Prism-Shadow/penguin-harness-plugins#102`](https://github.com/Prism-Shadow/penguin-harness-plugins/pull/102)；社区任务：[`Prism-Shadow/penguin-harness-community#58`](https://github.com/Prism-Shadow/penguin-harness-community/issues/58)）。  
> **报告日期**：2026-12-08

---

## 摘要

本文系统报告了 **Meta-Harness**（Lee et al., 2026）的端到端实证复现，以及将其封装为与具体数据集解耦的标准 **RFC-0003** PenguinHarness 递归自进化（RSI）插件（`meta-harness-rsi-toolkit`）的工程验证。验证覆盖两条互补的真实 Harbor 容器闭环：

1. **闭环 B — TerminalBench-2（89 题，原论文 §4.3 源码演化赛道）**：以完全未改动的上游 `agents/baseline_kira.py`（SHA-256 `e06b9273e2b9...`）为起点，执行 **9 轮全自动外层代码演化**（`Proposer = Claude Opus 4.6`, `effort = max`；`Solver = AWS Bedrock Claude Haiku 4.5`；零人工改代码）。在全程零人工干预下，文件系统 Proposer 从原始轨迹中自主定位了 `baseline_kira.py` 的纯文本空转死循环故障（`23.60%`，21/89），并独立演化出三层正交结构机制——`tool_choice="required"`（Iter 1）、带外 base64 `write_file` 工具（Iter 4）与单轮锁存完工确认（Iter 5）——将通过率提升至 **`35.96%`（`32/89`；较 KIRA 基线提升 `+12.36 pp`，精确双侧 McNemar 检验 Iter 5 `p = 0.0074`、Iter 4 `p = 0.0192`；较 `terminus2-baseline` `28.09%` 提升 `+7.87 pp`）**，同时将 Solver 成本降低 **`-81.5%`**（`$347.84 → $64.26`）、平均轮次降低 **`-72.3%`**（`351.5 → 97.4`）。Iter 1–9 的并集覆盖率达到 **`52/89`（`58.43%`）**。
2. **闭环 A — PenguinHarness 插件多组件 Agent State 演化（`Stage A1` + 官方全量 6 组 `GDPevo-essential`）**：在 `Harbor 0.23.0` + `penguin_agent:PenguinAgent` 上运行 `meta-harness-rsi-toolkit`（`profile: deep-evo`, `T = 2, P = 2`，冻结 `deepseek/deepseek-flash`, `thinking = max`，**全部 66 次 Harbor 评测零异常**），6 个独立业务场景共 30 道盲测题的总均分从 **`57.23 → 70.13`（`+12.89` 分 / 相对提升 `+22.5%`；5/6 场景上涨；逐题 20 升 / 4 平 / 6 降）**，其中 `engineering-portfolio-analytics`（`+34.09`）与 `coverage-review`（`+18.00`）同时实现盲测成本 `-55%` 与 `-32%` 的大幅下降。本机 `PenguinHarness v0.2.21` 三角色隔离联调进一步实测验证了 `hooks/guard.mjs` 的论文 Table-8 遥测（**142 次核验文件读取**，中位数 `44` 份/轮，**硬拦截 3 次真实防泄漏越界访问**）。

---

## 1. 复现实验协议与科研忠实度

### 1.1 与原论文上游参数的对齐核查（闭环 B：TerminalBench-2）

为保证严格可复现性，实验锁定 `stanford-iris-lab/meta-harness`（`reference_examples/terminal_bench_2/meta_harness.py`）的全部核心配置，并严格执行 **零干预不变量**（全程未手工修改 `baseline_kira.py`、任何 Proposer 生成的 `agents/*.py`、`evolution_summary.jsonl` 或 `frontier_val.json`）。

| 维度 | 原论文设置（Lee et al., 2026） | 本次复现设置（闭环 B） | 对齐状态 |
| :--- | :--- | :--- | :--- |
| 评测基准 | TerminalBench-2（89 道 Docker 终端任务） | 完全相同的 89 题（`terminal-bench-2-0`） | 严格一致 |
| 初始 Harness（`H0`） | `agents/baseline_kira.py`（`TerminusKira`） | 未改动 `baseline_kira.py`（`SHA-256: e06b9273e2b9...`） | 严格一致 |
| Proposer（`P`） | Claude Code + `Claude Opus 4.6`（`max`） | Claude Code + `global.anthropic.claude-opus-4-6-v1`（`max`） | 严格一致 |
| 冻结 Solver（`M`） | `Claude Haiku 4.5` | `bedrock/global.anthropic.claude-haiku-4-5-20251001-v1:0` | Bedrock 推理端点 |
| 外层演化轮数（`T`） | 10 轮（每轮 1 候选） | **完整跑完 9 轮**（前沿收敛后按阶段决策在 Iter 10 8/89 处停机） | 完成 9/10 轮 |
| 单轮外层超时上限 | `HARBOR_TIMEOUT_SECONDS = 28800`（8h） | `28800s`（Iter 4–9；Iter 2–3 曾临时使用 `14400s`，见下透明说明） | 已恢复原论文 8h |
| Harbor 并发度 | 多容器并行 | `--concurrent 4`（匹配远端 4 vCPU / 15 GiB 硬件上限） | 硬件最优匹配 |
| 单题重复次数（`R`） | 搜索 2-trial；Table 7 终评 5-trial | **`--trials 1`**（唯一经批准的算力适配） | 显式声明的唯一改动 |
| 人工修补候选代码 | 无 | **零次**（100% 由 Proposer 自主产出） | 严格一致 |

### 1.2 实验卫生与基础设施根因透明说明

为确保科学严谨，以下两项运行期环境事实在报告中予以完整披露：

1. **容器 `.venv/harbor/trial/trial.py` 遗留 `4×` 超时热补丁（Phase 0 与 Iter 1–9 口径差异）**：
   - 在 Phase 0 基线跑完后，通过逐文件比对 `harbor-0.18.0.dist-info/RECORD` SHA-256，我们发现容器内预先存在一处他人留下的热补丁：`_eff_timeout = max(timeout_sec * 4.0, 3600.0)`，将 15 分钟题目拉长至 60 分钟，导致 `kira-baseline` 的空转死循环被放大至 `$347.84` / `10.3h`（`616.9m`）。
   - 在 Iter 1–9 期间，我们已将 `trial.py` 彻底还原为 **100% 原版 `harbor==0.18.0`（标准 `1.0×` 单题超时）**，仅保留 `tmux_session.py` 中切换 GCP 东京 apt 镜像源的无害网络修复。
   - **偏差方向说明**：原版 `1.0×` 超时比 Phase 0 的 `4×` 超时**更严格**；换言之，Iter 1–9 是在更紧的单题时间预算下取得了 `+12.36 pp` 的净提分。`$347.84` 基线成本同时受“纯文本死循环漏洞（占 `93.9%`）”与“旧 `4×` 超时”双重放大，此处明确标注为上界参考。
2. **Iter 2–3 临时 `4h` 截断与 Iter 4–9 恢复原论文 `8h`**：
   - Iter 2（`enhanced_methodology_prompt`）在临时 `14400s`（4h）上限处提前记账为 `32.1%`，但后台收尾后磁盘上 89 题全部写完（实得 `30/89 = 33.71%`）；Iter 3 落盘完成 `87/89`（`27/89 = 30.34%`）。
   - Iter 4 起，我们将 `scripts/run_eval.sh` 末尾改为 `exec "${CMD[@]}"`（杜绝子进程残留）并恢复原论文 `28800s`（8h）上限；此后 Iter 4–9 全部干净跑满 `89/89`，且整个实验全程 **Bedrock 限流报错数为 `0`**。

---

## 2. 闭环 B 实测结果：TerminalBench-2（89 题，9 轮完整演进）

### 2.1 完整演进总表（Iter 0–9）

下表磁盘实测指标均直接聚合自每个 Job 下 89 份真实 Harbor `result.json`（零人工插值）；Proposer 费用与耗时直接取自 `claude_sessions/*/meta.json`。

| 轮次 | 候选 Agent 名称 | 相对 `H0` 代码改动 | 磁盘实测通过率 (`N=89`) | 日志记账分 | 异常分布（`超时 / 上下文溢出 / 运行时 / 判分超时`） | Solver 费用 (USD) | 平均轮次 | 缓存命中率 | 单题均时 | Proposer 费用 / 耗时 |
| :-: | :--- | :---: | :---: | :---: | :--- | :---: | :---: | :---: | :---: | :---: |
| 0 | `kira-baseline`（`H0`）[^1] | `0`（`1185L`） | `21/89` (`23.60%`) | `23.60%` | `46`（`11 / 14 / 20 / 0` + `1 Block`） | `$347.84` | `351.5` | `99.69%` | `1571.1s` | — |
| 0 | `terminus2-baseline`[^1] | — | `25/89` (`28.09%`) | `28.10%` | `6`（`6 / 0 / 0 / 0`） | `$87.30` | `104.1` | `99.33%` | `999.1s` | — |
| 1 | `force_tool_choice_required` | `+1 / -0` | `30/89` (`33.71%`) | `33.70%` | `10`（`5 / 0 / 5 / 0`） | `$72.37` | `101.8` | `98.34%` | `553.3s` | `$7.48` / `6.0m` |
| 2 | `enhanced_methodology_prompt`[^2] | `+2 / -1` + 模板 | `30/89` (`33.71%`) | `32.10%` | `13`（`8 / 2 / 2 / 1`） | `$77.83` | `104.6` | `98.49%` | `592.3s` | `$4.94` / `7.4m` |
| 3 | `single_shot_completion`[^2] | `+27 / -33` | `27/89` (`30.34%`) | `30.30%` | `9`（`7 / 1 / 0 / 1`） | `$56.80` | `89.9` | `98.19%` | `512.6s` | `$8.25` / `14.1m` |
| **4** | **`write_file_tool`** *(前沿首达)* | **`+247 / -35`** | **`32/89` (`35.96%`)** | **`36.00%`** | **`9`（`7 / 1 / 1 / 0`）** | **`$72.67`** | **`108.9`** | **`98.45%`** | **`603.6s`** | `$10.88` / `24.9m` |
| **5** | **`latch_pending_completion`** *(帕累托最优)* | **`+257 / -35`** | **`32/89` (`35.96%`)** | **`36.00%`** | **`11`（`9 / 0 / 1 / 1`）** | **`$64.26`** | **`97.4`** | **`98.34%`** | **`565.4s`** | `$9.84` / `5.9m` |
| 6 | `read_file_tool_idle_nudge` *(帕累托前沿)* | `+352 / -35` | `31/89` (`34.83%`) | `34.80%` | `10`（`7 / 0 / 3 / 0`） | `$60.34` | `93.3` | `98.26%` | `556.4s` | `$8.27` / `9.1m` |
| 7 | `auto_wait_coalesce` *(帕累托最低价)* | `+313 / -38` | `30/89` (`33.71%`) | `33.70%` | `41`（`38 / 0 / 2 / 1`） | **`$37.02`** | **`66.6`** | `97.19%` | `1063.0s` | `$9.33` / `10.8m` |
| 8 | `minimal_confirmation_prompt` | `+259 / -50` | `26/89` (`29.21%`) | `29.20%` | `20`（`15 / 0 / 3 / 2`） | `$77.58` | `111.9` | `98.58%` | `606.6s` | `$6.65` / `9.7m` |
| 9 | `headtail_truncation` | `+284 / -44` | `27/89` (`30.34%`) | `30.30%` | `12`（`5 / 1 / 5 / 0` + `1 Value`） | `$74.13` | `107.9` | `98.51%` | `576.7s` | `$7.92` / `10.5m` |

[^1]: Phase 0 基线运行于还原 `.venv/harbor/trial/trial.py` 遗留 `4×` 超时补丁之前；`terminus2-baseline` 磁盘完成 `87/89`（`25/89 = 28.09%`，`25/87 = 28.74%`）。
[^2]: Iter 2–3 运行于临时 `4h` 截断期；Iter 2 磁盘最终写完 `89/89`（`30/89 = 33.71%`），Iter 3 落盘 `87/89`（`27/89 = 30.34%`）。

- **全周期开销独立核算（Iter 1–9）**：
  - **演化期 Solver 评测费（Iter 1–9，每轮 89 题）**：`$593.00`（加 9 次单题冒烟校验 `$4.41` 合计 `$597.41`；Phase 0 两条基线 `$435.14`）。
  - **Opus 4.6 Proposer 提案费（Iter 1–9）**：合计 **`$73.55`**，总耗时 `98.4 分钟`（单轮均值 `$8.17` / 中位数 `$8.25`）——**外层搜索提案开销仅占总演化开销的 `11.0%`**。
  - **API 稳定性**：全流程 `980+` 次 Harbor 试验中，**Bedrock 限流报错数为 `0`**。

```mermaid
xychart-beta
    title "TerminalBench-2 演进通过率曲线（Iter 0–9，N=89，Haiku 4.5）"
    x-axis ["KIRA H0", "Term2", "It1", "It2", "It3", "It4*", "It5*", "It6", "It7", "It8", "It9"]
    y-axis "通过率 (%)" 20 --> 40
    line [23.60, 28.09, 33.71, 33.71, 30.34, 35.96, 35.96, 34.83, 33.71, 29.21, 30.34]
```

### 2.2 配对统计显著性检验（精确双侧 McNemar 检验，`N = 89`）

由于所有候选版本都在完全相同的 89 道任务上配对评测，我们对不一致翻盘对（`+新过题` vs. `-回退题`）执行精确双侧 McNemar 二项检验：

| 对比演进路径（`起点 → 目标`） | 过题数变化 | 净增益 | 翻盘对（`+增 / -减`） | 精确 McNemar `p` 值 | 统计结论 |
| :--- | :---: | :---: | :---: | :---: | :--- |
| `kira-baseline` → `force_tool_choice_required`（Iter 1） | `21 → 30` | `+9` (`+10.11 pp`) | `+13 / -4` | **`0.0490`** | 统计显著（`p < 0.05`） |
| `kira-baseline` → `write_file_tool`（Iter 4） | `21 → 32` | `+11` (`+12.36 pp`) | `+15 / -4` | **`0.0192`** | 统计显著（`p < 0.02`） |
| `kira-baseline` → `latch_pending_completion`（Iter 5） | `21 → 32` | `+11` (`+12.36 pp`) | `+13 / -2` | **`0.0074`** | **高度显著（`p < 0.01`）** |
| `terminus2-baseline` → `write_file_tool`（Iter 4） | `25 → 32` | `+7` (`+7.87 pp`) | `+11 / -4` | `0.1185` | 正向优势（受 1-trial 检验功效限制） |
| `terminus2-baseline` → `latch_pending_completion`（Iter 5） | `25 → 32` | `+7` (`+7.87 pp`) | `+14 / -7` | `0.1893` | 正向优势（受 1-trial 检验功效限制） |
| `write_file_tool`（Iter 4）→ `latch_pending_completion`（Iter 5） | `32 → 32` | `0` (`0.00 pp`) | `+6 / -6` | `1.0000` | 精度持平，成本降 `-11.6%` |

### 2.3 精度–成本帕累托前沿与并集互补天花板

在全部 11 个实测版本中，**恰有 3 个演化候选构成非支配“精度 × 成本”帕累托前沿**（三者均严格支配两条基线与 Iter 4）：

1. **`Iter 5: latch_pending_completion`** — **`32/89`（`35.96%`）@ `$64.26`**（均值 `97.4` 轮、`9.43M` 上下文 Token）——*在打平最高分的同时，较 `Iter 4: write_file_tool`（`$72.67`、`108.9` 轮）节省 `-11.6%` 费用与 `-10.6%` 轮次，且相对基线仅回退 2 题。*
2. **`Iter 6: read_file_tool_idle_nudge`** — **`31/89`（`34.83%`）@ `$60.34`**（`93.3` 轮、`8.86M` Token）。
3. **`Iter 7: auto_wait_coalesce`** — **`30/89`（`33.71%`）@ `$37.02`**（`66.6` 轮、`4.49M` Token——**较基线省钱 `-89.4%`**，单题均价仅 `$0.416`）。

**任务互补性与剩余提升空间**：
- **演化并集（Iter 1–9）**：**`52 / 89`（`58.43%`）** 的题目至少被某一代演化 Harness 攻克。
- **全局并集（Iter 0–9）**：**`54 / 89`（`60.67%`）**。
- **难度分层**：`13 / 89`（`14.6%`）在 Iter 1–9 每一轮均稳定通过；`35 / 89`（`39.3%`）在全部 11 轮均未攻克；其余 `41 / 89`（`46.1%`）属于对 Harness 机制高度敏感的翻盘区间。

---

## 3. 机制消融、逐题案例归因与斯坦福官方 Oracle 机制对比

### 3.1 Proposer 自主发现的三层核心胜出机制

1. **第一层 — 强制工具调用约束（`Iter 1: force_tool_choice_required`，`+1 / -0` 行）**：
   - *Proposer 轨迹诊断*：未改动的 `baseline_kira.py` 在 Haiku 4.5 输出纯文本总结而未调用 `task_complete` 时，第 392 行仅回复 `"WARNINGS: Your response contained no tool calls. Please use execute_commands to run commands."` 却未提及 `task_complete`。这在 `56/89` 道题中引发了 **`19,068` 次告警空转（耗费 `$326.78 / $347.84 = 93.9%` 的基线成本）**、`14` 次 `ContextLengthExceededError` 以及 `20` 次 `tmux` 崩溃。
   - *自主修复*：在 `litellm.acompletion` 参数中仅增加 1 行 `"tool_choice": "required"`。
   - *因果效果*：通过率一步跃升 `+10.11 pp`（`21 → 30`，`p = 0.0490`），上下文溢出 **`14 → 0` 彻底清零**，运行时崩溃 **`20 → 5`**，费用 **`-79.2%`**，平均轮次 **`-71.0%`**。
   - *典型翻盘题（`+13 / -4`）*：`cancel-async-tasks`、`code-from-image`、`constraints-scheduling`、`distribution-search`、`feal-differential-cryptanalysis`、`fix-ocaml-gc`、`kv-store-grpc`、`largest-eigenval`、`mailman`、`overfull-hbox`、`pytorch-model-recovery`、`sanitize-git-repo`、`tune-mjcf`。

2. **第二层 — 带外原子写文件工具（`Iter 4: write_file_tool`，相对 Iter 1 `+247 / -35` 行）**：
   - *Proposer 轨迹诊断*：经由交互式 `tmux send-keys` 发送长多行源码极易发生按键截断、Shell 转义破坏与 heredoc 界定符错乱。
   - *自主修复*：新增第 4 个原生工具 `write_file(file_path, content)`，通过 `environment.exec` 以 base64 编码直写容器文件系统（自带 `mkdir -p`），彻底绕开 tmux 键入转义。
   - *因果效果*：将通过率从 `30/89` 推至最高前沿 **`32/89`（`35.96%`，相对基线 `p = 0.0192`）**，`RuntimeError` 降至仅 `1` 例。
   - *较 Iter 1 新解锁任务（`+9 / -7`）*：`count-dataset-tokens`、`crack-7z-hash`、`extract-elf`、`git-multibranch`、`hf-model-inference`、`openssl-selfsigned-cert`、`reshard-c4-data`、`sqlite-with-gcov`、`winning-avg-corewars`——高度集中在多文件脚本、编译构建与复杂配置合成类题目。

3. **第三层 — 单轮锁存完工确认闸门（`Iter 5: latch_pending_completion`，相对 Iter 4 仅 `+10` 行）**：
   - *Proposer 轨迹诊断*：在 `baseline_kira.py` 与 `write_file_tool.py` 中，只要模型在首次调用 `task_complete` 后执行了任何核查命令，框架就会重置 `self._pending_completion = False`，导致反复触发 3–6 轮冗余确认循环。
   - *自主修复*：移除 `image_read`、`write_file` 与 `execute_commands` 三条分支中的重置语句，使首次 `task_complete` 后状态锁存（严格封顶为 **1 轮复核 / 最多 2 次 `task_complete`**）。
   - *因果效果*：稳定追平 **`32/89`（`35.96%`）** 且取得**相对基线最强的统计显著性（`+13 / -2`，`p = 0.0074`）**，同时再省 **`-11.6%` 费用**（`$72.67 → $64.26`）、**`-10.6%` 轮次**（`108.9 → 97.4`），上下文溢出归零。

### 3.2 高价值负向与权衡消融（Iter 2, 3, 6, 7, 8, 9）

| 轮次 | 候选方案 | 成绩与费用 | 轨迹归因提炼出的关键经验 |
| :-: | :--- | :---: | :--- |
| 2 | `enhanced_methodology_prompt` | `33.71%` @ `$77.83` | 冗长的 5 段式方法论提示增加了费用（`+$5.46`）却未超越 1 行 `tool_choice="required"`，印证**在轻量 Solver 上结构性框架改动远胜提示词堆砌**。 |
| 3 | `single_shot_completion` | `30.34%` @ `$56.80` | 完全取消完工二次确认导致提前误判收尾（较 Iter 4/5 跌 `-5.62 pp`）。结合 Iter 4 与 Iter 5 构成清晰三点消融：**1 轮锁存复核（`35.96% @ $64.26`）> 无界重置复核（`35.96% @ $72.67`）> 0 轮直接完工（`30.34%`）**。 |
| 6 | `read_file_tool_idle_nudge` | `34.83%` @ `$60.34` | 新增 `read_file` 工具（通过 tmux 执行 `cat -n \| head`）与空转提醒，成为干净的帕累托中段点（较 Iter 5 省 `-6.1%` 费用，少过 1 题）。 |
| 7 | `auto_wait_coalesce` | `33.71%` @ `$37.02` | 框架层每 10s 自动轮询终端而不调 LLM，把费用压到全场最低 **`$0.42`/题（`-89.4%`）**、轮次降至 `66.6`，但把交互阻塞命令锁死在轮询里，导致 `AgentTimeoutError` 从 `9 → 38`。加设 60s 轮询上限是显而易见的后续改进。 |
| 8 | `minimal_confirmation_prompt` | `29.21%` @ `$77.58` | 删去完工确认提示中的完整任务说明与检查清单导致大跌 `-6.75 pp` 且费用反升，说明 Haiku 4.5 在单轮复核时强依赖结构化清单锚定。 |
| 9 | `headtail_truncation` | `30.34%` @ `$74.13` | 把 KIRA 原先 30KB 尾部截断压缩为 4KB 头 + 16KB 尾（总计 20KB）后回落 `-5.62 pp`，证明编译/测试类长日志更依赖完整的 30KB 尾部上下文。 |

### 3.3 与斯坦福论文公开最优产物（`terminus-kira-env-bootstrap`）的机制对照

我们将斯坦福公开的论文最优进化产物（`/workspace/comparison_runs/meta_harness_evolved_oracle.py`，`1291` 行，较 `baseline_kira.py` 增 `+106` 行）在演化期间严格隔离在实验目录之外，赛后对其进行了完整源码 Diff 对照：

| 机制维度 | 斯坦福论文公开 Oracle（`terminus-kira-env-bootstrap`，Table 7 `37.6%`, 5-trial） | 本次独立零干预演化（`latch_pending_completion`，`35.96%`, 1-trial） | 机制关系 |
| :--- | :--- | :--- | :--- |
| API 工具调用约束 | 未改动（无 `tool_choice="required"`） | **`tool_choice="required"`**（在 Bedrock Haiku 4.5 上 `+10.11 pp` / 省 `-79.2%`） | 正交互补 |
| Turn-0 环境快照预采 | **`_gather_env_snapshot()`**（15s 单次复合命令采集 `pwd`、`/app/` 目录、语言版本、包管理器与内存） | Iter 1–9 尚未探索此轴 | **可直接叠加！** |
| 原生文件读写工具 | 保持原 3 工具（`execute_commands` / `task_complete` / `image_read`） | **第 4 工具 `write_file`**（带外 base64 `environment.exec` 直写） | 正交互补 |
| 完工确认状态机 | 保持原无界重置双确认 | **单轮锁存 `_pending_completion`**（降本 `-11.6%` / 减轮 `-10.6%`） | 正交互补 |
| 基础设施退避重试 | 扩大 tenacity 重试（`5 → 10` 次，上限 `4s → 30s`） | 默认 `5` 次重试（Bedrock 全程 `0` 限流） | 正交互补 |

**核心科研发现**：由于 Meta-Harness 是在真实运行时轨迹驱动下的开放代码空间搜索，两次独立实验在不同推理后端上各自发现了**完全不重叠、高度正交的机制栈**。将我们的三层结构栈（强制工具调用 + 带外 `write_file` + 单轮锁存确认）与斯坦福的 Turn-0 `_gather_env_snapshot()` 组合，构成极具潜力的下一阶段叠加假设。

---

## 4. 论文 Table-8 文件系统检索遥测审计

Meta-Harness（论文 §4.3，Table 8）的核心主张在于：赋予 Proposer 对完整未压缩历史代码、得分与原始轨迹的文件系统直访能力，使其能进行跨代非马尔可夫因果归因。我们同步审计了**两条闭环**的实测文件系统访问记录：

| 指标（对应论文 Table 8 字段） | 闭环 B：TB2 Opus 4.6 Proposer（`claude_sessions/`，Iter 1–9） | 闭环 A：Stage A1 `hooks/guard.mjs` 本机 Seatbelt 实测（`T=2, P=2`） |
| :--- | :---: | :---: |
| 观测到的 Proposer 迭代轮数 | `9` | `3` |
| 直接文件读取 / 搜索总次数 | **`205`**（`Read`/`Grep`/`Glob` 及显式路径） | **`142`** 次经 `pre_tool_use` 核验的读操作 |
| 单轮直接读文件数（中位数 [范围]） | `14` [`11–31`] + **`38` 次 Python/Bash 批量轨迹挖掘脚本**[^3] | **`44`** [`35–54`] |
| 跨代检视的不同历史版本数 | **`11 / 11`**（覆盖 100% 已归档候选） | **`5`** 个历史版本 |
| 分类占比：Harness 源码 | `64.9%`（`133`） | 覆盖 `v1..v4` 全源码 |
| 分类占比：原始执行轨迹与结果 | `19.5%`（`40` 次直读 + `38` 次批量脚本） | 完整未压缩轨迹 |
| 分类占比：得分汇总与前沿 | `14.1%`（`29`） | `evolution_summary.jsonl` 与 `frontier_val.json` |
| 实时防泄漏硬拦截次数（`decision: "deny"`） | `0`（目录物理隔离） | **`3`** 次真实越界尝试在 macOS Seatbelt 中被硬拦截 |
| Proposer 总成本 / 总时长 | `$73.55` / `98.4 分钟`（均价 `$8.17`/轮） | PenguinHarness 会话独立记录 |

[^3]: 在闭环 B 中，Claude Code 广泛调用 `Agent` 子智能体执行了 **38 条 Python/Bash 批量轨迹脚本**，单条脚本即可横扫数百份 Harbor `result.json`、`trajectory.json`、`terminus_2.pane` 与 `verifier/test-stdout.txt`（仅 Iter 2 就执行了 17 次 Bash 轨迹脚本），因此纯 `Read` 工具计数（`14`/轮）远低于其通过 Shell 管线实际读取的轨迹语料量。

---

## 5. 闭环 A 实测结果：PenguinHarness RFC-0003 插件验证

为验证我们的 **RFC-0003** 插件（`meta-harness-rsi-toolkit`）严格遵守「算法与数据解耦」不变量且能跨基准通用迁移，我们在两个完全独立于 TB2 的 PenguinHarness 基准上实测了 **Level 2 多组件 `harness_mode: state`**（`harness.md` + 辅助 `scripts/` + 子 Skill + 无状态 `hooks/mh-target/`）。

### 5.1 官方全量 6 组 `Prism-Shadow/gdpevo-essential` 场景（30 道盲测题）

实验协议：`Harbor 0.23.0` + `penguin_agent:PenguinAgent`，`penguin-cli@0.2.13`，冻结 `deepseek/deepseek-flash`（`thinking = max`），锁定 `Prism-Shadow/gdpevo-essential@5f1657ba`，`profile: deep-evo`，`T = 2, P = 2`，**全部 66 次 Harbor 评测零异常**。

| 业务场景（`gdpevo-essential`） | 基线（5 题盲测） | 训练集（`deep-evo`） | 冻结进化体（5 题盲测） | 绝对提分 | 相对增幅 | 基线 / 进化盲测费 | 冻结 `agent_state_tar` SHA-256 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| `service-ticket-resolution` (`tg003`) | `55.52` | `94.12` | **`75.39`** | **`+19.86`** | `+35.8%` | `$0.27` / `$0.28` | `72bb0f6e289c...` |
| `financial-control` (`tg005`) | `49.20` | `100.00` | **`55.66`** | **`+6.46`** | `+13.1%` | `$0.27` / `$0.51` | `94903a24281a...` |
| `portfolio-management` (`tg010`) | `74.61` | `90.49` | **`77.34`** | **`+2.73`** | `+3.7%` | `$0.51` / `$0.58` | `7a1abdeba0a6...` |
| `coverage-review` (`tg014`) | `55.00` | `94.85` | **`73.00`** | **`+18.00`** | `+32.7%` | `$0.28` / `$0.19` | `2919c47f4eaf...` |
| `court-clerk-operations` (`tg018`) | `57.64` | `88.76` | `53.87` | `-3.77` | `-6.5%` | `$0.35` / `$0.51` | `b6b3dc68c28c...` |
| `engineering-portfolio-analytics` (`tg024`) | `51.42` | `100.00` | **`85.51`** | **`+34.09`** | `+66.3%` | `$0.33` / `$0.15` | `eb82c317fa5e...` |
| **6 场景总均分（30 道盲测题）** | **`57.23`** | **`94.70`** | **`70.13`** | **`+12.89`** | **`+22.5%`** | **`$2.01` / `$2.21`** | 训练总费：`$2.82` |

- **盲测逐题分布**：30 道未见测试题中 **20 题提分 / 4 题持平 / 6 题回退**（5/6 场景取得正收益）。
- **提分与降本双赢**：在增幅最大的两组（`engineering-portfolio-analytics` `+34.09`、`coverage-review` `+18.00`）上，进化出的 Level 2 确定性脚本同时将盲测费用降低 **`-55%`** 与 **`-32%`**，墙钟耗时缩短 **`-74%`** 与 **`-35%`**。
- **失败归因反哺插件宪法**：复盘 `court-clerk-operations-test-001` 与 `financial-control-test-005` 的回退后发现，进化脚本在未见表结构上采取了硬失败策略，该发现直接沉淀为 `references/proposer.md` 的第 6 条硬宪法（**Fail-Open 确定性工具原则**）。

### 5.2 Stage A1：本机 PenguinHarness `v0.2.21` 三角色隔离与防泄漏实测

在本机 `PenguinHarness v0.2.21` 端到端运行三角色隔离架构（`mh_organizer_v3 → mh_optimizer → mh_demo_agent`，Target `deepseek/deepseek-flash` `low`，Proposer `penguin-go/deepseek-v4-pro` `high`，`profile: deep-evo`，`T = 2, P = 2`，6 题 `meta-harness-context-bench`）：
- **自主演化曲线**：`v1 H0 = 98.00 (11.0s)` → `v2 two_stage_provenance_index = 98.67 (+0.67)` → **`v4 full_keypath_config_citation = 99.33 (+1.33, 9.8s，全部 4 个候选因果预测命中率 hit_rate = 1.0)`**。
- **运行时护栏实证**：`hooks/guard.mjs` 完整记录了 **142 次合法文件读取**，并在 macOS Seatbelt 沙箱中硬拦截了 **3 次真实越界防泄漏访问（`decision: "deny"`）**。

---

## 6. Shared RSI Community RFC 标准对齐与本地复现资产

项目全部交付物与 `https://club.penguin.ooo/zh/rfcs/` 规范体系的精准映射如下：

| 社区 RFC 标准 | 对应交付角色 | 目标仓库与目录 | 当前就绪状态 |
| :--- | :--- | :--- | :--- |
| **[RFC-0003 Plugin](https://club.penguin.ooo/zh/rfcs/rfc-0003-plugin/)** *(核心主交付 — 任务 `#58`)* | 与数据集完全解耦的 Meta-Harness RSI 算法插件（`SKILL.md`、`scripts/mh-*.mjs`、`hooks/guard.mjs`、`workbenches/meta-harness-explorer`、`ifaces.json`） | `fanggejiaba/meta-harness-rsi-toolkit` → `Prism-Shadow/penguin-harness-plugins` | `v0.3.0` 已在 `PR #102` 待审；本机 `v1.0.0` 候选代码已通过 `39/39` 单测（含升级版 `sync-harbor` 与 `RFC-0002 v1.2.0` 导出） |
| **[RFC-0002 Evaluation](https://club.penguin.ooo/zh/rfcs/rfc-0002-evaluation/)** *(实验分数归档)* | 结构化分阶段/逐题实验档案（`meta_info.yaml`、`train-k/`、`test/summary.yaml`、`test/attempt-1.yaml`），通过 `algorithm: meta-harness-rsi-toolkit` 关联插件 | `Prism-Shadow/penguin-harness-benchmark`（`experiments/<leaderboard-id>/<experiment-id>/`） | 已在本地预生成完整合规的 `gdpevo-essential`（6 场景）与 `terminal-bench-2-0`（9 轮）归档包备审 |
| **[RFC-0005 Leaderboard](https://club.penguin.ooo/zh/rfcs/rfc-0005-leaderboard/)** *(官网三视图榜单)* | 声明式 `leaderboard.yaml`，自动渲染排行榜表格、成本/耗时/Token 帕累托图与逐题华夫饼图 | `Prism-Shadow/penguin-harness-benchmark`（`leaderboards/<leaderboard-id>/leaderboard.yaml`） | 已在本地预生成 `meta-harness-gdpevo-essential` 与 `meta-harness-terminal-bench-2` 榜单配置 |
| **[RFC-0001 Benchmark](https://club.penguin.ooo/zh/rfcs/rfc-0001-benchmark/)** *(直接复用)* | 已发布的评测题库（`terminal-bench-2-0` 与 6 组 `penguinharness-benchmark-gdpevo-essential-*`） | `Prism-Shadow/penguin-harness-benchmark`（`packages/`） | 无需新建，直接引用标准 `benchmark_id` 与 `CASE-xxx` 题目 ID |

### 本地一键核验与工作台复现命令

```bash
# 1. 验证插件构建、TypeScript 类型检查与全部 39 项 Vitest 单测
cd meta-harness-rsi-toolkit
npm test && npm run typecheck && npm run build

# 2. 将远端拉回的 TB2 9 轮快照物化为标准 OUT/ 目录（含 Table-8 遥测与全部 11 份源码）
node skills/meta-harness-rsi-toolkit/scripts/mh-db.mjs sync-harbor \
  --out ../tb2-runs/synced-out-tb2-iter0-9 \
  --logs-dir ../tb2-runs/tb2_opus46_proposer_haiku45_solver_t1_v1/logs/tb2_opus46_proposer_haiku45_solver_t1_v1 \
  --jobs-dir ../tb2-runs/tb2_opus46_proposer_haiku45_solver_t1_v1/jobs/tb2_opus46_proposer_haiku45_solver_t1_v1 \
  --agents-dir ../tb2-runs/tb2_opus46_proposer_haiku45_solver_t1_v1/agents \
  --experiment-id tb2-opus46-haiku45-iter0-9 \
  --benchmark terminal-bench-2-0

# 3. 查看帕累托排名、因果 Diff（H0 -> Iter 5）与 Table-8 读文件审计
node skills/meta-harness-rsi-toolkit/scripts/mh-db.mjs top-k --out ../tb2-runs/synced-out-tb2-iter0-9 --k 11 --format md
node skills/meta-harness-rsi-toolkit/scripts/mh-db.mjs diff --out ../tb2-runs/synced-out-tb2-iter0-9 --from v0 --to v6
node skills/meta-harness-rsi-toolkit/scripts/mh-db.mjs audit-access --out ../tb2-runs/synced-out-tb2-iter0-9 --format md
```
