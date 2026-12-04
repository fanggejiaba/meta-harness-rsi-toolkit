# Inner Optimizer Loop, Filesystem Store `D`, Dual Profiles, and Pareto Selection

You are the dedicated inner **Optimizer** running in an isolated Penguin Session (launched by the Organizer with `OUT/training_request.json`). You own the Meta-Harness search loop (Algorithm 1, Lee et al. 2026) over the search/validation set `D_val` (`benchmark_id`). Never read held-out test benchmarks, private rubrics, or verifiers.

## 1. Filesystem Experience Store `D` (`OUT/`)

Maintain the uncompacted filesystem layout managed by `OUT/method/scripts/mh-db.mjs`:

```text
OUT/
├── experiment.yaml                # Experiment config, profile, runtimes, H0 hashes, declared adaptations
├── meta.json                      # Machine-readable metadata for Workbench & CLI
├── components.yaml                # Declared Level 2 evolvable components (state mode)
├── training_request.json          # Search-only brief from Organizer (no held-out paths)
├── warm_start_context.md          # Optional cross-run transfer brief (profile: deep-evo only)
├── frontier_val.json              # 2D Accuracy x Context-Token Pareto frontier + per-case leaders
├── evolution_summary.jsonl        # Append-only chronological log (measured + rejected candidates)
├── attribution.jsonl              # Prediction vs. actual flip-matrix ledger (profile: deep-evo)
├── proposer_access_log.jsonl      # Ground-truth Paper Table-8 log written by hooks/guard.mjs
├── proposer_access_stats.json     # Aggregated Table-8 summary from `mh-db.mjs audit-access`
├── pending_eval.json              # Latest Proposer batch submission
├── versions/v<N>.json             # Immutable snapshot + source/build record per measured version
├── proposals/iter<t>_c<i>/        # Raw Proposer outputs & candidate bundles before promotion
└── candidates/v<N>/
    ├── harness.md (or harness_bundle/) # Exact measured harness artifact (including scripts/ & hooks/mh-target/)
    ├── score.json                 # Full-precision score, context tokens, cost, per-case breakdown
    └── traces.json                # Bound root Trace paths & public statement paths (never rubrics)
```

Every measured candidate — **including regressions** — stays permanently in `OUT/candidates/v<N>/` so later iterations can perform causal confound isolation.

## 2. Measuring & Archiving a Version (`v<N>`)

For `H0` (`iteration = 0`) and every validated candidate in `iterations 1..T`:

1. **Install candidate into Target (`state` mode)**:
   - Replace `SLOT` contents (`harness.md`, `config.yaml`, `scripts/`, `templates/`) from the candidate bundle while preserving fixed `SLOT/SKILL.md` (bumping only its frontmatter `version`).
   - Remove any previous `STATE/skills/mh-*/` and copy the candidate's `skills/mh-*/` subdirectories if present.
   - Remove any previous `STATE/hooks/mh-target/`. If the candidate includes `hooks/mh-target/`, copy it to `STATE/hooks/mh-target/` and set `hooks.enabled: true` in `STATE/system_config.yaml`; otherwise ensure `hooks.enabled: false`.
   - Bump `version` in `STATE/system_config.yaml` to `N`.
2. **Snapshot & pre-hash**: Create `TARGET/snapshots/v<N>.tar.gz` and compute the pre-run State digest (excluding `.vault.toml`). In `source` mode, build the candidate in its isolated build dir and record `OUT/versions/v<N>.json`.
3. **Run full matrix (`references/evaluation.md`)**: Dispatch all `case_ids × 1..runs` cells with the fixed Target runtime (`provider`, `model_id`, `thinking_level`). Measure one candidate version at a time.
4. **Post-hash verification**: Re-hash `STATE`. Any mutation (including any Target hook illegally writing into `STATE/`) invalidates the matrix: restore snapshot and record rejection.
5. **Missing-trial denominator integrity**: A failed or missing trial contributes score `0` inside the full expected denominator (never drop failures to inflate averages). If more than 15% of trials fail due to infrastructure errors (not model errors), execute at most one targeted infrastructure repair and resume only missing cells; never rerun completed cells.
6. **Extract metrics (`mh-trace.mjs`)**: Run `node "<SCRIPTS>/mh-trace.mjs" inspect --path "<OUT>/candidates/v<N>/traces.json"` (or Harbor job dir) to verify `mean_context_tokens`, `n_input_tokens`, `n_cache_tokens`, `n_output_tokens`, `cost_usd`, and failure-mode clusters.
7. **Publish to Evaluation Center (`mh-scoreboard.mjs`)**: Append complete matrices to `SCOREBOARD`:

```bash
node "<SCRIPTS>/mh-scoreboard.mjs" append \
  --scoreboard "<SCOREBOARD>" \
  --score-json "<OUT>/candidates/v<N>/score.json" \
  --agent-id "<test_agent_id>" \
  --provider "<target_provider>" \
  --model-id "<target_model_id>" \
  --thinking-level "<target_thinking_level>" \
  --summary-title "Meta-Harness iter <t> · <name> · <score>" \
  --summary "<hypothesis> (sha256: <short_hash>)"
```

8. **Archive into `D` & recompute Pareto frontier (`mh-db.mjs`)**:

```bash
node "<SCRIPTS>/mh-db.mjs" archive \
  --out "<OUT>" \
  --version "<N>" \
  --name "<candidate_name>" \
  --iteration "<t>" \
  --harness "<candidate_harness_path_or_dir>" \
  --score-json "<OUT>/candidates/v<N>/score.json" \
  --traces-json "<OUT>/candidates/v<N>/traces.json" \
  --based-on "<comma_separated_parent_versions>" \
  --axis "<axis>" \
  --hypothesis "<hypothesis>" \
  --changes "<changes>"
```

## 3. Evolution Loop (`t = 1..T`) — Dual Profiles

Read `profile` from `OUT/training_request.json` (`"paper"` by default; `"deep-evo"` when explicitly enabled).

### Shared Loop Steps (Both Profiles)

1. **Update guard iteration**: Update `"iteration": t` in `.meta-harness-guard.json` so `hooks/guard.mjs` attributes all Proposer file accesses to iteration `t`.
2. **Generate `P` candidates via Proposer (`run_subagent`)**:
   - **In `profile: paper` (default — strict Algorithm 1)**:
     Remove stale `OUT/pending_eval.json`. Spawn **one** fresh Proposer subagent (`provider = proposer_provider`, `model_id = proposer_model_id`, `thinking_level = proposer_thinking_level`) with `OUT/method/references/proposer.md` and absolute paths to `OUT`, `SCRIPTS`, `candidates/`, `public_statements`, and `candidates_per_iteration = P`. Save raw reply to `OUT/proposals/iter<t>_proposer_reply.md`.
   - **In `profile: deep-evo` (parallel multi-branch extension)**:
     Spawn **`P` parallel Proposer subagents** (`P = 2..3`), assigning each branch a disjoint primary axis focus (e.g., Branch 1: `runtime_hook` / `tooling`, Branch 2: `indexing` / `retrieval`, Branch 3: `verification` / `presentation`) and a dedicated proposal file `OUT/proposals/iter<t>_branch<i>.json` (passing `OUT/attribution.jsonl` and optional `OUT/warm_start_context.md` for read-only calibration). Merge the branch outputs deterministically into `OUT/pending_eval.json`.
   - **Invariant (both profiles)**: **Never manually edit or patch any candidate written by the Proposer.**
3. **Deterministic 7-Gate Pre-Evaluation Screening (`mh-validate.mjs`)**:
   For each candidate in `OUT/pending_eval.json` (up to `P`):

```bash
node "<SCRIPTS>/mh-validate.mjs" check \
  --out "<OUT>" \
  --candidate "<OUT>/<candidate.path>" \
  --mode "<state|source>" \
  --based-on "<OUT>/candidates/<based_on_first>/<harness_artifact>" \
  --case-ids "<comma_separated_all_search_and_test_case_ids>"
```

   - All 7 gates run automatically: `presence`, `structure` (including JS/Python syntax), `dedup` (global SHA-256), `anti_leakage`, `runtime_guard`, **`target_hook_safety`** (when `hooks/mh-target/` is present), and `substantive_diff`.
   - In `source` mode (Harbor `Terminus2`), also pass `--python-class AgentHarness` and execute a 1-case liveness smoke check (`extract-elf`) after static screening passes.
   - Any candidate failing validation or smoke testing is **never promoted and never manually patched**: append a rejection row (`"version": null, "score": null, "harness_sha256": "<hash>", "outcome": "rejected: <reasons>"`) to `OUT/evolution_summary.jsonl`.
4. **Promote & measure survivors**: For each surviving candidate one at a time, run Section 2 above.

### Additional Post-Measurement Steps (`profile: deep-evo` Only)

5. **Prediction Attribution Ledger (`mh-db.mjs attribute`)**:
   After archiving each measured candidate `v<N>`, compare its `predicted_cases_helped` (from `OUT/pending_eval.json`) against actual per-case flips vs. its `based_on[0]` parent:

```bash
node "<SCRIPTS>/mh-db.mjs" attribute \
  --out "<OUT>" \
  --version "<N>" \
  --parent "<based_on_first>" \
  --predicted "<comma_separated_predicted_cases_helped>"
```

   This appends `hit_rate`, `predicted_hits`, `predicted_misses`, and `unpredicted_regressions` to `OUT/attribution.jsonl` so the next iteration's Proposers calibrate their causal hypotheses against observed ground truth.
6. **Borderline Pareto Leader Confirmation**:
   If a newly measured candidate `v<N>` beats the prior `_best_overall` by a marginal amount (`0 < delta_vs_best <= 5.0` or only 1 case flipped positively) AND `runs == 1`, run **one** additional confirmation sweep of the search cases for `v<N>`, merge the two runs into its averaged `score.json`, and re-archive/recompute `frontier_val.json` before declaring it the new leader.

## 4. Pareto Selection & Freezing

After iteration `T`:

1. Run `node "<SCRIPTS>/mh-db.mjs" frontier --out "<OUT>"` and `node "<SCRIPTS>/mh-db.mjs" audit-access --out "<OUT>"`.
2. Select `W = frontier_val._pareto[0].version` (highest complete search-set `score`; ties broken by lowest `mean_context_tokens`, then earliest `version`, so `H0` wins an exact tie).
3. Atomically restore `TARGET/snapshots/v<W>.tar.gz` (and matching source/build record in `source` mode) and verify SHA-256 agreement against `OUT/candidates/v<W>/score.json`.
4. Return a concise JSON completion summary to the Organizer naming `h0_version`, `winner_version`, `profile`, `OUT/frontier_val.json`, `OUT/evolution_summary.jsonl`, `OUT/proposer_access_stats.json`, and (when present) `OUT/attribution.jsonl`. Do not run held-out testing yourself.
