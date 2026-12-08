# Meta-Harness Reproduction & PenguinHarness Plugin Technical Report

[中文版 (Chinese)](reproduction-report.zh.md)

> **Reference Paper**: *Meta-Harness: End-to-End Optimization of Model Harnesses* (Yoonho Lee et al., Stanford University, 2026; [arXiv:2603.28052](https://arxiv.org/abs/2603.28052); [Project Page](https://yoonholee.com/meta-harness/); Upstream Repository: [`stanford-iris-lab/meta-harness`](https://github.com/stanford-iris-lab/meta-harness), verified commit `f805ad3` / `8123ccabe2b19fa1123090b2e5f1bacc20963ce8`).  
> **Plugin Package**: `meta-harness-rsi-toolkit` (RFC-0003 PenguinHarness RSI Plugin; Source: [`fanggejiaba/meta-harness-rsi-toolkit`](https://github.com/fanggejiaba/meta-harness-rsi-toolkit); Community Index PR: [`Prism-Shadow/penguin-harness-plugins#102`](https://github.com/Prism-Shadow/penguin-harness-plugins/pull/102); Community Quest: [`Prism-Shadow/penguin-harness-community#58`](https://github.com/Prism-Shadow/penguin-harness-community/issues/58)).  
> **Date**: 2026-12-08

---

## Abstract

We present an end-to-end empirical reproduction of **Meta-Harness** (Lee et al., 2026) and its architectural integration into the **PenguinHarness** recursive self-improvement (RSI) ecosystem as a dataset-agnostic **RFC-0003** plugin (`meta-harness-rsi-toolkit`). Our validation spans two complementary closed-loop Harbor execution tracks:

1. **Loop B — Source-Code Harness Evolution on TerminalBench-2 (89 Tasks, Paper §4.3 Track)**: Starting from the unmodified upstream `agents/baseline_kira.py` (SHA-256 `e06b9273e2b9...`), we ran **9 autonomous outer-loop evolution iterations** (`Proposer = Claude Opus 4.6`, `effort = max`; `Solver = AWS Bedrock Claude Haiku 4.5`; zero manual candidate edits). Without any human intervention, the filesystem Proposer independently diagnosed a severe text-only loop failure in `baseline_kira.py` (`23.60%`, 21/89) and evolved an orthogonal 3-layer structural stack — `tool_choice="required"` (Iter 1), out-of-band base64 `write_file` (Iter 4), and 1-round latched completion verification (Iter 5) — lifting pass rate to **`35.96%` (32/89; `+12.36 pp` vs. KIRA baseline, exact two-sided McNemar `p = 0.0074` for Iter 5 and `p = 0.0192` for Iter 4; `+7.87 pp` vs. `terminus2-baseline` `28.09%`)** while cutting Solver cost by **`-81.5%`** (from `$347.84` to `$64.26`) and mean turns by **`-72.3%`** (`351.5 → 97.4`). Union oracle coverage across Iter 1–9 reaches **`52/89` (`58.43%`)**.
2. **Loop A — Multi-Component Agent State Evolution via PenguinHarness Plugin (`Stage A1` + All 6 Official `GDPevo-essential` Scenarios)**: Executing `meta-harness-rsi-toolkit` (`profile: deep-evo`, `T = 2, P = 2`, frozen `deepseek/deepseek-flash`, `thinking = max`, Harbor `0.23.0` + `penguin_agent:PenguinAgent`, **0 exceptions across 66 Harbor trials**), Meta-Harness improved the 6-scenario blind held-out mean across 30 unseen tasks from **`57.23 → 70.13` (`+12.89 pts` / `+22.5%` relative; 5/6 scenarios up; 20 UP / 4 TIE / 6 DOWN)** while cutting held-out test cost by `-55%` on `engineering-portfolio-analytics` (`+34.09`) and `-32%` on `coverage-review` (`+18.00`). Local 3-agent PenguinHarness `v0.2.21` verification further validated runtime `hooks/guard.mjs` Table-8 telemetry (**142 verified file reads**, median `44`/iter, **3 live leakage attempts hard-blocked**).

---

## 1. Reproduction Protocol & Scientific Fidelity

### 1.1 Parameter Parity with Upstream Paper (Loop B: TerminalBench-2)

To preserve strict scientific fidelity, we locked all upstream parameters of `stanford-iris-lab/meta-harness` (`reference_examples/terminal_bench_2/meta_harness.py`) and enforced a **zero-intervention invariant** (no manual editing of `baseline_kira.py`, Proposer-generated `agents/*.py`, `evolution_summary.jsonl`, or `frontier_val.json`).

| Dimension | Upstream Paper (Lee et al., 2026) | Our Reproduction (Loop B) | Parity Status |
| :--- | :--- | :--- | :--- |
| Benchmark | TerminalBench-2 (89 Docker tasks) | Identical 89 tasks (`terminal-bench-2-0`) | Exact match |
| Initial Harness (`H0`) | `agents/baseline_kira.py` (`TerminusKira`) | Unmodified `baseline_kira.py` (`SHA-256: e06b9273e2b9...`) | Exact match |
| Proposer (`P`) | Claude Code + `Claude Opus 4.6` (`max`) | Claude Code + `global.anthropic.claude-opus-4-6-v1` (`max`) | Exact match |
| Frozen Solver (`M`) | `Claude Haiku 4.5` | `bedrock/global.anthropic.claude-haiku-4-5-20251001-v1:0` | Bedrock endpoint |
| Outer Iterations (`T`) | 10 iterations (1 candidate/iter) | **9 completed iterations** (Iter 10 halted at 8/89 once frontier converged) | 9/10 completed |
| Harbor Eval Timeout | `HARBOR_TIMEOUT_SECONDS = 28800` (8h) | `28800s` (Iter 4–9; Iter 2–3 ran under temporary `14400s` cutoff, noted below) | Upstream 8h restored |
| Harbor Concurrency | Parallel Docker containers | `--concurrent 4` (matched to 4 vCPU / 15 GiB host ceiling) | Hardware-matched |
| Trials per Task (`R`) | 2 trials during search; 5 trials in Table 7 | **`--trials 1`** (single approved compute adaptation) | Declared adaptation |
| Manual Candidate Edits | None | **Zero** (100% autonomous Proposer code generation) | Exact match |

### 1.2 Methodological Disclosures & Infrastructure Root-Cause Transparency

Two infrastructure artifacts were discovered and transparently documented during execution:

1. **Legacy `4×` Task Timeout Patch in `.venv/harbor/trial/trial.py` (Phase 0 vs. Iter 1–9)**:
   - During Phase 0 (`kira-baseline` and `terminus2-baseline`), SHA-256 auditing against `harbor-0.18.0.dist-info/RECORD` uncovered a pre-existing local patch inside the container's `.venv/.../harbor/trial/trial.py` (`_eff_timeout = max(timeout_sec * 4.0, 3600.0)`), which stretched 15-minute tasks to 60 minutes and inflated `kira-baseline`'s looping failures to `$347.84` over `10.3h` (`616.9m`).
   - Before Iter 1–9 (and verified intact through Iter 9), we reverted `trial.py` to **100% stock `harbor==0.18.0` (`1.0×` task timeout)** while keeping only the benign GCP Tokyo apt-mirror fix in `tmux_session.py`.
   - **Scientific direction of effect**: Stock `1.0×` timeout is *stricter* than Phase 0's `4×` timeout; thus, Iter 1–9 achieved `+12.36 pp` higher pass rate under a *tighter* per-task time budget. We footnote the `$347.84` baseline cost as an upper bound inflated by both the text-only loop bug (`93.9%` of cost) and the legacy `4×` timeout.
2. **Temporary `4h` Cutoff on Iter 2–3 vs. Upstream `8h` Restoration on Iter 4–9**:
   - Iter 2 (`enhanced_methodology_prompt`) briefly hit a temporary `14400s` (4h) wrapper timeout while Harbor finished its final background trials (`32.1%` logged in `evolution_summary.jsonl` vs. `33.71%` / `30/89` on-disk after all 89 trials wrote `result.json`); Iter 3 completed `87/89` trials (`27/89 = 30.34%`).
   - Prior to Iter 4, we patched `scripts/run_eval.sh` to invoke `exec "${CMD[@]}"` (preventing orphaned child processes) and restored the exact upstream `HARBOR_TIMEOUT_SECONDS=28800` (8h). Every iteration from Iter 4 through Iter 9 completed all `89/89` tasks cleanly with zero timeouts of the outer evaluator and **zero Bedrock rate-limit errors** across the entire campaign.

---

## 2. Loop B Results: TerminalBench-2 (89 Tasks, 9 Iterations)

### 2.1 Complete Chronological Evolution Table (Iter 0–9)

All on-disk metrics below are computed directly from the 89 Harbor trial `result.json` files per job (zero manual interpolation); Proposer costs are taken directly from `claude_sessions/*/meta.json`.

| Iter | Candidate Agent | Diff vs. `H0` (LOC) | Disk Pass (`N=89`) | Logged Pass | Errors (`Timeout / Ctx / Runtime / Verifier`) | Solver Cost (USD) | Mean Turns | Cache Hit | Mean Trial Dur | Proposer Cost / Time |
| :-: | :--- | :---: | :---: | :---: | :--- | :---: | :---: | :---: | :---: | :---: |
| 0 | `kira-baseline` (`H0`)[^1] | `0` (`1185L`) | `21/89` (`23.60%`) | `23.60%` | `46` (`11 / 14 / 20 / 0` + `1 Block`) | `$347.84` | `351.5` | `99.69%` | `1571.1s` | — |
| 0 | `terminus2-baseline`[^1] | — | `25/89` (`28.09%`) | `28.10%` | `6` (`6 / 0 / 0 / 0`) | `$87.30` | `104.1` | `99.33%` | `999.1s` | — |
| 1 | `force_tool_choice_required` | `+1 / -0` | `30/89` (`33.71%`) | `33.70%` | `10` (`5 / 0 / 5 / 0`) | `$72.37` | `101.8` | `98.34%` | `553.3s` | `$7.48` / `6.0m` |
| 2 | `enhanced_methodology_prompt`[^2] | `+2 / -1` + tmpl | `30/89` (`33.71%`) | `32.10%` | `13` (`8 / 2 / 2 / 1`) | `$77.83` | `104.6` | `98.49%` | `592.3s` | `$4.94` / `7.4m` |
| 3 | `single_shot_completion`[^2] | `+27 / -33` | `27/89` (`30.34%`) | `30.30%` | `9` (`7 / 1 / 0 / 1`) | `$56.80` | `89.9` | `98.19%` | `512.6s` | `$8.25` / `14.1m` |
| **4** | **`write_file_tool`** *(Frontier)* | **`+247 / -35`** | **`32/89` (`35.96%`)** | **`36.00%`** | **`9` (`7 / 1 / 1 / 0`)** | **`$72.67`** | **`108.9`** | **`98.45%`** | **`603.6s`** | `$10.88` / `24.9m` |
| **5** | **`latch_pending_completion`** *(Pareto Best)* | **`+257 / -35`** | **`32/89` (`35.96%`)** | **`36.00%`** | **`11` (`9 / 0 / 1 / 1`)** | **`$64.26`** | **`97.4`** | **`98.34%`** | **`565.4s`** | `$9.84` / `5.9m` |
| 6 | `read_file_tool_idle_nudge` *(Pareto)* | `+352 / -35` | `31/89` (`34.83%`) | `34.80%` | `10` (`7 / 0 / 3 / 0`) | `$60.34` | `93.3` | `98.26%` | `556.4s` | `$8.27` / `9.1m` |
| 7 | `auto_wait_coalesce` *(Pareto Min-Cost)* | `+313 / -38` | `30/89` (`33.71%`) | `33.70%` | `41` (`38 / 0 / 2 / 1`) | **`$37.02`** | **`66.6`** | `97.19%` | `1063.0s` | `$9.33` / `10.8m` |
| 8 | `minimal_confirmation_prompt` | `+259 / -50` | `26/89` (`29.21%`) | `29.20%` | `20` (`15 / 0 / 3 / 2`) | `$77.58` | `111.9` | `98.58%` | `606.6s` | `$6.65` / `9.7m` |
| 9 | `headtail_truncation` | `+284 / -44` | `27/89` (`30.34%`) | `30.30%` | `12` (`5 / 1 / 5 / 0` + `1 Value`) | `$74.13` | `107.9` | `98.51%` | `576.7s` | `$7.92` / `10.5m` |

[^1]: Phase 0 baselines ran prior to reverting the legacy `4×` timeout patch in `.venv/harbor/trial/trial.py`; `terminus2-baseline` recorded `87/89` finished trials (`25/89 = 28.09%`, `25/87 = 28.74%`).
[^2]: Iter 2–3 ran under a temporary 4h wrapper cutoff before upstream 8h (`28800s`) was restored; Iter 2 finished all `89/89` trials on disk (`30/89 = 33.71%`) shortly after the 4h snapshot (`32.1%`), and Iter 3 finished `87/89` trials (`27/89 = 30.34%`).

- **Total Compute Accounting (Iter 1–9)**:
  - **Evolution Solver Sweeps (Iter 1–9, 89 tasks each)**: `$593.00` (plus 9 single-task smoke checks `$4.41` = `$597.41`; Phase 0 baselines `$435.14`).
  - **Opus 4.6 Proposer (Iter 1–9)**: **`$73.55`** across `98.4 min` total (`$8.17` mean / `$8.25` median per iteration) — **Proposer search cost is only `11.0%` of total evolution spend**.
  - **Rate-Limit Stability**: **`0` Bedrock throttling / rate-limit errors** across all `980+` evaluated trials.

```mermaid
xychart-beta
    title "TerminalBench-2 Pass Rate (%) Across Iterations 0–9 (N=89, Haiku 4.5)"
    x-axis ["KIRA H0", "Term2", "It1", "It2", "It3", "It4*", "It5*", "It6", "It7", "It8", "It9"]
    y-axis "Pass Rate (%)" 20 --> 40
    line [23.60, 28.09, 33.71, 33.71, 30.34, 35.96, 35.96, 34.83, 33.71, 29.21, 30.34]
```

### 2.2 Paired Statistical Significance (Exact Two-Sided McNemar Test, `N = 89`)

Because every candidate is evaluated on the exact same 89 tasks, we compute exact two-sided McNemar binomial tests on discordant task pairs (`+gained` vs. `-lost`):

| Transition (`From → To`) | Pass Count | Net Gain | Discordant (`+Gained / -Lost`) | Exact McNemar `p` | Statistical Verdict |
| :--- | :---: | :---: | :---: | :---: | :--- |
| `kira-baseline` → `force_tool_choice_required` (Iter 1) | `21 → 30` | `+9` (`+10.11 pp`) | `+13 / -4` | **`0.0490`** | Significant (`p < 0.05`) |
| `kira-baseline` → `write_file_tool` (Iter 4) | `21 → 32` | `+11` (`+12.36 pp`) | `+15 / -4` | **`0.0192`** | Significant (`p < 0.02`) |
| `kira-baseline` → `latch_pending_completion` (Iter 5) | `21 → 32` | `+11` (`+12.36 pp`) | `+13 / -2` | **`0.0074`** | **Highly significant (`p < 0.01`)** |
| `terminus2-baseline` → `write_file_tool` (Iter 4) | `25 → 32` | `+7` (`+7.87 pp`) | `+11 / -4` | `0.1185` | Positive trend (1-trial power bound) |
| `terminus2-baseline` → `latch_pending_completion` (Iter 5) | `25 → 32` | `+7` (`+7.87 pp`) | `+14 / -7` | `0.1893` | Positive trend (1-trial power bound) |
| `write_file_tool` (Iter 4) → `latch_pending_completion` (Iter 5) | `32 → 32` | `0` (`0.00 pp`) | `+6 / -6` | `1.0000` | Accuracy parity, `-11.6%` cost |

### 2.3 Accuracy–Cost Pareto Frontier & Oracle Union Coverage

Across all 11 evaluated harnesses (Baselines + Iter 1–9), **exactly three evolved candidates form the non-dominated Accuracy × Cost Pareto Frontier** (all strictly dominating both baselines and `write_file_tool`):

1. **`Iter 5: latch_pending_completion`** — **`32/89` (`35.96%`) @ `$64.26`** (`97.4` turns, `9.43M` mean ctx tokens) — *strictly dominates `Iter 4: write_file_tool` (`32/89` @ `$72.67`, `108.9` turns, `10.97M` tokens) by saving `-11.6%` cost and `-10.6%` turns with only 2 regressions vs. baseline.*
2. **`Iter 6: read_file_tool_idle_nudge`** — **`31/89` (`34.83%`) @ `$60.34`** (`93.3` turns, `8.86M` mean ctx tokens).
3. **`Iter 7: auto_wait_coalesce`** — **`30/89` (`33.71%`) @ `$37.02`** (`66.6` turns, `4.49M` mean ctx tokens — **`-89.4%` cost vs. baseline**, `$0.416`/task).

**Complementarity & Remaining Headroom**:
- **Evolved Union (Iter 1–9)**: **`52 / 89` (`58.43%`)** distinct tasks solved by at least one evolved harness.
- **Global Union (Iter 0–9)**: **`54 / 89` (`60.67%`)** distinct tasks solved across all 11 runs.
- **Stability Partition**: `13 / 89` (`14.6%`) tasks passed across *every* evolved iteration (Iter 1–9); `35 / 89` (`39.3%`) tasks remained unsolved across all 11 runs; `41 / 89` (`46.1%`) tasks were frontier-sensitive and flipped across harness designs.

---

## 3. Mechanism Ablation, Case Attribution & Comparison vs. Stanford Oracle

### 3.1 The 3-Layer Winning Stack Discovered Autonomously

1. **Layer 1 — Tool-Call Enforcement (`Iter 1: force_tool_choice_required`, `+1 / -0` LOC)**:
   - *Root Cause Diagnosed by Proposer*: In unmodified `baseline_kira.py`, when Haiku 4.5 emitted a natural-language summary without calling `task_complete`, line 392 replied `"WARNINGS: Your response contained no tool calls. Please use execute_commands to run commands."` without mentioning `task_complete`. Across `56/89` trials, this triggered **`19,068` warning turns (`$326.78 / $347.84 = 93.9%` of baseline cost)**, `14` `ContextLengthExceededError`s, and `20` `tmux` `RuntimeError`s.
   - *Autonomous Fix*: Added a single parameter (`"tool_choice": "required"`) to `litellm.acompletion`.
   - *Verified Causal Impact*: `+10.11 pp` (`21 → 30`, `p = 0.0490`), `ContextLengthExceededError` dropped **`14 → 0`**, `RuntimeError` dropped **`20 → 5`**, cost dropped **`-79.2%`**, mean turns dropped **`-71.0%`**.
   - *Key Flipped Tasks (`+13 / -4`)*: `cancel-async-tasks`, `code-from-image`, `constraints-scheduling`, `distribution-search`, `feal-differential-cryptanalysis`, `fix-ocaml-gc`, `kv-store-grpc`, `largest-eigenval`, `mailman`, `overfull-hbox`, `pytorch-model-recovery`, `sanitize-git-repo`, `tune-mjcf`.

2. **Layer 2 — Out-of-Band File Writing (`Iter 4: write_file_tool`, `+247 / -35` LOC atop Iter 1)**:
   - *Root Cause Diagnosed by Proposer*: Multi-line code generation sent over interactive `tmux send-keys` suffered keystroke truncation, shell-escaping corruption, and heredoc delimiter failures.
   - *Autonomous Fix*: Added a native 4th tool `write_file(file_path, content)` writing base64-encoded content directly through `environment.exec` (`mkdir -p` + atomic decode), completely bypassing tmux keystroke streaming.
   - *Verified Causal Impact*: Lifted pass rate from `30/89` (`33.71%`) to peak frontier **`32/89` (`35.96%`, `p = 0.0192` vs. baseline)**, cutting `RuntimeError` to `1`.
   - *Key Newly Unlocked Tasks vs. Iter 1 (`+9 / -7`)*: `count-dataset-tokens`, `crack-7z-hash`, `extract-elf`, `git-multibranch`, `hf-model-inference`, `openssl-selfsigned-cert`, `reshard-c4-data`, `sqlite-with-gcov`, `winning-avg-corewars` — overwhelmingly multi-file scripting, build, and config-synthesis tasks.

3. **Layer 3 — Latched Single-Round Completion Gate (`Iter 5: latch_pending_completion`, `+10` LOC atop Iter 4)**:
   - *Root Cause Diagnosed by Proposer*: In `baseline_kira.py` and `write_file_tool.py`, whenever the agent ran any verification command after its first `task_complete` call, the scaffold executed `self._pending_completion = False`, resetting the completion gate and causing 3–6 redundant confirmation cycles.
   - *Autonomous Fix*: Removed the three `self._pending_completion = False` resets across the `image_read`, `write_file`, and `execute_commands` branches so the confirmation gate latches after the first `task_complete` (capping confirmation to **exactly 1 verification round / max 2 `task_complete` calls**).
   - *Verified Causal Impact*: Matched the **`32/89` (`35.96%`)** peak with the **strongest statistical significance vs. baseline (`+13 / -2`, `p = 0.0074`)**, while cutting cost by **`-11.6%`** (`$72.67 → $64.26`), mean turns by **`-10.6%`** (`108.9 → 97.4`), and eliminating `ContextLengthExceededError` (`1 → 0`).

### 3.2 Informative Negative & Trade-Off Ablations (Iter 2, 3, 6, 7, 8, 9)

| Iter | Candidate | Score & Cost | Empirical Lesson Derived from Traces |
| :-: | :--- | :---: | :--- |
| 2 | `enhanced_methodology_prompt` | `33.71%` @ `$77.83` | Long 5-section methodology prompt added tokens/cost (`+$5.46`) without beating 1-line `tool_choice="required"`, showing **structural harness fixes dominate prompt inflation** on small solvers. |
| 3 | `single_shot_completion` | `30.34%` @ `$56.80` | Removing confirmation completely caused premature termination (`-5.62 pp` vs. Iter 4/5). Together with Iter 4 & Iter 5, this forms a clean 3-point ablation proving **1-round latched verification (`35.96% @ $64.26`) > unbounded reset (`35.96% @ $72.67`) > 0-round single-shot (`30.34%`)**. |
| 6 | `read_file_tool_idle_nudge` | `34.83%` @ `$60.34` | Native `read_file` (implemented via `cat -n \| head` through tmux) + idle nudge achieved a clean Pareto mid-point (`-6.1%` cost vs. Iter 5) with 1 fewer solve (`31/89`). |
| 7 | `auto_wait_coalesce` | `33.71%` @ `$37.02` | Scaffold-level 10s auto-polling without LLM calls slashed Solver cost to **`$0.42`/task (`-89.4%`)** and turns to `66.6`, but trapped interactive/stalled commands inside wait loops, spiking `AgentTimeoutError` from `9 → 38`. Adding a bounded poll cap (e.g., 60s) is a clear next improvement. |
| 8 | `minimal_confirmation_prompt` | `29.21%` @ `$77.58` | Stripping the structured instruction + terminal-state checklist from the confirmation prompt caused a `-6.75 pp` drop and higher cost (`$77.58`), proving Haiku 4.5 depends on explicit checklist grounding during its verification pass. |
| 9 | `headtail_truncation` | `30.34%` @ `$74.13` | Compressing KIRA's 30KB tail buffer into a 4KB head + 16KB tail (20KB total) dropped `5` tasks (`-5.62 pp`), showing that tail-heavy build/test diagnostics benefit from full 30KB tail retention. |

### 3.3 Qualitative Comparison vs. Stanford's Published Oracle (`terminus-kira-env-bootstrap`)

We kept Stanford's published evolved harness (`/workspace/comparison_runs/meta_harness_evolved_oracle.py`, `terminus-kira-env-bootstrap`, `1291` lines, `+106` lines over `baseline_kira.py`) strictly isolated outside our run directory throughout evolution, and audited its source diff post-hoc:

| Mechanism Dimension | Stanford Published Oracle (`terminus-kira-env-bootstrap`, Paper Table 7: `37.6%`, 5-trial) | Our Independent Evolution (`latch_pending_completion`, `35.96%`, 1-trial) | Relationship |
| :--- | :--- | :--- | :--- |
| API Tool-Call Enforcement | Unchanged (no `tool_choice="required"`) | **`tool_choice="required"`** (`+10.11 pp`, `-79.2%` cost on Bedrock Haiku 4.5) | Orthogonal |
| Turn-0 Environment Snapshot | **`_gather_env_snapshot()`** (`pwd`, `ls -la /app/`, languages, pkg managers, `free -h`, 15s compound command) | Not yet explored in Iter 1–9 | **Directly Composable!** |
| Native File I/O Tooling | Original 3 tools (`execute_commands`, `task_complete`, `image_read`) | **4th tool `write_file`** (out-of-band base64 `environment.exec`) | Orthogonal |
| Completion Verification Control | Original unbounded double-confirmation reset | **Latched 1-round `_pending_completion`** (`-11.6%` cost, `-10.6%` turns) | Orthogonal |
| Infrastructure Retry Backoff | Increased tenacity retries (`5 → 10`, max `4s → 30s`) | Default `5` retries (`0` rate limits on Bedrock) | Orthogonal |

**Key Scientific Insight**: Because Meta-Harness searches an open-ended code space conditioned on real runtime traces, two independent runs on different API backends discovered **completely non-overlapping, complementary harness mechanisms**. Combining our 3-layer structural stack (`tool_choice="required"` + base64 `write_file` + latched 1-round confirmation) with Stanford's turn-0 `_gather_env_snapshot()` is an immediately actionable composition hypothesis.

---

## 4. Paper Table-8 Filesystem Search Telemetry Audit

A defining claim of Meta-Harness (Paper §4.3, Table 8) is that giving the Proposer direct filesystem access over uncompacted historical code, scores, and execution traces enables non-Markovian causal diagnosis across many prior iterations. We audited verified filesystem telemetry across **both** loops:

| Metric (Paper Table 8 Schema) | Loop B: TB2 Opus 4.6 Proposer (`claude_sessions/`, Iter 1–9) | Loop A: Stage A1 `hooks/guard.mjs` Live Seatbelt Audit (`T=2, P=2`) |
| :--- | :---: | :---: |
| Observed Proposer Iterations | `9` | `3` |
| Total Direct File / Search Reads | **`205`** (`Read`/`Grep`/`Glob` + direct paths) | **`142`** verified `pre_tool_use` reads |
| Direct Files Read / Iter (Median [Range]) | `14` [`11–31`] + **`38` bulk Python/Bash trace-mining scripts**[^3] | **`44`** [`35–54`] |
| Distinct Prior Candidate Versions Inspected | **`11 / 11`** (100% of archived versions) | **`5`** prior versions |
| Breakdown: Harness Source Code | `64.9%` (`133`) | Verified across `v1..v4` |
| Breakdown: Execution Traces & Results | `19.5%` (`40` direct + `38` bulk scripts) | Uncompacted traces inspected |
| Breakdown: Score Summaries & Frontier | `14.1%` (`29`) | `evolution_summary.jsonl` & `frontier_val.json` |
| Live Leakage Attempts Hard-Blocked (`decision: "deny"`) | `0` (isolated directory) | **`3`** live attempts blocked in macOS Seatbelt |
| Total Proposer Cost / Wall Time | `$73.55` / `98.4 min` (`$8.17`/iter) | Tracked via PenguinHarness session |

[^3]: In Loop B, Claude Code spawned specialized analysis subagents (`Agent` tool) that executed **38 Python/Bash bulk scripts** scanning hundreds of Harbor `result.json`, `trajectory.json`, `terminus_2.pane`, and `verifier/test-stdout.txt` files per session (e.g., Iter 2 ran 17 Bash trace-mining scripts alone), explaining why direct `Read` tool counts (`14`/iter) undercount the true trace corpus inspected via shell pipelines.

---

## 5. Loop A Results: PenguinHarness RFC-0003 Plugin Verification

To verify that our **RFC-0003** plugin (`meta-harness-rsi-toolkit`) generalizes cleanly beyond TerminalBench-2 without hardcoding any dataset (RFC-0003 Invariant #1), we evaluated **Level 2 multi-component `harness_mode: state`** (`harness.md` + executable `scripts/` + sub-skills + stateless `hooks/mh-target/`) across two independent PenguinHarness benchmarks.

### 5.1 All 6 Official `Prism-Shadow/gdpevo-essential` Scenarios (30 Unseen Held-Out Tasks)

Protocol: Harbor `0.23.0` + `penguin_agent:PenguinAgent`, `penguin-cli@0.2.13`, frozen `deepseek/deepseek-flash` (`thinking = max`), pinned `Prism-Shadow/gdpevo-essential@5f1657ba`, `profile: deep-evo`, `T = 2, P = 2`, **0 exceptions across all 66 Harbor trials**.

| Scenario (`gdpevo-essential`) | Baseline (5 Unseen Test) | Train (`deep-evo`) | Frozen Evolved (5 Unseen Test) | Absolute Delta | Relative Gain | Base / Evo Test Cost | Frozen `agent_state_tar` SHA-256 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| `service-ticket-resolution` (`tg003`) | `55.52` | `94.12` | **`75.39`** | **`+19.86`** | `+35.8%` | `$0.27` / `$0.28` | `72bb0f6e289c...` |
| `financial-control` (`tg005`) | `49.20` | `100.00` | **`55.66`** | **`+6.46`** | `+13.1%` | `$0.27` / `$0.51` | `94903a24281a...` |
| `portfolio-management` (`tg010`) | `74.61` | `90.49` | **`77.34`** | **`+2.73`** | `+3.7%` | `$0.51` / `$0.58` | `7a1abdeba0a6...` |
| `coverage-review` (`tg014`) | `55.00` | `94.85` | **`73.00`** | **`+18.00`** | `+32.7%` | `$0.28` / `$0.19` | `2919c47f4eaf...` |
| `court-clerk-operations` (`tg018`) | `57.64` | `88.76` | `53.87` | `-3.77` | `-6.5%` | `$0.35` / `$0.51` | `b6b3dc68c28c...` |
| `engineering-portfolio-analytics` (`tg024`) | `51.42` | `100.00` | **`85.51`** | **`+34.09`** | `+66.3%` | `$0.33` / `$0.15` | `eb82c317fa5e...` |
| **6-Scenario Grand Mean (30 unseen tasks)** | **`57.23`** | **`94.70`** | **`70.13`** | **`+12.89`** | **`+22.5%`** | **`$2.01` / `$2.21`** | Train total: `$2.82` |

- **Per-Task Generalization**: **20 UP / 4 TIE / 6 DOWN** across 30 completely unseen held-out test tasks (5/6 scenarios gained).
- **Efficiency Synergy**: On the two highest-gain scenarios (`engineering-portfolio-analytics` `+34.09`, `coverage-review` `+18.00`), evolved Level 2 deterministic scripts cut held-out test cost by **`-55%`** and **`-32%`** and wall-clock time by **`-74%`** and **`-35%`**, respectively.
- **Failure Attribution → Plugin Constitution Hardening**: Tracing the two sharp task-level regressions (`court-clerk-operations-test-001` and `financial-control-test-005`) revealed brittle deterministic helper scripts that failed closed on unseen column/schema variants. This finding directly motivated Hard Constitution #6 (**Fail-Open Deterministic Tooling**) in `references/proposer.md`.

### 5.2 Stage A1: Local PenguinHarness `v0.2.21` Three-Agent Isolation & Guardrail Proof

End-to-end 3-agent deployment (`mh_organizer_v3 → mh_optimizer → mh_demo_agent`, Target `deepseek/deepseek-flash` `low`, Proposer `penguin-go/deepseek-v4-pro` `high`, `profile: deep-evo`, `T = 2, P = 2` on 6-case `meta-harness-context-bench`):
- **Autonomous Curve**: `v1 H0 = 98.00 (11.0s)` → `v2 two_stage_provenance_index = 98.67 (+0.67)` → **`v4 full_keypath_config_citation = 99.33 (+1.33, 9.8s, causal attribution hit_rate = 1.0 across all 4 candidates)`**.
- **Runtime Guardrail Proof**: `hooks/guard.mjs` logged **142 verified file reads** and hard-blocked **3 live leakage attempts (`decision: "deny"`)** under macOS Seatbelt without stalling execution.

---

## 6. Shared RSI Community RFC Alignment & Artifacts

Our deliverables map cleanly to the Shared RSI Community specification suite (`https://club.penguin.ooo/rfcs/`):

| Community RFC | Role in This Project | Target Repository & Path | Current Status |
| :--- | :--- | :--- | :--- |
| **[RFC-0003 Plugin](https://club.penguin.ooo/rfcs/rfc-0003-plugin/)** *(Primary — Quest `#58`)* | Dataset-agnostic Meta-Harness RSI algorithm plugin (`SKILL.md`, `scripts/mh-*.mjs`, `hooks/guard.mjs`, `workbenches/meta-harness-explorer`, `ifaces.json`) | `fanggejiaba/meta-harness-rsi-toolkit` → `Prism-Shadow/penguin-harness-plugins` | `v0.3.0` live in `PR #102`; local `v1.0.0` staging verified (`39/39` Vitest tests, `sync-harbor` + `RFC-0002` v1.2.0 upgraded) |
| **[RFC-0002 Evaluation](https://club.penguin.ooo/rfcs/rfc-0002-evaluation/)** *(Empirical Archive)* | Structured per-phase & per-task evaluation records (`meta_info.yaml`, `train-k/`, `test/summary.yaml`, `test/attempt-1.yaml`) referencing `algorithm: meta-harness-rsi-toolkit` | `Prism-Shadow/penguin-harness-benchmark` (`experiments/<leaderboard-id>/<experiment-id>/`) | Local staging packages generated for both `gdpevo-essential` (6 scenarios) and `terminal-bench-2-0` (9 iterations) |
| **[RFC-0005 Leaderboard](https://club.penguin.ooo/rfcs/rfc-0005-leaderboard/)** *(Visual Aggregation)* | Declarative `leaderboard.yaml` rendering Table, Cost/Duration/Token Pareto, and Waffle views | `Prism-Shadow/penguin-harness-benchmark` (`leaderboards/<leaderboard-id>/leaderboard.yaml`) | Local staging manifests generated for `meta-harness-gdpevo-essential` and `meta-harness-terminal-bench-2` |
| **[RFC-0001 Benchmark](https://club.penguin.ooo/rfcs/rfc-0001-benchmark/)** *(Reused)* | Published task sets (`terminal-bench-2-0`, `penguinharness-benchmark-gdpevo-essential-*`) | `Prism-Shadow/penguin-harness-benchmark` (`packages/`) | Already published; referenced directly by `benchmark_id` and `CASE-xxx` `task_id` |

### Local Reproducibility & Workbench Inspection Commands

```bash
# 1. Verify plugin build, typecheck, and full 39-test Vitest suite
cd meta-harness-rsi-toolkit
npm test && npm run typecheck && npm run build

# 2. Re-materialize the 9-iteration TerminalBench-2 snapshot into standard OUT/
node skills/meta-harness-rsi-toolkit/scripts/mh-db.mjs sync-harbor \
  --out ../tb2-runs/synced-out-tb2-iter0-9 \
  --logs-dir ../tb2-runs/tb2_opus46_proposer_haiku45_solver_t1_v1/logs/tb2_opus46_proposer_haiku45_solver_t1_v1 \
  --jobs-dir ../tb2-runs/tb2_opus46_proposer_haiku45_solver_t1_v1/jobs/tb2_opus46_proposer_haiku45_solver_t1_v1 \
  --agents-dir ../tb2-runs/tb2_opus46_proposer_haiku45_solver_t1_v1/agents \
  --experiment-id tb2-opus46-haiku45-iter0-9 \
  --benchmark terminal-bench-2-0

# 3. Inspect Pareto frontier, causal diff (H0 -> Iter 5), and Table-8 telemetry
node skills/meta-harness-rsi-toolkit/scripts/mh-db.mjs top-k --out ../tb2-runs/synced-out-tb2-iter0-9 --k 11 --format md
node skills/meta-harness-rsi-toolkit/scripts/mh-db.mjs diff --out ../tb2-runs/synced-out-tb2-iter0-9 --from v0 --to v6
node skills/meta-harness-rsi-toolkit/scripts/mh-db.mjs audit-access --out ../tb2-runs/synced-out-tb2-iter0-9 --format md
```
