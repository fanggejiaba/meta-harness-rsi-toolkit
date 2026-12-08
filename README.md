# Meta-Harness RSI Toolkit (`meta-harness-rsi-toolkit`)

A full RFC-0003 PenguinHarness RSI plugin implementing **[Meta-Harness: End-to-End Optimization of Model Harnesses](https://arxiv.org/abs/2603.28052)** (Yoonho Lee et al., Stanford University, 2026; upstream [`stanford-iris-lab/meta-harness`](https://github.com/stanford-iris-lab/meta-harness)).

## Architecture Highlights (`v1.0.0`)

1. **Three-Agent Isolation (`Organizer / Optimizer / Target`)**:
   - **Organizer** prepares the experiment, launches an isolated **Optimizer** session via `penguin run --background`, and independently measures frozen `H0` vs. winning `H*` on any held-out `test_benchmark_id`.
   - **Optimizer** owns the uncompacted filesystem experience store `D` (`OUT/`), dispatches the filesystem **Proposer** (`run_subagent`), enforces 7-gate deterministic pre-evaluation screening, runs evaluation sweeps, and maintains the Accuracy × Context-Token Pareto frontier.
   - **Target** runs the frozen base model (`M`) under atomic `snapshots/v<N>.tar.gz` and dual-hash integrity checks. Completely model-agnostic and decoupled from any benchmark dataset (RFC-0003).
2. **Level 2 Multi-Component `state` Mode + Full Code-Space `source` Mode**:
   - **`harness_mode: state` (Level 2)**: Evolves 5 bounded components inside Target `STATE` — `skills/meta-harness/harness.md`, declarative `config.yaml` / `templates/`, executable helper `scripts/` (Node 24 ESM / Python), specialized `skills/mh-*/` sub-skills, and **stateless Target runtime hooks (`hooks/mh-target/`)** (`pre_tool_use` loop breakers & bounded `stop` verification checkers validated by `target_hook_safety`).
   - **`harness_mode: source`**: Evolves executable harness source code in an isolated checkout — Harbor `Terminus2` Python subclasses (TerminalBench-2 track), Python `MemorySystem` modules, or isolated PenguinHarness custom builds (`--ak install_bundle`).
3. **Dual Algorithm Profiles (`paper` Default + `deep-evo` Extension)**:
   - **`profile: paper` (default)**: 100% strict Algorithm 1 faithful reproduction (single Proposer per iteration, zero extra heuristics).
   - **`profile: deep-evo` (optional extension)**: Parallel multi-branch Proposers (`P = 2..3`), prediction-attribution ledger (`mh-db.mjs attribute` -> `OUT/attribution.jsonl`), cross-run archive warm-start (`mh-db.mjs warm-start`), and borderline Pareto leader confirmation reruns.
4. **Zero-Dependency Node 24 ESM CLI Toolkit (`skills/meta-harness-rsi-toolkit/scripts/`)** (Paper Appendix D):
   - `mh-db.mjs`: Experience Store `D` `init`, `archive`, exact 2D `frontier`, `top-k`, multi-file bundle `diff` + flip matrix, `attribute`, `warm-start`, `sync-harbor` (materializes Stanford TB2 / Harbor runs into `OUT/`), `audit-access` (Paper Table 8), and `export-rfc0002`.
   - `mh-trace.mjs`: Unified Trace normalizer & failure-mode miner for both PenguinHarness root JSONL traces and Harbor `trajectory.json` / `result.json` (`--failed-only`, `--anomalies-only`).
   - `mh-validate.mjs`: Deterministic 7-gate screener — presence, interface/syntax (`node --check`, `py_compile`, `Terminus2` subclass, `skills/mh-*/SKILL.md` frontmatter), global SHA-256 deduplication, `UNIVERSAL_FORBIDDEN` + dynamic `case_id` anti-leakage, runtime immutability guard, **`target_hook_safety`** (statelessness + schema + built-in-only imports + bounded `stop` retries), and substantive diff check.
   - `mh-scoreboard.mjs`: Full-precision `scoreboard.yaml` writer compatible with `@penguinharness/rsi-workbench` Evaluation Center.
5. **Runtime `pre_tool_use` Guardrail & Telemetry Hook (`hooks/guard.mjs`)**:
   - Inert outside active Meta-Harness sessions (requires an explicit `.meta-harness-guard.json` marker or `META_HARNESS_GUARD_CONFIG`).
   - Hard-denies (`decision: "deny"`) any tool access to `rubric/`, `verifier/`, `solution/`, `/tests`, `test_outputs`, `.vault.toml`, `scoreboard.yaml`, or declared held-out test benchmarks, and logs verified `OUT/` file accesses to `proposer_access_log.jsonl` for ground-truth Paper Table-8 metrics.
6. **Full-Control Evolution Explorer Workbench (`workbenches/meta-harness-explorer/`)**:
   - Self-contained App Center workbench with **one-click Launch** (`WorkbenchHost.createSession` + `subscribe` + `run` + host `chooseChatModel`), **live AMSP Activity Stream** (`followSession` + `abortSession`), **Harbor / TB2 Sync** (`POST /experiments/sync-harbor`), **one-click RFC-0002 Export**, Accuracy × Context-Token Pareto frontier (Paper Fig. 3), iteration trajectories (Paper Fig. 1), per-case flip heatmap, Level 2 multi-file diffs, Attribution ledger, and Paper Table-8 telemetry.

## Runtime & Subprocess Notice

When invoked, this plugin:
- Spawns isolated Organizer, Optimizer, Proposer, and evaluation worker sessions via `WorkbenchHost`, `penguin run`, and `run_subagent`;
- Runs local Node 24 ESM scripts (`scripts/mh-*.mjs`), `hooks/guard.mjs`, optional stateless Target hooks (`hooks/mh-target/`), `tar`, `shasum`, and optional Harbor / Python validation subprocesses (`python3 -m py_compile`, `harbor run`) strictly within declared experiment, Target, and Benchmark directories;
- Never accesses `.vault.toml`, credentials, or private rubrics from the Proposer/Optimizer role, and never phones home or transmits user data over external networks.

## Empirical Verification (Dual Closed Loops)

Full bilingual academic reproduction & trajectory attribution report: **[English Report](https://github.com/fanggejiaba/meta-harness-rsi-toolkit/blob/main/docs/reproduction-report.md)** · **[中文完整技术报告](https://github.com/fanggejiaba/meta-harness-rsi-toolkit/blob/main/docs/reproduction-report.zh.md)**.

All scores below are live measurements collected on real Harbor / PenguinHarness deployments (never copied from the original paper's published numbers).

### 1. All 6 Official `Prism-Shadow/gdpevo-essential` Scenarios (Harbor `0.23.0` + `penguin_agent:PenguinAgent`)

Matched evaluation on frozen `deepseek/deepseek-flash` (`thinking=max`, `penguin-cli@0.2.13`, pinned `Prism-Shadow/gdpevo-essential@5f1657ba`, official `Prism-Shadow/penguin-harness-benchmark@32f5fba7`, `profile: deep-evo`, `T=2, P=2`, **0 exceptions across all 66 Harbor trials**):

| Scenario (`gdpevo-essential`) | Baseline (5 unseen Test) | Train (`deep-evo`) | Frozen Evolved (5 unseen Test) | Delta | Relative | Base / Evo Test Cost | Frozen `agent_state_tar` SHA-256 (prefix) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| `service-ticket-resolution` (`tg003`) | `55.52` | `94.12` | **`75.39`** | **`+19.86`** | `+35.8%` | `$0.27` / `$0.28` | `72bb0f6e289c` |
| `financial-control` (`tg005`) | `49.20` | `100.00` | **`55.66`** | **`+6.46`** | `+13.1%` | `$0.27` / `$0.51` | `94903a24281a` |
| `portfolio-management` (`tg010`) | `74.61` | `90.49` | **`77.34`** | **`+2.73`** | `+3.7%` | `$0.51` / `$0.58` | `7a1abdeba0a6` |
| `coverage-review` (`tg014`) | `55.00` | `94.85` | **`73.00`** | **`+18.00`** | `+32.7%` | `$0.28` / `$0.19` | `2919c47f4eaf` |
| `court-clerk-operations` (`tg018`) | `57.64` | `88.76` | `53.87` | `-3.77` | `-6.5%` | `$0.35` / `$0.51` | `b6b3dc68c28c` |
| `engineering-portfolio-analytics` (`tg024`) | `51.42` | `100.00` | **`85.51`** | **`+34.09`** | `+66.3%` | `$0.33` / `$0.15` | `eb82c317fa5e` |
| **6-Scenario Grand Mean (30 unseen tasks)** | **`57.23`** | **`94.70`** | **`70.13`** | **`+12.89`** | **`+22.5%`** | **`$2.01` / `$2.21`** | Train total: `$2.82` |

- **Per-task outcome across 30 unseen Held-out Test tasks**: **20 UP / 4 TIE / 6 DOWN** (5/6 scenarios gained; 0 exceptions).
- **Efficiency gains on top winners**: On `engineering-portfolio-analytics` (`+34.09`) and `coverage-review` (`+18.00`), evolved Level 2 deterministic skills reduced held-out test cost by `-55%` and `-32%` and wall-clock runtime by `-74%` and `-35%`, respectively.
- **Trace-driven generalization hardening**: Inspecting the regressions on `court-clerk-operations-test-001` and `financial-control-test-005` revealed over-committed deterministic helpers on unseen task schemas, which directly motivated the **Fail-Open Deterministic Tooling** contract in `references/proposer.md` and `references/harbor-continuous.md`.

### 2. Local PenguinHarness `v0.2.21` Multi-Agent Isolation & Guardrail Verification (`meta-harness-context-bench`)

End-to-end 3-agent run (`Organizer → Optimizer → Target`, Target `deepseek/deepseek-flash` `low`, Proposer `penguin-go/deepseek-v4-pro` `high`, `profile: deep-evo`, `T=2, P=2`):
- **Autonomous Level 2 progression**: `v1 H0 (baseline) = 98.00 (11.0s)` → `v2 two_stage_provenance_index = 98.67 (+0.67)` → **`v4 full_keypath_config_citation = 99.33 (+1.33, 9.8s, causal attribution hit_rate = 1.0 across all 4 candidates)`**.
- **Runtime `hooks/guard.mjs` Table-8 telemetry**: **142 verified file reads** (median **44 files/iter**, range 35–54 across 5 distinct prior versions) and **3 live leakage attempts hard-blocked (`decision: "deny"`)** inside macOS Seatbelt sandbox.
- **Workbench & RFC-0002 export**: All 8 live experiments (Demo + 6 `GDPevo-essential` runs + 9-iteration `TerminalBench-2` reproduction) verified against `meta-harness-explorer` API routes (registration, Pareto/attribution views, Table-8 audit, multi-file diffs) and RFC-0002 v1.2.0 `mh-db.mjs export-rfc0002`.

### 3. TerminalBench-2 `source`-Mode Reproduction (89 Tasks, 9 Autonomous Iterations, Paper §4.3 Track)

Zero-intervention outer-loop source evolution starting from unmodified upstream `agents/baseline_kira.py` (`Proposer = Claude Opus 4.6 max`, `Solver = AWS Bedrock Claude Haiku 4.5`, `--trials 1`, `--concurrent 4`, `0` Bedrock rate-limit errors across all runs; full analysis in [reproduction-report.md](https://github.com/fanggejiaba/meta-harness-rsi-toolkit/blob/main/docs/reproduction-report.md)):

| Iter | Agent | Disk Pass (`N=89`) | Exact McNemar vs. KIRA | Solver Cost | Mean Turns | Notes |
| :-: | :--- | :---: | :---: | :---: | :---: | :--- |
| 0 | `kira-baseline` (`H0`) | `21/89` (`23.60%`) | — | `$347.84` | `351.5` | Legacy `4×` timeout + 19,068 no-tool warning loops |
| 0 | `terminus2-baseline` | `25/89` (`28.09%`) | — | `$87.30` | `104.1` | Reference Harbor Terminus2 baseline |
| 1 | `force_tool_choice_required` | `30/89` (`33.71%`) | `p = 0.0490` | `$72.37` | `101.8` | `+1` line (`tool_choice="required"`), `0` ctx overflows |
| **4** | **`write_file_tool`** *(Frontier)* | **`32/89` (`35.96%`)** | **`p = 0.0192`** | **`$72.67`** | `108.9` | Native base64 `write_file` bypassing tmux |
| **5** | **`latch_pending_completion`** *(Pareto Best)* | **`32/89` (`35.96%`)** | **`p = 0.0074`** | **`$64.26`** | **`97.4`** | `+10` lines latch (`-81.5%` cost vs. baseline, `-11.6%` vs. Iter 4) |
| 6 | `read_file_tool_idle_nudge` *(Pareto)* | `31/89` (`34.83%`) | — | `$60.34` | `93.3` | Native `read_file` + idle nudge |
| 7 | `auto_wait_coalesce` *(Pareto Min-Cost)* | `30/89` (`33.71%`) | — | **`$37.02`** | **`66.6`** | `-89.4%` cost (`$0.42`/task), timeout trade-off (`38`) |

- **Union coverage (Iter 1–9)**: **`52/89` (`58.43%`)** distinct tasks solved across evolved iterations (`54/89 = 60.67%` including baselines).
- **Table-8 Proposer telemetry**: `205` direct file/search reads + `38` bulk Python/Bash trace-mining scripts inspecting all `11/11` archived versions (`$73.55` total Proposer spend across 9 iterations).

## Development & Verification

```bash
npm install
npm run build       # generates ifaces.json via penguin-gen-ifaces
npm run typecheck   # tsc --noEmit
npm test            # vitest run (7 test files, 39 tests)
npm pack            # produces release tarball
```

Install locally in PenguinHarness (`v0.2.19+`):

```bash
penguin plugin install .
```

## License

Apache-2.0 — Copyright 2026 fanggejiaba
