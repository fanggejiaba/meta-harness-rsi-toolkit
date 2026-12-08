---
name: meta-harness-rsi-toolkit
description: "Organize and run Meta-Harness (Lee et al. 2026, arXiv:2603.28052) with Organizer/Optimizer/Target isolation, Level 2 multi-component State (harness.md + scripts + stateless Target hooks) & Source code-space evolution, dual paper/deep-evo profiles, filesystem experience-store CLI, pre_tool_use anti-leakage guardrails, and interactive Evolution Explorer workbench."
version: 2026.12.08.1
---

# Meta-Harness

[Meta-Harness: End-to-End Optimization of Model Harnesses](https://arxiv.org/abs/2603.28052) (Yoonho Lee et al., Stanford University, 2026; [project page](https://yoonholee.com/meta-harness/), Algorithm 1, Table 3, and Appendices A–D), upstream code at [stanford-iris-lab/meta-harness](https://github.com/stanford-iris-lab/meta-harness) (verified commit `f805ad3` / `8123ccabe2b19fa1123090b2e5f1bacc20963ce8`).

You are the outer experiment **Organizer**. Prepare the experiment workspace, launch a dedicated inner Penguin **Optimizer** (`penguin run --background --json`) protected by the plugin's `pre_tool_use` anti-leakage hook (`hooks/guard.mjs`), collect the Optimizer's frozen Pareto-winning harness (`H*`), and independently run final held-out testing and reporting. The **Target** runs the frozen base model (`M`) under each candidate harness. Keep **Organizer**, **Optimizer**, and **Target** strictly separate.

Meta-Harness optimizes the **harness** wrapping a frozen base model — prompts, context indexing/retrieval/presentation, helper scripts, stateless Target runtime hooks, sub-skills, and agent orchestration — through an outer loop coupled with a non-Markovian filesystem **Proposer Agent** (`P`). Every measured candidate harness, its full-precision validation scores, context-token costs, and uncompacted execution Traces are archived in `D` (`OUT/`). Using both native file/shell tools and the plugin's zero-dependency CLI suite (`scripts/mh-db.mjs`, `scripts/mh-trace.mjs`, `scripts/mh-validate.mjs`, `scripts/mh-scoreboard.mjs`), the Proposer diagnoses recurring failure modes across full history, performs causal confound isolation across prior regressions, and writes `P` new candidates to `OUT/pending_eval.json`. Never manually patch or rescue a Proposer-generated candidate.

## Before you start

The Organizer needs `run_subagent` for frozen baseline/final measurements and `exec_command` to launch the Optimizer and invoke `scripts/mh-*.mjs`. If `run_subagent` is missing, you are a subagent: stop and say this Skill requires a top-level Session.

If the user request only names this Skill, ask for the Target and Benchmark, and offer the self-contained 6-case `meta-harness-context-bench` demo in `references/demo-task.md`. If you are running inside a continuous Harbor training container (e.g., `/app/train_tasks/` with `/app/environment_access.md` and `/api/judge`), follow `references/harbor-continuous.md` instead of the multi-agent host Organizer setup. Otherwise resolve the inputs below, asking only for missing essentials:

- `test_agent_id`: the Target, an existing Agent of this Project or `create: <id>` for a fresh one. Must differ from both the Organizer and Optimizer.
- `benchmark_id`: a published Benchmark whose `benchmark_config.toml` status is neither literal `draft` nor `failed`. Its cases form Meta-Harness's search/validation set (`D_val`).
- `test_benchmark_id` (optional): a second published Benchmark held out from search (upstream `--test` finalization / RFC-0002 `test/` phase). Only the Organizer measures `H0` and frozen `H*` on it after search ends; its absolute path is placed on `hooks/guard.mjs`'s `held_out_paths` denylist so neither the Optimizer nor the Proposer can ever read it.
- `case_ids`: every case of `benchmark_id` unless the user names a subset. `runs`: Runs per Case during search (`1` by default; `2` in paper TB2 search). `test_repetitions`: runs per case for final held-out reporting (defaults to `runs`, or `5` for TB2 Table 7 protocol).
- `harness_source` (optional): path to an isolated source checkout (`harness_mode: source`) — e.g., Harbor `Terminus2` Python agents starting from unmodified `agents/baseline_kira.py`, Python `MemorySystem` modules, or an isolated PenguinHarness source checkout built as a custom `install_bundle`. When omitted, run in **Level 2 multi-component `harness_mode: state`**:
  - `STATE/skills/meta-harness/`: `SKILL.md` (fixed loader), `harness.md` (core 4-section policy), `scripts/` (executable helpers), `templates/`, `config.yaml`;
  - `STATE/hooks/mh-target/` (optional): stateless Target runtime `pre_tool_use` / `stop` hooks validated by `target_hook_safety`;
  - `STATE/skills/mh-*/` (optional): focused sub-skills invoked by `harness.md`.
- **`profile`** (`paper` by default, or `deep-evo`):
  - **`profile: paper` (default)**: 100% strict Algorithm 1 reproduction (Lee et al. 2026) — single Proposer call per iteration emitting `P` candidates, no extra heuristics, pure 2D Pareto frontier selection. Use for faithful paper reproduction and community benchmark comparability.
  - **`profile: deep-evo` (optional extension)**: Explicitly declared advanced evolution mode enabling (1) parallel multi-branch Proposer fan-out (`P = 2..3` specialized axes per iteration), (2) prediction-attribution feedback ledger (`mh-db.mjs attribute` -> `OUT/attribution.jsonl`), (3) cross-run archive warm-start (`mh-db.mjs warm-start --from <prior_OUT>`, Paper Appendix A.2 Iter 10), and (4) borderline Pareto confirmation reruns (re-evaluating marginal leaders before promotion). Always record `profile: deep-evo` under declared adaptations in `OUT/experiment.yaml`.
- `warm_start_from` (optional, `deep-evo` only): path to a prior `OUT/` archive to mount read-only as historical transfer context (`OUT/warm_start_context.md`).
- **Model-agnostic runtime pairing (RFC-0003)**:
  - **Target / Solver (`M`)**: fixed once per experiment (`provider`, `model_id`, `thinking_level`) from the user's request, else this Session's Environment (per `references/evaluation.md`). Never substitute a Project default or alter `M` during search.
  - **Optimizer & Proposer (`P`)**: resolved separately (`proposer_provider`, `proposer_model_id`, `proposer_thinking_level` — user-specified, else this Session's runtime). When reproducing the paper's reference runs (§3 & §4.3), pair a frontier coding Proposer (e.g., Claude Opus 4.6 with `thinking_level: "max"`) with the chosen frozen Solver `M`. Record both runtimes in `OUT/experiment.yaml`.
- **Method parameters**:

| Parameter | Paper Reference (`profile: paper`) | Smoke Profile (default; also demo task) | Deep-Evo Extension (`profile: deep-evo`) |
| --- | --- | --- | --- |
| `iterations` (`T`) | 20 (10 on TerminalBench-2) | 2 | 4–10 (user-confirmed) |
| `candidates_per_iteration` (`P`) | 2 (1–2 in TB2) | 2 | 2–3 (parallel specialized branches) |
| `runs` per Case (`R`) | 1 (2 in TB2 search; 5 in TB2 final eval) | 1 | 1 (+1 confirmation trial on borderline leaders) |
| Pre-eval screening (`mh-validate.mjs`) | 7 deterministic gates (structure/syntax, SHA-256 dedup, anti-leakage, substantive diff, runtime guard, `target_hook_safety`, liveness smoke) | same (all 7 gates) | same (all 7 gates) |
| Runtime guardrail (`hooks/guard.mjs`) | hard `pre_tool_use` deny on rubrics/verifiers/held-out + Table-8 access log | same | same |
| Attribution & warm-start | off (strict Algorithm 1) | off | `mh-db.mjs attribute` + optional `warm-start` |
| Selection (`frontier_val.json`) | 2D Pareto leader: highest `score`, ties broken by lowest `mean_context_tokens`, then earliest `version` | same | same (+ borderline confirmation) |

Never default to the full paper budget (`T = 10..20`); run it only when requested after stating the budget arithmetic and getting user confirmation.

**Budget.** With 1 baseline (`H0`), `T` iterations, `P` candidates/iteration, `C` search cases, and `R` runs, search uses at most `(1 + T × P) × C × R` Target executions and `T` Proposer calls (`T × P` in `deep-evo` parallel branch mode, plus `2 × C_test × test_repetitions` Target executions when `test_benchmark_id` is given). State these numbers before the first measurement.

## Paths and records

Resolve every path once from the Organizer's Environment and pass absolute paths to the Optimizer, workers, and CLI scripts:

```text
PROJECT_DIR  = <app_data_dir>
PROJECT_ID   = basename of PROJECT_DIR
PROJECTS_DIR = dirname of PROJECT_DIR
TARGET       = PROJECT_DIR/agents/<test_agent_id>
STATE        = TARGET/agent_state
SLOT         = STATE/skills/meta-harness
TARGET_HOOKS = STATE/hooks/mh-target
BENCHMARK    = <benchmark_dir>   # when unnamed: PROJECT_DIR/agents/default_agent/app/data/benchmark/<benchmark_id>
SCOREBOARD   = BENCHMARK/scoreboard.yaml
SNAPSHOTS    = TARGET/snapshots
PLUGIN_SKILL = PROJECT_DIR/agents/<organizer_agent_id>/agent_state/skills/meta-harness-rsi-toolkit
OUT          = <app_data_dir>/agents/<organizer_agent_id>/scratchpad/<session_id>/meta-harness-rsi-toolkit/<experiment_id>/
SCRIPTS      = OUT/method/scripts
```

`<experiment_id>` is `<UTC timestamp YYYYMMDDTHHMMSSZ>-<test_agent_id>`.

## Organizer workflow

1. **Initialize `OUT/` and copy method assets.**
   - Run `node "<PLUGIN_SKILL>/scripts/mh-db.mjs" init --out "<OUT>" --experiment-id "<experiment_id>" --target "<test_agent_id>" --benchmark "<benchmark_id>" --mode "<state|source>" --profile "<paper|deep-evo>"` (passing `--test-benchmark "<test_benchmark_id>"` when present).
   - If `profile == "deep-evo"` and `warm_start_from` is supplied, run `node "<PLUGIN_SKILL>/scripts/mh-db.mjs" warm-start --out "<OUT>" --from "<warm_start_from>"` to mount a read-only cross-run transfer brief (`OUT/warm_start_context.md`).
   - Copy `<PLUGIN_SKILL>/references/{evaluation.md,initialization.md,training.md,proposer.md,harbor-continuous.md,source-evolution-patterns.md}` (**NEVER copy `demo-task.md`**, which holds the demo benchmark's private rubric answers!) and `<PLUGIN_SKILL>/scripts/` into `OUT/method/` so the isolated Optimizer has immutable self-contained references and CLI tools.
   - Write `OUT/experiment.yaml` with full method metadata, `profile`, runtimes (`target` and `proposer`), parameters, declared Level 2 component scope (`OUT/components.yaml`), and any adaptations.
2. **Prepare the Target & guard configuration (`references/initialization.md`).**
   - Create or verify `<test_agent_id>`, install the initial `H0` harness slot (or isolated `SOURCE` checkout), snapshot `TARGET/snapshots/v<h0_version>.tar.gz`, and record `OUT/versions/v<h0_version>.json`.
   - Write `<PROJECT_DIR>/agents/<optimizer_agent_id>/.meta-harness-guard.json` (`active: true`, `experiment_dir: "<OUT>"`, `held_out_paths: ["<TEST_BENCHMARK_DIR>"]`, `immutable_paths: [...]`) so `hooks/guard.mjs` enforces hard runtime anti-leakage and Table-8 access logging throughout optimization (and set `active: false` after the Optimizer finishes).
3. **Launch the isolated Optimizer (`references/training.md`).**
   - Create or reuse a dedicated Optimizer Agent (`optimizer_agent_id`, distinct from Organizer and Target) and write `OUT/training_request.json` containing only search-set public paths, absolute `OUT`/`SCRIPTS`/`TARGET`/`BENCHMARK` paths, `profile`, fixed runtimes, and parameters (**never** held-out statements, rubrics, or answers).
   - Launch one independent Optimizer Session via `penguin run --background --json` (or run the inner loop directly only when `--inline` is explicitly requested by the user and recorded as an adaptation), wait for completion via background notifications or short `<= 20s` status checks that exit immediately on `idle` (never long blind `sleep`s or tight busy-polling), and register `OUT` with the `meta-harness-explorer` workbench if installed.
4. **Verify frozen winner & run held-out Test (`test_benchmark_id`).**
   - Independently re-run `node "<SCRIPTS>/mh-db.mjs" frontier --out "<OUT>"` and `node "<SCRIPTS>/mh-db.mjs" audit-access --out "<OUT>"` to verify the Pareto winner `v<W>` and Paper Table-8 Proposer filesystem stats.
   - Confirm `TARGET` has been atomically restored to `snapshots/v<W>.tar.gz` (and matching source/build record in `source` mode) with matching SHA-256. Keep any temporary extraction directory strictly inside `OUT/` (e.g., `OUT/.tmp_verify`) rather than `/tmp` so desktop Seatbelt sandboxes never stall on out-of-workspace approval prompts, and remove it after verification.
   - If `test_benchmark_id` was supplied, measure frozen `H0` (`v<h0_version>`) and frozen `H*` (`v<W>`) on `test_benchmark_id` once each (`test_repetitions` runs) through `references/evaluation.md`, leaving `v<W>` restored afterward, and write `OUT/finalized.json`. Held-out test scores never alter candidate selection.
   - Optionally export an RFC-0002 evaluation package with `node "<SCRIPTS>/mh-db.mjs" export-rfc0002 --out "<OUT>" ...`.

## Final Report

Report all of the following with exact verifiable file paths:

- `H0` (`v<h0_version>`) and winning `H*` (`v<W>`) SHA-256 digests, active Level 2 components (e.g., helper scripts, stateless Target hooks), and causal diff (`mh-db.mjs diff --from v<h0> --to v<W> --format md`);
- Matched search-set (`benchmark_id`) and held-out (`test_benchmark_id`, when run) scores, `mean_context_tokens`, `final_minus_baseline`, per-case flip matrix, and full Pareto frontier (`OUT/frontier_val.json`);
- Chronological table from `OUT/evolution_summary.jsonl` (every measured and rejected candidate, `based_on`, `axis`, `hypothesis`, validation gate verdict, `score`, `delta_vs_best`, `mean_context_tokens`, plus `OUT/attribution.jsonl` hit rate when `profile: deep-evo`);
- Ground-truth Paper Table-8 Proposer filesystem access telemetry (`OUT/proposer_access_stats.json`: median files/iter, source vs. traces vs. scores breakdown, distinct prior versions inspected, blocked leakage attempts);
- Separate overhead accounting for search/evolution vs. final evaluation (tokens, cost, duration; explicitly mark unknown components);
- Declared adaptations (`profile`, `runs`, budget, warm-start, etc.; never claim the paper's published numbers as this run's measurements);
- Where to inspect visually: the Evaluation Center (`SCOREBOARD`) and the **Meta-Harness Explorer** Workbench (`meta-harness-explorer`).
