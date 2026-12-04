import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const MH_DB = path.resolve(import.meta.dirname, "../skills/meta-harness-rsi-toolkit/scripts/mh-db.mjs");
const tmpDirs: string[] = [];

function mkTmp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-db-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function runDb(args: string[]) {
  return execFileSync(process.execPath, [MH_DB, ...args], { encoding: "utf8" });
}

describe("mh-db.mjs Experience Store CLI", () => {
  it("initializes OUT/, archives candidates, computes 2D Pareto frontier & pre-iteration deltas", () => {
    const root = mkTmp();
    const outDir = path.join(root, "OUT");
    const initRes = JSON.parse(
      runDb(["init", "--out", outDir, "--experiment-id", "exp-1", "--target", "demo_agent", "--benchmark", "bench-a", "--profile", "deep-evo"]),
    );
    expect(initRes.meta.profile).toBe("deep-evo");

    const h0 = path.join(root, "h0.md");
    const h1 = path.join(root, "h1.md");
    const h2 = path.join(root, "h2.md");
    fs.writeFileSync(h0, "# H0\n## Context Storage & Indexing\nA\n## Context Retrieval\nB\n## Context Presentation\nC\n## Verification & Output\nD\n");
    fs.writeFileSync(h1, "# H1\n## Context Storage & Indexing\nIndex all files first.\n## Context Retrieval\nB\n## Context Presentation\nC\n## Verification & Output\nD\n");
    fs.writeFileSync(h2, "# H2\n## Context Storage & Indexing\nLean grep index.\n## Context Retrieval\nB\n## Context Presentation\nC\n## Verification & Output\nD\n");

    const s0 = path.join(root, "s0.json");
    const s1 = path.join(root, "s1.json");
    const s2 = path.join(root, "s2.json");
    fs.writeFileSync(s0, JSON.stringify({ score: 50, mean_context_tokens: 8000, cases: { c1: { mean_score: 100 }, c2: { mean_score: 0 } } }));
    fs.writeFileSync(s1, JSON.stringify({ score: 90, mean_context_tokens: 6000, cases: { c1: { mean_score: 100 }, c2: { mean_score: 80 } } }));
    fs.writeFileSync(s2, JSON.stringify({ score: 80, mean_context_tokens: 2500, cases: { c1: { mean_score: 80 }, c2: { mean_score: 80 } } }));

    const a0 = JSON.parse(runDb(["archive", "--out", outDir, "--version", "1", "--name", "h0_baseline", "--iteration", "0", "--harness", h0, "--score-json", s0]));
    expect(a0.archived.delta_vs_best).toBe(0);

    const a1 = JSON.parse(runDb(["archive", "--out", outDir, "--version", "2", "--name", "index_first", "--iteration", "1", "--harness", h1, "--score-json", s1, "--based-on", "v1"]));
    expect(a1.archived.delta_vs_best).toBe(40);
    expect(a1.frontier_best.version).toBe(2);

    const a2 = JSON.parse(runDb(["archive", "--out", outDir, "--version", "3", "--name", "lean_grep", "--iteration", "1", "--harness", h2, "--score-json", s2, "--based-on", "v1"]));
    expect(a2.archived.delta_vs_best).toBe(-10);

    const frontier = JSON.parse(runDb(["frontier", "--out", outDir]));
    expect(frontier._best_overall.version).toBe(2);
    expect(frontier._pareto.map((p: { version: number }) => p.version)).toEqual([2, 3]);
    expect(frontier.cases.c2.best_version).toBe(3);

    const diff = JSON.parse(runDb(["diff", "--out", outDir, "--from", "v1", "--to", "v2"]));
    expect(diff.score_delta).toBe(40);
    expect(diff.flip_summary).toEqual({ gained_count: 1, lost_count: 0, unchanged_count: 1 });
    expect(diff.unified_diff).toContain("+Index all files first.");
  });

  it("computes causal attribution ledger (attribute) and cross-run warm-start brief (warm-start)", () => {
    const root = mkTmp();
    const outDir = path.join(root, "OUT_PRIOR");
    runDb(["init", "--out", outDir, "--experiment-id", "prior-exp", "--profile", "deep-evo"]);

    const b0 = path.join(root, "bundle0");
    const b1 = path.join(root, "bundle1");
    fs.mkdirSync(b0, { recursive: true });
    fs.mkdirSync(path.join(b1, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(b0, "harness.md"), "# H0\nBase\n");
    fs.writeFileSync(path.join(b1, "harness.md"), "# H1\nWith helper script\n");
    fs.writeFileSync(path.join(b1, "scripts", "scan.mjs"), "console.log('scan');\n");

    const s0 = path.join(root, "s0.json");
    const s1 = path.join(root, "s1.json");
    fs.writeFileSync(s0, JSON.stringify({ score: 50, mean_context_tokens: 9000, cases: { c1: { mean_score: 0 }, c2: { mean_score: 100 }, c3: { mean_score: 50 } } }));
    fs.writeFileSync(s1, JSON.stringify({ score: 66.67, mean_context_tokens: 4500, cases: { c1: { mean_score: 100 }, c2: { mean_score: 50 }, c3: { mean_score: 50 } } }));

    runDb(["archive", "--out", outDir, "--version", "1", "--name", "h0", "--iteration", "0", "--harness", b0, "--score-json", s0]);
    runDb(["archive", "--out", outDir, "--version", "2", "--name", "bundle_scan", "--iteration", "1", "--harness", b1, "--score-json", s1, "--based-on", "v1", "--axis", "tooling", "--hypothesis", "Deterministic workspace scan fixes c1 & c3"]);

    // Multi-file bundle diff should include scripts/scan.mjs
    const diff = JSON.parse(runDb(["diff", "--out", outDir, "--from", "v1", "--to", "v2"]));
    expect(diff.unified_diff).toContain("=== scripts/scan.mjs ===");

    // Attribution: predicted c1,c3 -> c1 gained (hit), c3 unchanged (miss), c2 lost (unpredicted regression)
    const attr = JSON.parse(runDb(["attribute", "--out", outDir, "--version", "2", "--parent", "v1", "--predicted", "c1,c3"]));
    expect(attr.hit_rate).toBe(0.5);
    expect(attr.predicted_hits).toEqual(["c1"]);
    expect(attr.predicted_misses).toEqual(["c3"]);
    expect(attr.unpredicted_regressions).toEqual(["c2"]);
    expect(fs.existsSync(path.join(outDir, "attribution.jsonl"))).toBe(true);

    // Warm-start into a fresh experiment OUT_NEXT
    const nextOut = path.join(root, "OUT_NEXT");
    runDb(["init", "--out", nextOut, "--experiment-id", "next-exp", "--profile", "deep-evo"]);
    const ws = JSON.parse(runDb(["warm-start", "--out", nextOut, "--from", outDir]));
    expect(ws.ok).toBe(true);
    expect(ws.pareto_transferred).toBeGreaterThanOrEqual(1);
    const md = fs.readFileSync(ws.warm_start_md, "utf8");
    expect(md).toContain("bundle_scan");
    expect(md).toContain("Deterministic workspace scan");
    expect(md).toContain("50%");
  });

  it("syncs a Stanford TB2 / Harbor run (logs + jobs + agents) into standard OUT/", () => {
    const root = mkTmp();
    const logsDir = path.join(root, "logs");
    const jobsDir = path.join(root, "jobs");
    const agentsDir = path.join(root, "agents");
    fs.mkdirSync(logsDir, { recursive: true });
    fs.mkdirSync(path.join(jobsDir, "kira-baseline-t1", "task_alpha__1"), { recursive: true });
    fs.mkdirSync(path.join(jobsDir, "kira-baseline-t1", "task_beta__2"), { recursive: true });
    fs.mkdirSync(path.join(jobsDir, "iter1_bootstrap", "task_alpha__3"), { recursive: true });
    fs.mkdirSync(path.join(jobsDir, "iter1_bootstrap", "task_beta__4"), { recursive: true });
    fs.mkdirSync(agentsDir, { recursive: true });

    fs.writeFileSync(path.join(agentsDir, "baseline_kira.py"), "class AgentHarness:\n    pass\n");
    fs.writeFileSync(path.join(agentsDir, "iter1_bootstrap.py"), "class AgentHarness:\n    bootstrap = True\n");

    fs.writeFileSync(
      path.join(jobsDir, "kira-baseline-t1", "task_alpha__1", "result.json"),
      JSON.stringify({ task_name: "task_alpha", verifier_result: { rewards: { reward: 1.0 } }, agent_result: { n_input_tokens: 5000, n_cache_tokens: 1000, cost_usd: 0.4 } }),
    );
    fs.writeFileSync(
      path.join(jobsDir, "kira-baseline-t1", "task_beta__2", "result.json"),
      JSON.stringify({ task_name: "task_beta", verifier_result: { rewards: { reward: 0.0 } }, agent_result: { n_input_tokens: 9000, n_cache_tokens: 1000, cost_usd: 0.8 } }),
    );
    fs.writeFileSync(
      path.join(jobsDir, "iter1_bootstrap", "task_alpha__3", "result.json"),
      JSON.stringify({ task_name: "task_alpha", verifier_result: { rewards: { reward: 1.0 } }, agent_result: { n_input_tokens: 4000, n_cache_tokens: 500, cost_usd: 0.3 } }),
    );
    fs.writeFileSync(
      path.join(jobsDir, "iter1_bootstrap", "task_beta__4", "result.json"),
      JSON.stringify({ task_name: "task_beta", verifier_result: { rewards: { reward: 1.0 } }, agent_result: { n_input_tokens: 4500, n_cache_tokens: 500, cost_usd: 0.35 } }),
    );

    fs.writeFileSync(
      path.join(logsDir, "evolution_summary.jsonl"),
      [
        JSON.stringify({ iteration: 0, agent: "baseline_kira", job_name: "kira-baseline-t1", avg_pass_rate: 0.5, hypothesis: "Baseline KIRA" }),
        JSON.stringify({ iteration: 1, agent: "iter1_bootstrap", job_name: "iter1_bootstrap", avg_pass_rate: 1.0, hypothesis: "Environment bootstrap" }),
      ].join("\n") + "\n",
    );

    const outDir = path.join(root, "SYNCED_OUT");
    const res = JSON.parse(
      runDb(["sync-harbor", "--out", outDir, "--logs-dir", logsDir, "--jobs-dir", jobsDir, "--agents-dir", agentsDir, "--experiment-id", "tb2-sync-test"]),
    );
    expect(res.ok).toBe(true);
    expect(res.synced_candidates).toBe(2);
    expect(res.best.name).toBe("iter1_bootstrap");
    expect(res.best.score).toBe(100);

    const diff = JSON.parse(runDb(["diff", "--out", outDir, "--from", "v0", "--to", "v1"]));
    expect(diff.score_delta).toBe(50);
    expect(diff.flip_summary.gained_count).toBe(1);
    expect(diff.unified_diff).toContain("+    bootstrap = True");
  });

  it("computes Paper Table-8 filesystem access stats and exports RFC-0002 layout", () => {
    const root = mkTmp();
    const outDir = path.join(root, "OUT");
    runDb(["init", "--out", outDir, "--experiment-id", "exp-2", "--target", "demo_agent", "--benchmark", "bench-train"]);

    const h0 = path.join(root, "h0.md");
    fs.writeFileSync(h0, "# H0\n");
    const s0 = path.join(root, "s0.json");
    fs.writeFileSync(s0, JSON.stringify({ score: 75, mean_context_tokens: 4000, cases: { c1: { mean_score: 75 } } }));
    runDb(["archive", "--out", outDir, "--version", "1", "--name", "h0", "--iteration", "0", "--harness", h0, "--score-json", s0]);

    fs.writeFileSync(
      path.join(outDir, "proposer_access_log.jsonl"),
      [
        JSON.stringify({ iteration: 1, decision: "allow", category: "harness_source", target_path: "OUT/candidates/v1/harness.md" }),
        JSON.stringify({ iteration: 1, decision: "allow", category: "execution_traces", target_path: "OUT/candidates/v1/traces.json" }),
        JSON.stringify({ iteration: 1, decision: "deny", rule: "rubric_access", target_path: "BENCHMARK/c1/rubric/README.md" }),
      ].join("\n") + "\n",
    );

    const stats = JSON.parse(runDb(["audit-access", "--out", outDir]));
    expect(stats.iterations_observed).toBe(1);
    expect(stats.total_reads).toBe(2);
    expect(stats.denied_leakage_attempts).toBe(1);
    expect(stats.breakdown.harness_source.pct).toBe(50);
    expect(stats.breakdown.execution_traces.pct).toBe(50);

    const expDest = path.join(root, "rfc0002_out");
    const expRes = JSON.parse(
      runDb([
        "export-rfc0002",
        "--out",
        outDir,
        "--dest",
        expDest,
        "--leaderboard",
        "gdpevo-essential",
        "--experiment-id",
        "gdpevo-meta-harness-v1",
        "--model",
        "claude-haiku-4-5",
        "--provider",
        "bedrock",
      ]),
    );
    expect(expRes.ok).toBe(true);
    expect(fs.existsSync(path.join(expRes.exported_dir, "meta_info.yaml"))).toBe(true);
    expect(fs.existsSync(path.join(expRes.exported_dir, "train-1", "summary.yaml"))).toBe(true);
    expect(fs.existsSync(path.join(expRes.exported_dir, "test", "attempt-1.yaml"))).toBe(true);
  });

  it("supports top-k sorting by context tokens and live-jobs-only sync-harbor fallback", () => {
    const root = mkTmp();
    const outDir = path.join(root, "OUT");
    runDb(["init", "--out", outDir, "--experiment-id", "exp-tok"]);

    const h0 = path.join(root, "h0.md");
    const h1 = path.join(root, "h1.md");
    fs.writeFileSync(h0, "# H0\n");
    fs.writeFileSync(h1, "# H1\n");
    const s0 = path.join(root, "s0.json");
    const s1 = path.join(root, "s1.json");
    fs.writeFileSync(s0, JSON.stringify({ score: 80, mean_context_tokens: 9000 }));
    fs.writeFileSync(s1, JSON.stringify({ score: 78, mean_context_tokens: 2100 }));
    runDb(["archive", "--out", outDir, "--version", "1", "--name", "heavy", "--iteration", "0", "--harness", h0, "--score-json", s0]);
    runDb(["archive", "--out", outDir, "--version", "2", "--name", "lean", "--iteration", "1", "--harness", h1, "--score-json", s1]);

    const byTok = JSON.parse(runDb(["top-k", "--out", outDir, "--k", "2", "--sort", "tokens"]));
    expect(byTok[0].name).toBe("lean");
    const mdOut = runDb(["top-k", "--out", outDir, "--k", "2", "--format", "md"]);
    expect(mdOut).toContain("| Rank | Version |");

    // Live-jobs-only sync (no evolution_summary.jsonl yet, e.g. Phase 0 in progress)
    const liveJobs = path.join(root, "live_jobs");
    fs.mkdirSync(path.join(liveJobs, "kira-baseline-t1", "task_a__1"), { recursive: true });
    fs.writeFileSync(
      path.join(liveJobs, "kira-baseline-t1", "task_a__1", "result.json"),
      JSON.stringify({ task_name: "task_a", verifier_result: { rewards: { reward: 0.0 } }, agent_result: { n_input_tokens: 4000, n_cache_tokens: 500, cost_usd: 0.72 } }),
    );
    const syncedOut = path.join(root, "SYNC_LIVE");
    const syncRes = JSON.parse(runDb(["sync-harbor", "--out", syncedOut, "--jobs-dir", liveJobs]));
    expect(syncRes.ok).toBe(true);
    expect(syncRes.synced_candidates).toBe(1);
    expect(syncRes.best.name).toBe("kira-baseline-t1");
  });
});
