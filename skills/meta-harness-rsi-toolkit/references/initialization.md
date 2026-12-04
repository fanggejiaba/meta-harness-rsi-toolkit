# Initialize the Target Harness (`H0`) & Guardrail

Prepare the **Target** (`test_agent_id`), **Optimizer**, and runtime guardrail before measuring `H0`. Supports both **Level 2 multi-component State mode** (`harness_mode: state`) and full code-space **Source mode** (`harness_mode: source`). Proposing new harnesses belongs strictly to the inner search loop, never here.

## 1. Target Agent Preparation

- **`create: <id>`**: Confirm `PROJECT_DIR/agents/<id>` does not exist, then register via the server CLI:

```bash
PROJECT_DIR="<app_data_dir>"
PROJECT_ID="$(basename "$PROJECT_DIR")"
PARENT_DIR="$(dirname "$PROJECT_DIR")"
if [ "$(basename "$PARENT_DIR")" = "projects" ]; then
  PENGUIN_HOME="$(dirname "$PARENT_DIR")"
else
  PENGUIN_HOME="$PARENT_DIR"
fi
export PENGUIN_HOME
penguin agent create --agent-id "<id>" --project-id "$PROJECT_ID" --json
```

  Set `memory.enabled: false` and `hooks.enabled: false` in `STATE/system_config.yaml` (replacing keys, never duplicating) for `H0` so each baseline Case executes from a clean State. (When a subsequent candidate ships a validated `hooks/mh-target/` package, flip `hooks.enabled: true` strictly for that candidate and revert to `false` for candidates without Target hooks.) A fresh Target starts at `version: 1`.
- **Existing Target**: Must differ from Organizer and Optimizer and must not already own `STATE/skills/meta-harness/` (unless resuming the exact same `experiment.yaml` with matching hashes). Ensure `STATE/memory/user/MEMORY.md` exists, snapshot its current version, and increment `version` to `max(current, snapshots, scoreboard) + 1`.

## 2. Mode A: Level 2 Multi-Component State Harness (`harness_mode: state`)

Meta-Harness in `state` mode evolves **5 bounded code-space components** inside `STATE` (recorded explicitly in `OUT/components.yaml`):

```text
STATE/
├── skills/
│   ├── meta-harness/         # Primary harness slot (SLOT)
│   │   ├── SKILL.md          # Fixed entry loader (only frontmatter `version` bumps per candidate)
│   │   ├── harness.md        # Required 4-section core policy (Indexing, Retrieval, Presentation, Verification)
│   │   ├── config.yaml       # Optional declarative parameters (truncation caps, step budgets, top-k)
│   │   ├── scripts/          # Optional executable helper scripts (Node ESM / Python) invoked by Target
│   │   └── templates/        # Optional output or checklist templates
│   └── mh-*/                 # Optional specialized sub-skills (each with valid SKILL.md)
└── hooks/
    └── mh-target/            # Optional stateless Target runtime hook package (pre_tool_use / stop / user_prompt)
        ├── hooks.json        # PenguinHarness hook manifest (name: "mh-target", dated version, timeouts <= 30s)
        ├── pre_tool_use.mjs  # Optional loop-breaker / command-safety / read-budget guardrail
        └── stop.mjs          # Optional bounded output/verification checker (max_continues <= 2)
```

### Target Hook Statelessness Contract (Critical for State Hash Integrity)

PenguinHarness verifies `STATE` SHA-256 before and after every benchmark Case (`references/evaluation.md` pre/post hash check). Any Target hook under `STATE/hooks/mh-target/` **MUST be 100% stateless with respect to `STATE/`**:

- It may read `stdin` JSON (`{ hook, session_id, trace_path, tool_name?, tool_call_id?, arguments? }`), `trace_path`, and the task's **current working directory** (workspace).
- Any ephemeral counter (e.g., tracking repeated tool calls or `stop` retry count) **MUST** live in `os.tmpdir()` (`/tmp/mh-target-<session_id>-*.json`), **NEVER** inside `STATE/`, `agent_state/`, or the task workspace.
- Every `stop` hook returning `decision: "continue"` **MUST** enforce an explicit upper bound (at most `2` continuations per session) so it can never create an infinite loop.
- `mh-validate.mjs` enforces all of the above via its **`target_hook_safety`** gate before any candidate is promoted.

### Installing `H0`

Write `SLOT/SKILL.md` with today's dated version (`YYYY.MM.DD.1`):

```markdown
---
name: meta-harness
description: Context-management and task-solving harness of this agent. Read harness.md in full before acting on any task.
version: YYYY.MM.DD.1
---

Read `harness.md` in this directory in full before any substantive action on a task, and follow its indexing, retrieval, presentation, verification, and helper-script procedure (`scripts/`, `config.yaml`, `templates/`, and any `mh-*` sub-skills when present) within the task's own access and output requirements. Never modify this Skill, `harness.md`, `hooks/`, or anything else in your Agent State while solving a task.
```

Write the minimal `H0` seed into `SLOT/harness.md` (unless the user supplied a custom initial harness):

```markdown
# Harness (H0 Baseline)

## Context Storage & Indexing
Inspect the current Workspace directly as needed.

## Context Retrieval
Read files mentioned in the task statement to find the information needed to answer.

## Context Presentation
Use the retrieved facts directly when drafting the output.

## Verification & Output
Write the output requested by the task statement and finish.
```

Append this exact reader line once to `STATE/AGENTS.md` (after a blank line if non-empty):

```text
Before any substantive action on a task, read skills/meta-harness/SKILL.md and skills/meta-harness/harness.md in your Agent State in full, and follow them.
```

Write `OUT/components.yaml` recording the declared Level 2 scope:

```yaml
harness_mode: state
level: 2
evolvable_components:
  - skills/meta-harness/harness.md
  - skills/meta-harness/config.yaml
  - skills/meta-harness/scripts/
  - skills/meta-harness/templates/
  - skills/mh-*/
  - hooks/mh-target/
immutable_components:
  - system_config.yaml (except version and hooks.enabled toggle for validated mh-target)
  - skills/meta-harness/SKILL.md (except frontmatter version bump)
  - .vault.toml
```

## 3. Mode B: Isolated Code-Space Source Harness (`harness_mode: source`)

When `harness_source` is supplied (Harbor `Terminus2` Python agents such as unmodified `agents/baseline_kira.py`, Python `MemorySystem` modules, or an isolated PenguinHarness source checkout):

1. Create an isolated working copy under `OUT/source_repo/` (never mutate the Organizer's or Optimizer's own installation). Record the starting Git commit, file SHA-256 (e.g., `baseline_kira.py` upstream SHA-256), editable paths, and build/launch recipe in `OUT/experiment.yaml`.
2. For an isolated **PenguinHarness source checkout**, build via `pnpm` into a candidate-specific `install_bundle` and pass `--ak install_bundle=<candidate_bundle>` to Harbor (or run local CLI with `unset PENGUIN_API_URL PENGUIN_API_TOKEN PENGUIN_SESSION_ID` and an isolated `PENGUIN_HOME`). Never fall back to a stock CLI/bundle if a candidate build fails.
3. For **Harbor `Terminus2` Python agents**, verify unmodified `baseline_kira.py` imports and subclasses `harbor.agents.terminus_2.terminus_2.Terminus2` cleanly, and require a 1-case liveness smoke test (`extract-elf`) on every surviving candidate before full evaluation.
4. Keep every measured version's build/code artifact immutable under `OUT/versions/v<N>.json` so restoring any version restores both State and code.

## 4. Snapshots, Atomic Restoration & Runtime Guardrail

Snapshot before every measurement (never overwrite an existing `v<N>.tar.gz`):

```bash
cd "<TARGET>" && mkdir -p snapshots && { [ -e "snapshots/v<N>.tar.gz" ] \
  || { tar --exclude=.vault.toml -czf "snapshots/v<N>.tar.gz.tmp" agent_state \
       && mv "snapshots/v<N>.tar.gz.tmp" "snapshots/v<N>.tar.gz"; }; }
```

Restore a frozen version `W` atomically while preserving `.vault.toml`:

```bash
cd "<TARGET>" && STAGE="$(mktemp -d .restore-XXXXXX)" && tar -xzf "snapshots/v<W>.tar.gz" -C "$STAGE" \
  && { [ ! -e agent_state/.vault.toml ] || cp -p agent_state/.vault.toml "$STAGE/agent_state/"; } \
  && mv agent_state "$STAGE/replaced" && mv "$STAGE/agent_state" agent_state && rm -r "$STAGE"
```

Activate the plugin's runtime `pre_tool_use` guardrail (`hooks/guard.mjs`) for the Optimizer/Proposer by writing `.meta-harness-guard.json` into the Optimizer's Agent directory (`<PROJECT_DIR>/agents/<optimizer_agent_id>/.meta-harness-guard.json`, and also beside the hook script if desired) and ensuring `hooks.enabled: true` in the Optimizer's `system_config.yaml` (remember to remove or set `"active": false` when the experiment finishes):

```json
{
  "active": true,
  "experiment_dir": "<absolute OUT>",
  "iteration": 0,
  "held_out_paths": ["<absolute TEST_BENCHMARK_DIR if any>"],
  "immutable_paths": [
    "baseline_kira.py",
    "baseline_terminus2.py",
    "meta_harness.py",
    "system_config.yaml"
  ]
}
```

Record `OUT/versions/v<h0_version>.json` with the State snapshot path, State digest, slot/source SHA-256 digests, and build recipe.
