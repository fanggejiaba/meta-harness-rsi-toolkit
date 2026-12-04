# In-Container Harbor Continuous-Session Mode (`GDPevo-essential`)

When Meta-Harness runs inside a single continuous Harbor training container (such as the six `Prism-Shadow/gdpevo-essential` scenarios, where `/app/train_tasks/train_001..train_005/` and a live train-only `POST http://127.0.0.1:<port>/api/judge` endpoint run inside the container), adapt the Meta-Harness Algorithm 1 loop cleanly to the container contract without violating anti-leakage or zero-hardcoding invariants.

## 1. Container Layout & Training Protocol

Inside the Harbor Train container:
- Read `/app/environment_access.md` first to learn the live business API base URL, authentication, schema/endpoints, and training judge URL (`POST /api/judge`).
- Locate the bundled Node 24 binary and Skill directory cleanly (GDPevo base images are `python:3.12-slim` where PenguinHarness's Node 24 lives at `/opt/penguin-bench/node/bin/node`):
  ```bash
  NODE_BIN="$(command -v node || echo /opt/penguin-bench/node/bin/node)"
  SKILL_DIR="$(find /opt/penguin-bench/home -maxdepth 6 -type d -name meta-harness-rsi-toolkit 2>/dev/null | head -n 1)"
  ```
- Initialize the filesystem experience store `D` at `OUT=/tmp/mh_out` using `"$NODE_BIN" "$SKILL_DIR/scripts/mh-db.mjs" init --out /tmp/mh_out --experiment-id gdpevo-train --mode state --profile deep-evo` (or `paper`).
- Keep `OUT/` strictly under `/tmp/mh_out` during search, then copy it into `/app/submission/meta-harness-out/` before finishing.

### Measuring a Candidate Harness (`H_0`, `H_1`, …, `H_K`)

To keep every training task's execution trace clean and prevent cross-task context bleed:
1. Write the candidate harness bundle under `/tmp/mh_out/proposals/v<N>/` containing:
   - `SKILL.md` (standalone reusable Skill for this business domain — self-contained entry point);
   - `harness.md` (4-section Meta-Harness policy: `Context Storage & Indexing`, `Context Retrieval`, `Context Presentation`, `Verification & Output`);
   - Optional general-purpose helper scripts under `scripts/` (e.g., deterministic API pagination/query clients, numeric aggregators, JSON schema/template validators in Python 3 or Node 24 ESM). **Fail-open contract**: every helper/solver script MUST explicitly detect unseen task families or unexpected API schemas and fail open with a structured diagnostic returning control to general reasoning rather than spinning in CLI retry loops or emitting partial drafts;
   - Optional stateless Target hook under `hooks/mh-target/` (if the scenario benefits from `pre_tool_use` loop breaking or bounded `stop` schema verification).
2. Screen every non-baseline candidate through `node "$SKILL_DIR/scripts/mh-validate.mjs" check --out /tmp/mh_out --candidate /tmp/mh_out/proposals/v<N> --mode state --case-ids train_001,train_002,train_003,train_004,train_005` before evaluating.
   - **Zero overfitting**: Candidate files MUST NEVER mention `train_001..train_005`, specific training ticket/account/entity IDs, or hardcoded training answers. Every workflow, API pattern, formula, and helper script must transfer verbatim to unseen held-out test tasks in the same company environment.
3. For each of `train_001` through `train_005`, dispatch a fresh isolated **`run_subagent`** worker instructed to solve ONLY that single task using ONLY the candidate harness bundle (`/tmp/mh_out/proposals/v<N>/`) and `/app/environment_access.md`, writing its JSON answer to `/tmp/mh_out/runs/v<N>/<task_id>_answer.json`.
   - Never pass `POST /api/judge` access to the Target worker; only the outer Optimizer calls `POST /api/judge` after the worker finishes!
4. Score each worker's JSON answer via `POST /api/judge`, record full judge feedback + worker trace path + normalized `0..100` score (`round(reward * 100, 4)`) into `/tmp/mh_out/candidates/v<N>/score.json` and `traces.json`, and archive with `mh-db.mjs archive`.

### Iterative Proposer Diagnosis (`t = 1..T`)

In each evolution iteration `t`:
1. Inspect `mh-db.mjs frontier`, `mh-db.mjs top-k`, `mh-db.mjs diff`, and raw worker execution traces + `/api/judge` error diagnostics for the lowest-scoring training tasks.
2. Identify **generalizable domain/harness root causes** — e.g., missing API pagination, unparsed attachment formats (CSV/PDF/XLSX/JSON), wrong field/date/rounding conventions in the company environment, missing cross-endpoint reconciliation, or schema validation bugs.
3. Propose `P` distinct, falsifiable Level 2 candidate bundles (updating `harness.md`, `SKILL.md`, and/or deterministic helper `scripts/`), screen via `mh-validate.mjs`, evaluate across `train_001..train_005`, archive, and (in `deep-evo`) log `mh-db.mjs attribute`.

### Final Submission Export (Before Session Ends)

1. Select the Pareto winner `v<W>` (`mh-db.mjs frontier --out /tmp/mh_out`).
2. Copy the frozen winning harness bundle (`SKILL.md`, `harness.md`, `scripts/`, `templates/`, `config.yaml`, and optional `hooks/mh-target/` if emitted) into `/app/submission/skill/` (ensuring `SKILL.md` explicitly directs the held-out Test agent to read `harness.md` and run any bundled `scripts/`).
3. Copy the highest-scoring verified training answer for each task into `/app/submission/answers/train_001.json` through `train_005.json`.
4. Copy the Meta-Harness experience store (`/tmp/mh_out/{meta.json,frontier_val.json,evolution_summary.jsonl,attribution.jsonl,candidates/}`) into `/app/submission/meta-harness-out/` so Harbor exports the full learning curve and Pareto frontier under `artifacts/submission/meta-harness-out/` for direct visualization in **Meta-Harness Explorer**.
5. Confirm `/app/submission/skill/` passes `mh-validate.mjs check` with zero training-ID leakage.

## 2. Freezing `agent_state_tar` for Held-Out Harbor Test (`penguin_agent:PenguinAgent`)

After Harbor exports the Train trial's `artifacts/submission/skill/`:
1. Assemble a clean frozen Target `agent_state` staging directory containing **ONLY** the learned harness (NO `meta-harness-rsi-toolkit` optimizer skill, NO `.vault.toml`):
   - `skills/meta-harness/` ← contents of `artifacts/submission/skill/` (`SKILL.md`, `harness.md`, `scripts/`, `config.yaml`, etc., excluding any `hooks/` subfolder moved to top-level `hooks/mh-target/`);
   - `AGENTS.md` ← reader line instructing the frozen Target to read `skills/meta-harness/SKILL.md` and `skills/meta-harness/harness.md` in full before acting;
   - `system_config.yaml` ← set `compaction.max_session_turns: -1`, `memory.enabled: false`, and `hooks.enabled: true` only when a validated `hooks/mh-target/` package is shipped (otherwise `hooks.enabled: false`);
   - Optional `hooks/mh-target/` (if emitted and `target_hook_safety`-validated).
2. Pack with archive root at `agent_state/` contents (`penguin_agent` extracts directly with `tar -xzf ... -C <agent_state>`; set `COPYFILE_DISABLE=1` on macOS to prevent AppleDouble `._*` entries):
   ```bash
   COPYFILE_DISABLE=1 tar -czf frozen_state.tar.gz -C "$STAGE_AGENT_STATE" .
   shasum -a 256 frozen_state.tar.gz
   ```
3. Evaluate matched Baseline (stock `default_agent`, no `agent_state_tar`) and frozen Evolved (`--ak agent_state_tar=/abs/path/to/frozen_state.tar.gz`) on the 5 held-out Test tasks using `penguin_agent:PenguinAgent` with identical `model_name`, `thinking`, `penguin_version`, and `install_bundle`.
