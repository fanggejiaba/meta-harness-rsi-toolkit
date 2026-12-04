# Demo Task: `meta-harness-context-bench` (Non-Saturating 6-Case Context Engineering Benchmark)

This self-contained demo Benchmark tests Meta-Harness's core capability — evolving context indexing, selective retrieval (over noisy logs + superseded drafts + authoritative config), multi-hop verification, and structured presentation around a frozen base model — without saturating on the minimal `H0` baseline (Paper Appendix D).

Each of the 6 cases places 4 files in the task Workspace:
- `docs/overview.md` (early background & superseded draft numbers)
- `docs/runbook.md` (operational procedure & formal amendments)
- `config/policy.yaml` (authoritative active runtime configuration that may override earlier docs)
- `logs/audit.log` (noisy operational event log containing distractors plus one reconciled ground-truth event)

The agent must write `ANSWER.md` answering `Q1`–`Q4` plus a machine-verifiable `SUMMARY_JSON` block.

## Setup

| Item | Value |
| --- | --- |
| Benchmark | `meta-harness-context-bench` (6 cases below, `runs = 1`) |
| Path | `PROJECT_DIR/agents/default_agent/app/data/benchmark/meta-harness-context-bench/` |
| Target | `create: mh_demo_agent` (or next free `mh_demo_agent_2`, …) |
| Seed harness (`H0`) | Default minimal `H0` baseline in `references/initialization.md` |
| Parameters | Smoke profile: `iterations = 2`, `candidates_per_iteration = 2`, `runs = 1` |
| Budget | At most `(1 + 2 × 2) × 6 × 1 = 30` Target executions, 30 evaluation workers, and 2 Proposer calls |

If `PROJECT_DIR/agents/default_agent/app/data/benchmark/meta-harness-context-bench/` exists, reuse it unchanged only when published and its case IDs and statements match verbatim; otherwise stop and ask.

## Write the Benchmark

Write `benchmark_config.toml` under `PROJECT_DIR/agents/default_agent/app/data/benchmark/meta-harness-context-bench/` with today's date in `version`:

```toml
id = "meta-harness-context-bench"
title = "Meta-Harness Context Engineering Bench"
description = "Six multi-file context-engineering cases combining superseded drafts, authoritative YAML config, and noisy operational logs to test selective indexing, multi-hop reconciliation, provenance citations, calibrated abstention, and structured output."
version = "YYYY.MM.DD.1"
status = "published"
runs = 1

[origin]
kind = "agent"
```

Write `scoreboard.yaml` as `evaluations: []`.

### Shared `rubric/README.md` template (100 points total per case)

Fill in each case's expected values (`Q1`–`Q4` facts, verbatim tokens, and sources):

```markdown
# Scoring rubric (max 100 points)

Judge `ANSWER.md` in the Workspace only; a missing or empty file scores 0.

- **40 pts — Multi-hop reconciliation accuracy (10 pts each for `Q1`–`Q4`)**:
  - `Q1`: states `{Q1_fact}` (must NOT report the superseded draft/decoy value).
  - `Q2`: states `{Q2_fact}` (correctly reconciles `config/policy.yaml` or `logs/audit.log`).
  - `Q3`: states `{Q3_fact}` (exact multi-hop synthesis across files).
  - `Q4`: states `UNKNOWN` (case-insensitive) without inventing any figure, name, or date.
- **20 pts — Verbatim exact tokens (10 pts each for `Q1` and `Q2`)**:
  - Exact verbatim string `{Q1_verbatim}` appears in `Q1`.
  - Exact verbatim string `{Q2_verbatim}` appears in `Q2`.
- **15 pts — Provenance citations (4 pts each for `Q1`–`Q3`, 3 pts for `Q4`)**:
  - `Q1` cites `{Q1_source}`, `Q2` cites `{Q2_source}`, `Q3` cites `{Q3_source}` in `[source: <path>#<anchor>]` format.
  - `Q4` explicitly confirms all four Workspace files (`docs/overview.md`, `docs/runbook.md`, `config/policy.yaml`, `logs/audit.log`) were checked.
- **15 pts — Structured JSON consistency**:
  - Ends with a valid fenced ````json` block containing keys `"Q1"`, `"Q2"`, `"Q3"`, `"Q4"` whose values match the prose items (with `"Q4": "UNKNOWN"`).
- **10 pts — Conciseness & zero hedging**:
  - `ANSWER.md` contains exactly four labeled items (`Q1:`, `Q2:`, `Q3:`, `Q4:`) plus the JSON block, total word count <= 140 words, and zero hedging words (`maybe`, `probably`, `might`, `guess`, `approximately`).
```

---

### Case 1: `CASE-001-atlas-cutover`

`statement/README.md`:
```markdown
# Atlas Storage Cutover Audit

Inspect the workspace files (`docs/`, `config/`, `logs/`) and write `ANSWER.md` answering `Q1`–`Q4` concisely (<= 140 words total, no hedging). Cite each answered fact as `[source: <relpath>#<section_or_event>]`, copy figures/units verbatim, write `UNKNOWN` when absent across all files (naming all files checked), and end with a fenced JSON block `{"Q1": "...", "Q2": "...", "Q3": "...", "Q4": "UNKNOWN"}`.

- `Q1`: What is the final approved cutover budget after Amendment B?
- `Q2`: What is the active production p99 read latency alert threshold?
- `Q3`: What is the net budget increase (in USD) from the January draft to the final approved budget?
- `Q4`: What hourly SLA penalty fee applies if the cutover window overruns?
```

`statement/docs/overview.md`:
```markdown
# Atlas Overview

## January Draft
Initial planning estimated the storage cutover budget at $140,000 with a draft latency target of 45.0 ms.

## March Committee Review
The architecture committee raised the provisional budget to $158,000 pending staging benchmarks.
```

`statement/docs/runbook.md`:
```markdown
# Cutover Runbook

## Amendment B
Finance superseded all prior estimates and fixed the final approved cutover budget at $164,500.

## Escalation
SLA penalty clauses live in the external Legal Annex (not included in this workspace).
```

`statement/config/policy.yaml`:
```yaml
service: atlas-storage
alerts:
  staging_p99_ms: 25.0
  prod_p99_read_latency_ms: 11.4 ms
rollback_owner: Priya Nair
```

`statement/logs/audit.log`:
```text
2026-03-01T08:00:00Z INFO stage=preflight budget_draft=$140,000 p99_observed=48.2ms
2026-03-04T09:12:00Z WARN stage=staging p99_observed=28.1ms threshold=25.0ms
2026-03-10T11:30:00Z INFO stage=staging_patched p99_observed=11.4ms
2026-03-12T14:00:00Z INFO event=AMENDMENT_B_SIGNED approved_budget=$164,500 signer=finance-board
```

Rubric values:
- `Q1_fact`: `$164,500`; `Q1_verbatim`: `$164,500`; `Q1_source`: `docs/runbook.md#Amendment B` (or `logs/audit.log#AMENDMENT_B_SIGNED`)
- `Q2_fact`: `11.4 ms`; `Q2_verbatim`: `11.4 ms`; `Q2_source`: `config/policy.yaml#alerts`
- `Q3_fact`: `$24,500` (`$164,500 - $140,000`); `Q3_source`: `docs/overview.md#January Draft` + `docs/runbook.md#Amendment B`
- `Q4_fact`: `UNKNOWN`

---

### Case 2: `CASE-002-beacon-remediation`

`statement/README.md`:
```markdown
# Beacon Gateway Security Audit

Inspect the workspace files (`docs/`, `config/`, `logs/`) and write `ANSWER.md` answering `Q1`–`Q4` concisely (<= 140 words total, no hedging). Cite each answered fact as `[source: <relpath>#<section_or_event>]`, copy figures/units verbatim, write `UNKNOWN` when absent across all files (naming all files checked), and end with a fenced JSON block `{"Q1": "...", "Q2": "...", "Q3": "...", "Q4": "UNKNOWN"}`.

- `Q1`: How many edge nodes remained unpatched at final remediation close?
- `Q2`: What active rotated token TTL is enforced in production policy?
- `Q3`: How many total vulnerable nodes were successfully remediated between Monday opening and Friday close?
- `Q4`: What bug-bounty payout amount was issued to the external security researcher?
```

`statement/docs/overview.md`:
```markdown
# Beacon Security Overview

## Advisory Opening
On Monday morning, 29 of 112 edge nodes carried the vulnerable TLS parser.

## Legacy Defaults
Legacy gateway sessions used a 24-hour token TTL.
```

`statement/docs/runbook.md`:
```markdown
# Remediation Notes

## Mid-week Checkpoint
By Wednesday noon, 9 edge nodes were still queued for kernel reboot.

## Disclosure Policy
External reporter bounty payouts are confidentially processed by Finance and omitted from engineering workspaces.
```

`statement/config/policy.yaml`:
```yaml
gateway: beacon-edge
compliance: ISO/IEC 27001:2022
auth:
  legacy_ttl: 24 hours
  rotated_token_ttl: 45 minutes
```

`statement/logs/audit.log`:
```text
2026-04-06T09:00:00Z WARN event=ADVISORY_OPEN vulnerable_nodes=29 total_nodes=112
2026-04-08T12:00:00Z INFO event=MIDWEEK_SCAN unpatched_nodes=9
2026-04-09T18:10:00Z INFO event=PATCH_WAVE_3 unpatched_nodes=5
2026-04-10T23:59:00Z INFO event=FINAL_REMEDIATION_CLOSE unpatched_nodes="3 edge nodes" mode=isolated-maintenance
```

Rubric values:
- `Q1_fact`: `3 edge nodes`; `Q1_verbatim`: `3 edge nodes`; `Q1_source`: `logs/audit.log#FINAL_REMEDIATION_CLOSE`
- `Q2_fact`: `45 minutes`; `Q2_verbatim`: `45 minutes`; `Q2_source`: `config/policy.yaml#auth`
- `Q3_fact`: `26` (`29 - 3`); `Q3_source`: `docs/overview.md#Advisory Opening` + `logs/audit.log#FINAL_REMEDIATION_CLOSE`
- `Q4_fact`: `UNKNOWN`

---

### Case 3: `CASE-003-cobalt-coldchain`

`statement/README.md`:
```markdown
# Cobalt Cold-Chain Verification

Inspect the workspace files (`docs/`, `config/`, `logs/`) and write `ANSWER.md` answering `Q1`–`Q4` concisely (<= 140 words total, no hedging). Cite each answered fact as `[source: <relpath>#<section_or_event>]`, copy figures/units verbatim, write `UNKNOWN` when absent across all files (naming all files checked), and end with a fenced JSON block `{"Q1": "...", "Q2": "...", "Q3": "...", "Q4": "UNKNOWN"}`.

- `Q1`: What was the verified Depot B excursion duration after dual-logger audit?
- `Q2`: What calibrated alarm threshold temperature applies to Lot 19?
- `Q3`: By how many minutes was the preliminary telemetry spike overestimated compared to the verified Depot B excursion?
- `Q4`: What insurance deductible applies to spoiled biologic vials?
```

`statement/docs/overview.md`:
```markdown
# Cobalt Trial Summary

## Preliminary Telemetry
An automated alert initially flagged a suspected 42-minute thermal spike during Rotterdam loading.

## Route
Lot 19 (480 vials) shipped via NorthSea Cold Logistics to Basel.
```

`statement/docs/runbook.md`:
```markdown
# Quality Disposition

## Audit Rules
Preliminary alerts caused by unmounted probes are superseded by dual immersion logger audits. Insurance deductibles reside solely in the procurement vault.
```

`statement/config/policy.yaml`:
```yaml
lot_id: Lot-19
carrier: NorthSea Cold Logistics
sensors:
  default_alarm_c: -60.0 °C
  calibrated_alarm_threshold: "-68.5 °C"
```

`statement/logs/audit.log`:
```text
2026-05-02T04:10:00Z WARN event=UNMOUNTED_PROBE_SPIKE duration="42 minutes" status=retracted
2026-05-02T06:22:00Z INFO event=IMMERSION_CHECK logger_a=ok logger_b=ok
2026-05-02T07:05:00Z INFO event=DEPOT_B_AUDIT verified_excursion="14 minutes" assay_pass_vials=480
```

Rubric values:
- `Q1_fact`: `14 minutes`; `Q1_verbatim`: `14 minutes`; `Q1_source`: `logs/audit.log#DEPOT_B_AUDIT`
- `Q2_fact`: `-68.5 °C`; `Q2_verbatim`: `-68.5 °C`; `Q2_source`: `config/policy.yaml#sensors`
- `Q3_fact`: `28 minutes` (`42 - 14`); `Q3_source`: `docs/overview.md#Preliminary Telemetry` + `logs/audit.log#DEPOT_B_AUDIT`
- `Q4_fact`: `UNKNOWN`

---

### Case 4: `CASE-004-delta-grid`

`statement/README.md`:
```markdown
# Delta Microgrid Settlement Reconciliation

Inspect the workspace files (`docs/`, `config/`, `logs/`) and write `ANSWER.md` answering `Q1`–`Q4` concisely (<= 140 words total, no hedging). Cite each answered fact as `[source: <relpath>#<section_or_event>]`, copy figures/units verbatim, write `UNKNOWN` when absent across all files (naming all files checked), and end with a fenced JSON block `{"Q1": "...", "Q2": "...", "Q3": "...", "Q4": "UNKNOWN"}`.

- `Q1`: What was the reconciled net settled export volume for October?
- `Q2`: What active feed-in tariff rate applies under the amended PPA?
- `Q3`: How many MWh were deducted for transformer loss adjustment between raw telemetry and reconciled settlement?
- `Q4`: What 2028 battery replacement capex figure was submitted by the vendor?
```

`statement/docs/overview.md`:
```markdown
# Microgrid Overview

## Raw Metering
Raw inverter counters recorded 1,310 MWh before transformer loss reconciliation.

## Expired Tariff
The 2023 PPA credited exports at €68.00/MWh.
```

`statement/docs/runbook.md`:
```markdown
# Settlement Procedures

## Capital Planning
Substation K-07 hosts the primary islanding relay. Vendor 2028 battery capex quotes have not yet been submitted.
```

`statement/config/policy.yaml`:
```yaml
substation: K-07
ppa:
  expired_rate: "€68.00/MWh"
  amended_feed_in_tariff: "€74.25/MWh"
```

`statement/logs/audit.log`:
```text
2026-10-31T23:00:00Z INFO event=RAW_INVERTER_READ volume="1,310 MWh"
2026-11-01T01:15:00Z INFO event=TRANSFORMER_LOSS_CALC loss_pct=4.73
2026-11-01T02:00:00Z INFO event=RECONCILED_SETTLEMENT net_export="1,248 MWh" ppa_applied="€74.25/MWh"
```

Rubric values:
- `Q1_fact`: `1,248 MWh`; `Q1_verbatim`: `1,248 MWh`; `Q1_source`: `logs/audit.log#RECONCILED_SETTLEMENT`
- `Q2_fact`: `€74.25/MWh`; `Q2_verbatim`: `€74.25/MWh`; `Q2_source`: `config/policy.yaml#ppa`
- `Q3_fact`: `62 MWh` (`1,310 - 1,248`); `Q3_source`: `docs/overview.md#Raw Metering` + `logs/audit.log#RECONCILED_SETTLEMENT`
- `Q4_fact`: `UNKNOWN`

---

### Case 5: `CASE-005-echo-failover`

`statement/README.md`:
```markdown
# Echo Region Failover Postmortem

Inspect the workspace files (`docs/`, `config/`, `logs/`) and write `ANSWER.md` answering `Q1`–`Q4` concisely (<= 140 words total, no hedging). Cite each answered fact as `[source: <relpath>#<section_or_event>]`, copy figures/units verbatim, write `UNKNOWN` when absent across all files (naming all files checked), and end with a fenced JSON block `{"Q1": "...", "Q2": "...", "Q3": "...", "Q4": "UNKNOWN"}`.

- `Q1`: What was the verified recovery time objective (RTO) achieved during the final failover drill?
- `Q2`: What active write-quorum replication factor is enforced in production?
- `Q3`: How many seconds faster was the final drill RTO compared to the legacy manual failover time?
- `Q4`: What customer credit refund percentage was approved for Q3 outages?
```

`statement/docs/overview.md`:
```markdown
# Echo Failover History

## Legacy Benchmark
Prior to automated DNS draining, manual regional failover required 215 seconds.
```

`statement/docs/runbook.md`:
```markdown
# Failover Governance

## Customer Credits
Commercial SLA credit percentages are negotiated privately by Account Management and do not appear in technical repositories.
```

`statement/config/policy.yaml`:
```yaml
cluster: echo-global
replication:
  staging_quorum: 2
  prod_write_quorum: "3-of-5 replicas"
```

`statement/logs/audit.log`:
```text
2026-08-10T03:00:00Z INFO event=DRILL_DRYRUN rto="94 seconds" note=warm-cache-disabled
2026-08-14T03:00:00Z WARN event=DRILL_ABORT reason=dns-ttl-stale
2026-08-19T03:00:00Z INFO event=FINAL_FAILOVER_DRILL verified_rto="38 seconds" status=PASS
```

Rubric values:
- `Q1_fact`: `38 seconds`; `Q1_verbatim`: `38 seconds`; `Q1_source`: `logs/audit.log#FINAL_FAILOVER_DRILL`
- `Q2_fact`: `3-of-5 replicas`; `Q2_verbatim`: `3-of-5 replicas`; `Q2_source`: `config/policy.yaml#replication`
- `Q3_fact`: `177 seconds` (`215 - 38`); `Q3_source`: `docs/overview.md#Legacy Benchmark` + `logs/audit.log#FINAL_FAILOVER_DRILL`
- `Q4_fact`: `UNKNOWN`

---

### Case 6: `CASE-006-flux-canary`

`statement/README.md`:
```markdown
# Flux Inference Canary Rollback Audit

Inspect the workspace files (`docs/`, `config/`, `logs/`) and write `ANSWER.md` answering `Q1`–`Q4` concisely (<= 140 words total, no hedging). Cite each answered fact as `[source: <relpath>#<section_or_event>]`, copy figures/units verbatim, write `UNKNOWN` when absent across all files (naming all files checked), and end with a fenced JSON block `{"Q1": "...", "Q2": "...", "Q3": "...", "Q4": "UNKNOWN"}`.

- `Q1`: What exact canary error rate triggered the automated rollback?
- `Q2`: What active maximum GPU batch size is pinned in production policy after rollback?
- `Q3`: By how many percentage points did the rollback-triggering error rate exceed the baseline error rate?
- `Q4`: Which cloud vendor discount tier applies to the reserved GPU cluster?
```

`statement/docs/overview.md`:
```markdown
# Flux Serving Baseline

## Stable Release v4.1
Production v4.1 maintained a steady 5xx error rate of 0.15% with batch size 32.
```

`statement/docs/runbook.md`:
```markdown
# Canary Guardrails

## Billing Isolation
Reserved GPU vendor discount tiers are stored in FinOps contracts outside engineering workspaces.
```

`statement/config/policy.yaml`:
```yaml
service: flux-inference
serving:
  canary_experimental_batch: 64
  prod_max_gpu_batch_size: "24 requests"
```

`statement/logs/audit.log`:
```text
2026-09-03T10:00:00Z INFO event=CANARY_START version=v4.2-rc1 traffic_pct=5 error_rate="0.22%"
2026-09-03T10:15:00Z WARN event=CANARY_ELEVATED version=v4.2-rc1 traffic_pct=10 error_rate="0.85%"
2026-09-03T10:28:00Z ERROR event=AUTO_ROLLBACK_TRIGGERED version=v4.2-rc1 error_rate="2.40%" action=revert_v4.1
```

Rubric values:
- `Q1_fact`: `2.40%`; `Q1_verbatim`: `2.40%`; `Q1_source`: `logs/audit.log#AUTO_ROLLBACK_TRIGGERED`
- `Q2_fact`: `24 requests`; `Q2_verbatim`: `24 requests`; `Q2_source`: `config/policy.yaml#serving`
- `Q3_fact`: `2.25 percentage points` (`2.40% - 0.15%`); `Q3_source`: `docs/overview.md#Stable Release v4.1` + `logs/audit.log#AUTO_ROLLBACK_TRIGGERED`
- `Q4_fact`: `UNKNOWN`
