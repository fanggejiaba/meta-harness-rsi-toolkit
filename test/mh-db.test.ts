import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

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

function put(root: string, file: string, data: unknown) {
  const dest = path.join(root, file);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, typeof data === "string" ? data : JSON.stringify(data));
}

function read(root: string, file: string) {
  return fs.readFileSync(path.join(root, file), "utf8");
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

  it("prefers full evaluation trials and the imported agent, and retains both disk and summary measurements", () => {
    const root = mkTmp();
    const out = path.join(root, "OUT");
    const real = "jobs/evolve-kira-baseline-t1";
    const importPath = "agents.baseline_kira:AgentHarness";
    for (const name of ["smoke-kira-baseline", "kira-baseline", "kira-baseline-t1", "smoke-no-disk"]) {
      put(root, `jobs/${name}/wrong__1/result.json`, { task_name: "wrong" });
    }
    put(root, "agents/kira-baseline.py", "# not the imported agent");
    put(root, "agents/baseline_kira.py", "# imported KIRA");
    const task = {
      task_name: "terminal-bench/fix-files",
      started_at: "2026-12-05T01:00:00Z", finished_at: "2026-12-05T01:00:09Z",
    };
    put(root, `${real}/fix-files__a/result.json`, {
      ...task, verifier_result: { rewards: { reward: "unavailable" } },
      agent_execution: { started_at: "2026-12-05T01:00:01Z", finished_at: "2026-12-05T01:00:03Z" },
      agent_result: { cost_usd: 0.25, n_input_tokens: 80, n_cache_tokens: 20, n_output_tokens: 6 },
    });
    put(root, `${real}/fix-files__a/verifier/reward.txt`, "1.0\n");
    put(root, `${real}/fix-files__b/result.json`, {
      ...task, started_at: "2026-12-05T01:01:00Z", finished_at: "2026-12-05T01:01:04Z",
      agent_execution: { started_at: "2026-12-05T01:01:01Z" },
      verifier_result: { rewards: { reward: 0 } }, exception_info: { exception_type: "Timeout" },
      agent_result: { cost_usd: 0.75, n_input_tokens: 120, n_cache_tokens: 40, n_output_tokens: 10 },
    });
    put(root, `${real}/fix-files__b/verifier/reward.txt`, "1"); // numeric verifier reward wins, including zero
    put(root, "logs/evolution_summary.jsonl", [
      { agent: "kira-baseline", job_name: "smoke-kira-baseline", iteration: 0, import_path: importPath,
        avg_pass_rate: 0.75, cases: { ignored: 100 }, mean_cost: 0.6,
        rollout_metrics: { total_cost_usd: 99, mean_cost_usd: 22, mean_turns: 5 } },
      { agent: "no-disk", iteration: 1, per_task: { alpha: 0.25, beta: 88, gamma: 1 },
        rollout_metrics: { total_cost_usd: 1.35, mean_cost_usd: 0.45, mean_turns: 3, n_trials: 3 } },
      { agent: "already-normalized", cases: { old: 42 }, per_task: { ignored: 0.5 } },
    ].map((row) => JSON.stringify(row)).join("\n"));
    runDb(["sync-harbor", "--out", out, "--logs-dir", path.join(root, "logs"), "--jobs-dir", path.join(root, "jobs"),
      "--agents-dir", path.join(root, "agents")]);
    const measured = JSON.parse(read(out, "candidates/v0/score.json"));
    expect(read(out, "candidates/v0/harness.py")).toBe("# imported KIRA");
    expect(measured).toMatchObject({
      score: 75, disk_score: 50, total_cost: 1, mean_cost: 0.6, import_path: importPath,
      mean_context_tokens: 130, total_trials: 2, passed_trials: 1, error_count: 1, mean_turns: 5,
      mean_input_tokens: 100, mean_cache_tokens: 30, mean_output_tokens: 8, mean_duration_ms: 3000,
    });
    expect(measured.cases).toEqual({ "fix-files": {
      mean_score: 50, n_trials: 2, errors: 1, cost: 0.5, duration_ms: 3000,
      n_input_tokens: 100, n_cache_tokens: 30, n_output_tokens: 8, error_reason: "Timeout", time: "2026-12-05T01:01:04Z",
    } });
    for (const [key, diff] of Object.entries({
      score_std: 100, cost_std: 0.5, duration_ms_std: 2000, n_input_tokens_std: 40, n_cache_tokens_std: 20, n_output_tokens_std: 4,
    })) expect(measured[key]).toBeCloseTo(diff / Math.sqrt(2), 4);
    const fromLog = JSON.parse(read(out, "candidates/v1/score.json"));
    expect(fromLog).toMatchObject({
      cases: { alpha: { mean_score: 25 }, beta: { mean_score: 88 }, gamma: { mean_score: 100 } },
      total_cost: 1.35, mean_cost: 0.45, mean_turns: 3, error_count: null, disk_score: null,
    });
    expect(JSON.parse(read(out, "candidates/v2/score.json")).cases).toEqual({ old: 42 });
    const history = read(out, "evolution_summary.jsonl").trim().split("\n").map((s) => JSON.parse(s));
    expect(history[0]).toMatchObject({ total_cost: 1, mean_turns: 5, error_count: 1 });
    expect(history[1]).toMatchObject({ total_cost: 1.35, mean_turns: 3, error_count: null });
  });

  it("matches explicit job, evolve-name-t1, name-t1, name, then a non-smoke substring in order", () => {
    const root = mkTmp();
    const out = path.join(root, "OUT");
    const expected = ["named-job", "evolve-bravo-t1", "charlie-t1", "delta", "z-echo-trial"];
    const rows = ["alpha", "bravo", "charlie", "delta", "echo"].map((agent, i) => {
      for (const job of [`a-${agent}-partial`, agent, `${agent}-t1`, `evolve-${agent}-t1`].slice(0, 4 - Math.max(0, i - 1))) {
        if (i < 4) put(root, `jobs/${job}/decoy__1/result.json`, { task_name: job });
      }
      put(root, `jobs/${expected[i]}/actual__1/result.json`, { task_name: expected[i] });
      put(root, `jobs/smoke-${agent}/smoke__1/result.json`, { task_name: "smoke" });
      return JSON.stringify({ agent, job_name: i === 0 ? "named-job" : `smoke-${agent}` });
    });
    put(root, "logs/evolution_summary.jsonl", rows.join("\n"));
    runDb(["sync-harbor", "--out", out, "--logs-dir", path.join(root, "logs"), "--jobs-dir", path.join(root, "jobs")]);
    expected.forEach((job, i) => expect(Object.keys(JSON.parse(read(out, `candidates/v${i}/score.json`)).cases)).toEqual([job]));
  });

  it("imports parent and subagent inspections, uses files_read only without events, and excludes unsynced sessions", () => {
    const root = mkTmp();
    const out = path.join(root, "OUT");
    const sessions = "logs/claude_sessions";
    put(root, "logs/evolution_summary.jsonl", { iteration: 1, agent: "agent-one", avg_pass_rate: 0.4 });
    put(root, `${sessions}/20261204_iter0/meta.json`, {
      cost_usd: 1.25, duration_seconds: 6.25,
      files_read: { "agents/prior-a.py": { reads: 2 }, "notes.txt": { reads: 1 }, "logs/pending_eval.json": { reads: 1 } },
    });
    put(root, `${sessions}/20261205_iter1/meta.json`, {
      cwd: "/project", session_id: "real-session", cost_usd: 0.5, duration_seconds: 12.75,
      files_read: { "agents/must_not_count.py": { reads: 17 } },
    });
    const tool = (name: string, input: Record<string, string>) => ({ type: "tool_use", name, input });
    const events = [
      { type: "assistant", message: { content: [tool("Read", { file_path: "jobs/job/result.json" }),
        tool("Grep", { path: "logs", glob: "evolution_summary.jsonl", pattern: "accuracy" }),
        tool("Glob", { path: "prompt-templates", pattern: "*.md" })] } },
      { type: "assistant", parent_tool_use_id: "parent", message: { content: [
        tool("Read", { file_path: "/project/agents/baseline_kira.py" }),
        tool("Bash", { command: "cat jobs/job/trajectory.json" }), tool("Bash", { command: "pwd" }),
        tool("Write", { file_path: "agents/ignore.py" }), { type: "text", text: "agents/missing.py" },
      ] } },
    ];
    put(root, `${sessions}/20261205_iter1/events.jsonl`, events.map((ev) => JSON.stringify(ev)).join("\n") + "\n{partial");
    put(root, `${sessions}/20261206_iter2/meta.json`, { files_read: ["agents/future.py"], cost_usd: 84 });
    put(root, `${sessions}/unrelated/meta.json`, { files_read: ["unrelated.py"], duration_seconds: 100 });
    const args = ["sync-harbor", "--out", out, "--logs-dir", path.join(root, "logs")];
    runDb(args);
    const logs = read(out, "proposer_access_log.jsonl");
    const rows = logs.trim().split("\n").map((s) => JSON.parse(s));
    expect(rows.filter((r) => r.parent_tool_use_id === "parent").map((r) => r.target_path))
      .toEqual(["agents/baseline_kira.py", "cat jobs/job/trajectory.json"]);
    expect(logs).not.toMatch(/must_not_count|future|ignore\.py|unrelated\.py|pwd/);
    const stats = JSON.parse(read(out, "proposer_access_stats.json"));
    expect(stats).toMatchObject({
      iterations_observed: 2, total_reads: 9, files_read_per_iteration_median: 4, files_read_per_iteration_range: [3, 5],
      distinct_prior_versions_inspected: 2, bash_trace_analysis_calls: 1,
      proposer_total_cost_usd: 1.75, proposer_total_duration_sec: 19,
      breakdown: { harness_source: { count: 4 }, execution_traces: { count: 2 }, score_summaries: { count: 2 }, other: { count: 1 } },
    });
    runDb(args);
    expect(read(out, "proposer_access_log.jsonl")).toBe(logs);
    expect(JSON.parse(runDb(["audit-access", "--out", out]))).toEqual(stats);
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
    expect(stats.distinct_prior_versions_inspected).toBe(1);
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
        "bedrock", "--train-benchmark", "train-split", "--test-benchmark", "test-split",
        "--harness-name", "My Harness", "--harness-version", "1.2.3", "--thinking", "high",
        "--algorithm", "custom-plugin", "--author", "test team", "--author-homepage", "https://example.org/team",
        "--reference", "https://example.org/first, https://example.org/second",
      ]),
    );
    expect(expRes.ok).toBe(true);
    expect(fs.existsSync(path.join(expRes.exported_dir, "meta_info.yaml"))).toBe(true);
    expect(fs.existsSync(path.join(expRes.exported_dir, "train-1", "summary.yaml"))).toBe(true);
    expect(fs.existsSync(path.join(expRes.exported_dir, "test", "attempt-1.yaml"))).toBe(true);
    const exp = expRes.exported_dir;
    expect(parseYaml(read(exp, "meta_info.yaml"))).toMatchObject({
      harness_name: "My Harness", harness_version: "1.2.3", model_name: "claude-haiku-4-5", model_provider: "bedrock",
      thinking_level: "high", algorithm: "custom-plugin", training_data: ["train-split"], test_data: ["test-split"],
      author: { name: "test team", homepage: "https://example.org/team" }, references: ["https://example.org/first", "https://example.org/second"],
    });
    for (const [phase, benchmark] of [["train-1", "train-split"], ["test", "test-split"]] as const) {
      const summary = parseYaml(read(exp, `${phase}/summary.yaml`));
      expect(summary).toMatchObject({
        time: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/), summary: "h0", score_mean: 75, score_std: 0,
        cost_mean: 0, cost_std: 0, duration_ms_mean: 0, duration_ms_std: 0, n_input_tokens_mean: 0, n_input_tokens_std: 0,
        n_cache_tokens_mean: 0, n_cache_tokens_std: 0, n_output_tokens_mean: 0, n_output_tokens_std: 0,
      });
      const attempt = read(exp, `${phase}/attempt-1.yaml`);
      expect(attempt).toMatch(/^- source:/);
      expect(parseYaml(attempt)).toEqual([{
        source: [{ benchmark_id: benchmark, task_id: "c1" }], time: summary.time, score: 75, cost: 0, duration_ms: 0,
        n_input_tokens: 0, n_cache_tokens: 0, n_output_tokens: 0, error_reason: "",
      }]);
    }
  });

  it.each(["none", ""])("omits disabled metadata (%j) and safely serializes empty and numeric-ID cases", (disabled) => {
    const root = mkTmp();
    const out = path.join(root, "OUT");
    put(out, "candidates/v0/score.json", { version: 0, name: "h0", score: 0, cases: {} });
    put(out, "finalized.json", { winner_test: {
      score: 12, mean_cost: "NaN", archived_at_utc: "2026-12-05T12:00:00+08:00",
      cases: { "0001": 12 }, hypothesis: "@test:\nsecond line",
    } });
    const { exported_dir } = JSON.parse(runDb(["export-rfc0002", "--out", out, "--dest", path.join(root, "dest"),
      "--algorithm", disabled, "--train-benchmark", disabled, "--test-benchmark", "test-only"]));
    const meta = parseYaml(read(exported_dir, "meta_info.yaml"));
    expect(meta).not.toHaveProperty("training_data");
    expect(meta).not.toHaveProperty("algorithm");
    expect(meta).toMatchObject({ harness_name: "PenguinHarness", harness_version: "0.2.21",
      references: ["https://arxiv.org/abs/2603.28052"], test_data: ["test-only"] });
    expect(parseYaml(read(exported_dir, "train-1/attempt-1.yaml"))).toEqual([]);
    expect(parseYaml(read(exported_dir, "test/summary.yaml"))).toMatchObject({
      score_mean: 12, cost_mean: 0, time: "2026-12-05T04:00:00Z", summary: "@test:\nsecond line",
    });
    expect(parseYaml(read(exported_dir, "test/attempt-1.yaml"))[0].source).toEqual([{ benchmark_id: "test-only", task_id: "0001" }]);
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
    put(liveJobs, "smoke-kira-baseline/decoy__1/result.json", { task_name: "smoke-only" });
    const syncedOut = path.join(root, "SYNC_LIVE");
    const syncRes = JSON.parse(runDb(["sync-harbor", "--out", syncedOut, "--jobs-dir", liveJobs]));
    expect(syncRes.ok).toBe(true);
    expect(syncRes.synced_candidates).toBe(1);
    expect(syncRes.best.name).toBe("kira-baseline-t1");
  });
});
