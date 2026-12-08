# Source-Mode Harness Evolution Patterns (Dataset-Agnostic Reference)

When optimizing executable agent harnesses (`harness_mode: source` — e.g., Python tool-use loops, terminal scaffolds, or custom orchestration engines), diagnose recurring failure classes in raw execution traces first and prefer **small, falsifiable structural changes** over verbose prompt inflation. Every pattern below is strictly domain- and dataset-agnostic (RFC-0003); apply a pattern only when trace evidence confirms the corresponding failure mode.

---

## 1. Enforced Tool-Calling Contract (Eliminating Text-Only Warning Loops)

- **Trace Symptom**: The frozen Solver emits natural-language status updates or summaries without invoking any tool, causing the scaffold to inject repeated `"no tool calls"` warning turns until context exhaustion (`ContextLengthExceededError`) or task timeout.
- **Structural Mechanism**: Enforce structured action emission at the LLM API layer (e.g., `tool_choice="required"` when a dedicated completion tool exists) and ensure any fallback warning explicitly lists the termination tool alongside action tools.
- **Expected Effect**: Eliminates text-only spin loops, sharply reduces turns and token spend, and prevents context overflow without altering model weights.

## 2. Out-of-Band Atomic File I/O Tools (Bypassing Interactive PTY Escaping)

- **Trace Symptom**: Multi-line code or config generation sent through interactive terminal keystrokes (`tmux send-keys`, shell heredocs, inline quotes) suffers truncation, delimiter collisions, or silent syntax corruption.
- **Structural Mechanism**: Expose a dedicated native `write_file(file_path, content)` tool that writes via base64-encoded direct execution (`mkdir -p` + atomic decode) outside the interactive PTY buffer. Keep the interface minimal and fail-open (returning structured error feedback on permission/path errors so the Solver can recover).
- **Expected Effect**: Higher reliability on code synthesis and multi-file edits with lower runtime/shell error rates.

## 3. Bounded Single-Round Completion Verification (Latched Confirmation Gate)

- **Trace Symptom (Two Extremes)**:
  1. *Zero-round single-shot completion*: Stopping immediately on the first completion signal causes premature termination before verifying edge cases or generated artifacts.
  2. *Unbounded confirmation reset*: Resetting `_pending_completion = False` whenever the Solver runs an intermediate verification command causes 3–6 redundant confirmation cycles.
- **Structural Mechanism**: Latch `_pending_completion = True` upon the first completion call so the Solver receives **exactly one structured verification pass** (capped at 2 completion calls total), while **preserving the full structured verification checklist** in the confirmation prompt (do not strip verification reminders to a bare one-liner on compact Solvers).
- **Expected Effect**: Retains full verification accuracy while trimming redundant trailing turns and cost.

## 4. Turn-0 Read-Only Environment Bootstrapping

- **Trace Symptom**: Early turns across nearly every trajectory spend 3–8 identical commands probing working directory, file layout, installed language runtimes, package managers, and memory/CPU limits.
- **Structural Mechanism**: Execute one short, read-only, timeout-bounded compound shell probe (e.g., 10–15s ceiling, every sub-command guarded with `|| true`) before Turn 1 and inject the compact snapshot into the initial user context. Always **fail open** to an empty string on any probe failure so normal exploration remains unaffected.
- **Expected Effect**: Reclaims early exploration turns and reduces context accumulation across long horizons.

## 5. Bounded Wait Coalescing (Cost Reduction Without Timeout Traps)

- **Trace Symptom**: Long-running compiles, builds, or solvers trigger dozens of consecutive empty/wait LLM turns solely to check whether a background command finished.
- **Structural Mechanism**: Coalesce wait-only turns inside the scaffold (polling terminal state at fixed intervals without calling the LLM) **only with strict safety bounds**:
  - Cap total wall-clock wait per coalesced turn (e.g., `<= 45–60s`) so interactive prompts, deadlocks, or silent hangs are surfaced back to the Solver before consuming the task timeout budget;
  - Break early immediately whenever terminal screen content changes or a shell prompt reappears.
- **Anti-Pattern Warning**: Unbounded scaffold polling slashes LLM cost drastically but traps hung/interactive commands until hard `AgentTimeoutError` kills the trial.

## 6. Diagnostic Tail Preservation & Structural-First Discipline

- **Trace Symptom**: Overly aggressive output compression (e.g., shrinking tail diagnostic windows or over-truncating build/test tracebacks) causes the Solver to miss final assertion errors or linker failures; conversely, stacking long multi-section methodology essays onto prompts inflates cost without fixing tool/control-flow defects.
- **Structural Mechanism**: Preserve generous tail context for compiler/test stderr/stdout, isolate one structural hypothesis per candidate iteration, and verify causal flips against the parent candidate (`mh-db.mjs diff`) before stacking additional changes.
