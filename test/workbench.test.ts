import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { createExplorerWorkbench } from "../workbenches/meta-harness-explorer/index.js";

const tmpDirs: string[] = [];
function mkTmp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-wb-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function put(root: string, file: string, data: unknown) {
  const dest = path.join(root, file);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, typeof data === "string" ? data : JSON.stringify(data));
}

function yamlAt(root: string, file: string) {
  return parseYaml(fs.readFileSync(path.join(root, file), "utf8"));
}

describe("workbenches/meta-harness-explorer handler (v0.3.0)", () => {
  it("registers an external OUT/ experiment and serves detail, bundle diff, and RFC-0002 export routes", async () => {
    const root = mkTmp();
    const dataDir = path.join(root, "wb_data");
    const outDir = path.join(root, "sample_out");
    fs.mkdirSync(path.join(outDir, "candidates", "v1"), { recursive: true });
    fs.mkdirSync(path.join(outDir, "candidates", "v2", "harness_bundle", "scripts"), { recursive: true });

    fs.writeFileSync(path.join(outDir, "candidates", "v1", "harness.md"), "# H0\nLine A\n");
    fs.writeFileSync(path.join(outDir, "candidates", "v2", "harness_bundle", "harness.md"), "# H1\nLine A\nLine B\n");
    fs.writeFileSync(path.join(outDir, "candidates", "v2", "harness_bundle", "scripts", "helper.mjs"), "console.log(1);\n");
    fs.writeFileSync(path.join(outDir, "candidates", "v1", "score.json"), JSON.stringify({ version: 1, name: "h0", score: 45, mean_context_tokens: 7000, cases: { c1: { mean_score: 45 } } }));
    fs.writeFileSync(path.join(outDir, "candidates", "v2", "score.json"), JSON.stringify({ version: 2, name: "h1", score: 85, mean_context_tokens: 3500, harness_artifact: "harness_bundle", cases: { c1: { mean_score: 85 } } }));
    fs.writeFileSync(path.join(outDir, "frontier_val.json"), JSON.stringify({ _best_overall: { version: 2, name: "h1", score: 85 }, _pareto: [{ version: 2, name: "h1", score: 85, mean_context_tokens: 3500 }], cases: {} }));
    fs.writeFileSync(path.join(outDir, "evolution_summary.jsonl"), `${JSON.stringify({ iteration: 0, version: 1, name: "h0", score: 45 })}\n`);
    fs.writeFileSync(path.join(outDir, "attribution.jsonl"), `${JSON.stringify({ version: 2, axis: "tooling", hit_rate: 1.0, predicted_hits: ["c1"], unpredicted_regressions: [] })}\n`);

    const wb = createExplorerWorkbench({
      dataPaths: () => ({ dataDir, cacheDir: path.join(root, "cache"), stateDir: path.join(root, "state") }),
    });

    const reg = await wb.handle({ method: "POST", path: "/experiments/register", query: {}, headers: {}, body: { dir: outDir, id: "tb2-demo" } });
    expect(reg.status).toBe(201);

    const list = await wb.handle({ method: "GET", path: "/experiments", query: {}, headers: {}, body: null });
    expect(list.status).toBe(200);
    expect((list.body as { experiments: Array<{ id: string; attribution_count: number }> }).experiments[0]?.attribution_count).toBe(1);

    const detail = await wb.handle({ method: "GET", path: "/experiments/tb2-demo", query: {}, headers: {}, body: null });
    expect(detail.status).toBe(200);
    expect((detail.body as { candidates: unknown[]; attribution: unknown[] }).candidates).toHaveLength(2);
    expect((detail.body as { attribution: unknown[] }).attribution).toHaveLength(1);

    const diff = await wb.handle({ method: "GET", path: "/experiments/tb2-demo/diff", query: { from: "v1", to: "v2" }, headers: {}, body: null });
    expect(diff.status).toBe(200);
    expect((diff.body as { diff: string }).diff).toContain("=== scripts/helper.mjs ===");

    const exp = await wb.handle({
      method: "POST",
      path: "/experiments/tb2-demo/export-rfc0002",
      query: {},
      headers: {},
      body: { leaderboard: "gdpevo-essential", model: "deepseek-flash", provider: "deepseek" },
    });
    expect(exp.status).toBe(201);
    const expDir = (exp.body as { exported_dir: string }).exported_dir;
    expect(fs.existsSync(path.join(expDir, "meta_info.yaml"))).toBe(true);
    expect(fs.existsSync(path.join(expDir, "test", "summary.yaml"))).toBe(true);
    expect(yamlAt(expDir, "meta_info.yaml")).toMatchObject({
      harness_name: "PenguinHarness", harness_version: "0.2.21", algorithm: "meta-harness-rsi-toolkit",
      references: ["https://arxiv.org/abs/2603.28052"],
    });
    expect(yamlAt(expDir, "test/summary.yaml")).toMatchObject({
      summary: "h1", score_mean: 85, score_std: 0, cost_mean: 0, cost_std: 0, n_input_tokens_mean: 0, duration_ms_std: 0,
    });
  });

  it("launches an Organizer run with subscribe-before-run ordering and reconciles on task_end", async () => {
    const root = mkTmp();
    const dataDir = path.join(root, "wb_data");
    const callOrder: string[] = [];
    let listener: ((rec: { origin?: string[]; payload?: { type?: unknown; error_code?: unknown } }) => void) | null = null;
    let status: "running" | "idle" = "running";
    let result: { status: "running" | "completed" | "failed"; text: string; error: string | null } = {
      status: "running",
      text: "",
      error: null,
    };

    const wb = createExplorerWorkbench({
      dataPaths: () => ({ dataDir, cacheDir: path.join(root, "cache"), stateDir: path.join(root, "state") }),
      listAgents: () => [{ agentId: "default_agent" }, { agentId: "mh_target" }],
      createSession: async () => {
        callOrder.push("createSession");
        return { sessionId: "sess-mh-001" };
      },
      subscribe: (_sid, cb) => {
        callOrder.push("subscribe");
        listener = cb;
        return () => {
          listener = null;
        };
      },
      run: async (_sid, input) => {
        callOrder.push("run");
        expect(input[0]?.text).toContain("deep-evo");
        expect(input[0]?.text).toContain("meta-harness-context-bench");
        return { sessionId: "sess-mh-001", queued: false };
      },
      sessionStatus: () => status,
      sessionResult: async () => result,
    });

    const meta = await wb.handle({ method: "GET", path: "/meta", query: {}, headers: {}, body: null });
    expect(meta.status).toBe(200);
    expect((meta.body as { capabilities: { canLaunch: boolean }; agents: unknown[] }).capabilities.canLaunch).toBe(true);
    expect((meta.body as { agents: unknown[] }).agents).toHaveLength(2);

    const badLaunch = await wb.handle({ method: "POST", path: "/runs/launch", query: {}, headers: {}, body: { testAgentId: "" } });
    expect(badLaunch.status).toBe(400);

    const launched = await wb.handle({
      method: "POST",
      path: "/runs/launch",
      query: {},
      headers: {},
      body: {
        organizerAgentId: "default_agent",
        testAgentId: "mh_target",
        benchmarkId: "meta-harness-context-bench",
        harnessMode: "state",
        profile: "deep-evo",
        iterations: 3,
        candidatesPerIteration: 2,
        model: { provider: "deepseek", modelId: "deepseek-v4-pro" },
      },
    });
    expect(launched.status).toBe(201);
    expect(callOrder).toEqual(["createSession", "subscribe", "run"]);

    // Emit task_end after session turns idle
    status = "idle";
    result = { status: "completed", text: "Final Report: winner v3 (+25.0)", error: null };
    listener?.({ payload: { type: "task_end" } });
    await new Promise((r) => setTimeout(r, 80));

    const runs = await wb.handle({ method: "GET", path: "/runs", query: {}, headers: {}, body: null });
    expect(runs.status).toBe(200);
    const first = (runs.body as { runs: Array<{ status: string; finalText: string }> }).runs[0]!;
    expect(first.status).toBe("completed");
    expect(first.finalText).toContain("winner v3");
  });

  it("handles user_abort stopped runs and returns 501 when host lacks launch API", async () => {
    const root = mkTmp();
    const dataDir = path.join(root, "wb_data");

    const readonlyWb = createExplorerWorkbench({
      dataPaths: () => ({ dataDir: path.join(root, "ro"), cacheDir: path.join(root, "c"), stateDir: path.join(root, "s") }),
    });
    const noLaunch = await readonlyWb.handle({
      method: "POST",
      path: "/runs/launch",
      query: {},
      headers: {},
      body: { testAgentId: "a", benchmarkId: "b" },
    });
    expect(noLaunch.status).toBe(501);

    let listener: ((rec: { payload?: { type?: unknown; error_code?: unknown } }) => void) | null = null;
    const wb = createExplorerWorkbench({
      dataPaths: () => ({ dataDir, cacheDir: path.join(root, "cache"), stateDir: path.join(root, "state") }),
      createSession: async () => ({ sessionId: "sess-abort-1" }),
      subscribe: (_sid, cb) => {
        listener = cb;
        return () => {};
      },
      run: async () => ({ sessionId: "sess-abort-1", queued: false }),
      sessionStatus: () => "idle",
      sessionResult: async () => ({ status: "failed", text: "", error: "Aborted by user" }),
    });

    await wb.handle({
      method: "POST",
      path: "/runs/launch",
      query: {},
      headers: {},
      body: { testAgentId: "mh_t", benchmarkId: "bench-x" },
    });
    listener?.({ payload: { type: "turn_abort", error_code: "user_abort" } });
    listener?.({ payload: { type: "task_end" } });
    await new Promise((r) => setTimeout(r, 80));

    const single = await wb.handle({ method: "GET", path: "/runs/sess-abort-1", query: {}, headers: {}, body: null });
    expect(single.status).toBe(200);
    expect((single.body as { run: { status: string; stopped?: boolean } }).run.stopped).toBe(true);
  });

  it("syncs a Harbor / TB2 run via POST /experiments/sync-harbor", async () => {
    const root = mkTmp();
    const dataDir = path.join(root, "wb_data");
    const jobsDir = path.join(root, "harbor_jobs");
    fs.mkdirSync(path.join(jobsDir, "kira-baseline-t1", "task_one__abc"), { recursive: true });
    fs.writeFileSync(
      path.join(jobsDir, "kira-baseline-t1", "task_one__abc", "result.json"),
      JSON.stringify({ task_name: "task_one", verifier_result: { rewards: { reward: 1.0 } }, agent_result: { n_input_tokens: 3200, n_cache_tokens: 800, cost_usd: 0.25 } }),
    );

    put(jobsDir, "smoke-kira-baseline/a__1/result.json", { task_name: "smoke", verifier_result: { rewards: { reward: 0 } } });
    const wb = createExplorerWorkbench({
      dataPaths: () => ({ dataDir, cacheDir: path.join(root, "cache"), stateDir: path.join(root, "state") }),
    });
    const syncRes = await wb.handle({
      method: "POST",
      path: "/experiments/sync-harbor",
      query: {},
      headers: {},
      body: { id: "tb2-live", jobsDir },
    });
    expect(syncRes.status).toBe(201);
    expect((syncRes.body as { synced_candidates: number }).synced_candidates).toBe(1);

    const detail = await wb.handle({ method: "GET", path: "/experiments/tb2-live", query: {}, headers: {}, body: null });
    expect(detail.status).toBe(200);
    expect((detail.body as { frontier: { _best_overall: { score: number } } }).frontier._best_overall.score).toBe(100);
  });

  it("syncs TB2 rollout and proposer telemetry and exports measured RFC-0002 phases through the POST routes", async () => {
    const root = mkTmp();
    const wb = createExplorerWorkbench({
      dataPaths: () => ({ dataDir: path.join(root, "wb"), cacheDir: path.join(root, "cache"), stateDir: path.join(root, "state") }),
    });
    const post = (route: string, body: Record<string, unknown>) =>
      wb.handle({ method: "POST", path: route, query: {}, headers: {}, body });
    const logsDir = path.join(root, "logs");
    const jobsDir = path.join(root, "jobs");
    const agentsDir = path.join(root, "agents");
    const start = "2026-12-05T00:00:00Z", finish = "2026-12-05T00:00:10Z";
    put(logsDir, "evolution_summary.jsonl", [
      { agent: "kira-baseline", iteration: 0, job_name: "smoke-kira-baseline", avg_pass_rate: 0.8,
        import_path: "agents.baseline_kira:AgentHarness", hypothesis: "Try: a different agent", ts_utc: finish,
        rollout_metrics: { total_cost_usd: 32, mean_turns: 6 } },
      { agent: "log-only", iteration: 1, avg_pass_rate: 0.4, per_task: { easier: 0.8, harder: 0 },
        rollout_metrics: { total_cost_usd: 2.25, mean_cost_usd: 0.75, mean_turns: 4 } },
    ].map((r) => JSON.stringify(r)).join("\n"));
    put(agentsDir, "baseline_kira.py", "# imported baseline");
    put(agentsDir, "kira_baseline.py", "# fallback");
    for (const job of ["smoke-kira-baseline", "kira-baseline", "kira-baseline-t1"]) {
      put(jobsDir, `${job}/decoy__1/result.json`, { task_name: "wrong" });
    }
    const job = "evolve-kira-baseline-t1";
    put(jobsDir, `${job}/alpha__a/result.json`, {
      task_name: "terminal-bench/alpha", agent_result: { cost_usd: 0.25, n_input_tokens: 12, n_cache_tokens: 4, n_output_tokens: 2 },
      started_at: start, finished_at: finish, agent_execution: { started_at: "2026-12-05T00:00:01Z", finished_at: "2026-12-05T00:00:04Z" },
    });
    put(jobsDir, `${job}/alpha__a/verifier/reward.txt`, "1.0\n");
    put(jobsDir, `${job}/beta__b/result.json`, {
      task_name: "terminal-bench/beta", exception_info: { exception_type: "Timeout" },
      started_at: start, finished_at: finish,
      agent_result: { cost_usd: 0.75, n_input_tokens: 20, n_cache_tokens: 8, n_output_tokens: 6 },
    });
    const session = "claude_sessions/20261205_iter1";
    put(logsDir, `${session}/meta.json`, {
      session_id: "s1", duration_seconds: 12.5, cost_usd: 1.125, files_read: { "agents/ignored.py": { reads: 99 } },
    });
    put(logsDir, `${session}/events.jsonl`, [
      { type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "cat jobs/run/result.json" } }] } },
      { type: "assistant", parent_tool_use_id: "delegate", message: { content: [
        { type: "tool_use", name: "Read", input: { file_path: "agents/baseline_kira.py" } },
        { type: "text", text: "ignored" },
      ] } },
    ].map((r) => JSON.stringify(r)).join("\n"));
    put(logsDir, "claude_sessions/20261204_iter0/meta.json", { files_read: { "logs/frontier_val.json": { reads: 1 } } });
    put(logsDir, "claude_sessions/20261206_iter2/meta.json", { files_read: ["agents/future.py"], cost_usd: 100 });
    const sync = await post("/experiments/sync-harbor", { id: "tb2", logsDir, jobsDir, agentsDir });
    expect(sync.status).toBe(201);
    expect(sync.body).toMatchObject({ ok: true, synced_candidates: 2, synced_events: 2, best: { name: "kira-baseline", score: 80 } });
    const out = (sync.body as { dir: string }).dir;
    expect(fs.readFileSync(path.join(out, "candidates/v0/harness.py"), "utf8")).toBe("# imported baseline");
    const detail = await wb.handle({ method: "GET", path: "/experiments/tb2", query: {}, headers: {}, body: null });
    expect(detail.body).toMatchObject({
      candidates: [
        { disk_score: 50, score: 80, import_path: "agents.baseline_kira:AgentHarness", error_count: 1, mean_turns: 6,
          total_cost: 1, mean_cost: 0.5, score_std: expect.closeTo(100 / Math.sqrt(2)), duration_ms_std: expect.closeTo(7000 / Math.sqrt(2)),
          total_trials: 2, passed_trials: 1, mean_input_tokens: 16, mean_cache_tokens: 6, mean_output_tokens: 4,
          cases: { alpha: { mean_score: 100, duration_ms: 3000 }, beta: { mean_score: 0, error_reason: "Timeout", duration_ms: 10000 } } },
        { disk_score: null, error_count: null, mean_turns: 4, total_cost: 2.25, mean_cost: 0.75,
          cases: { easier: { mean_score: 80 }, harder: { mean_score: 0 } } },
      ],
      history: [{ total_cost: 1, mean_turns: 6, error_count: 1 }, { total_cost: 2.25, mean_turns: 4, error_count: null }],
      access_stats: { distinct_prior_versions_inspected: 1, total_reads: 3, iterations_observed: 2,
        proposer_total_cost_usd: 1.125, proposer_total_duration_sec: 12.5, bash_trace_analysis_calls: 1,
        breakdown: { execution_traces: { count: 1 }, harness_source: { count: 1 }, score_summaries: { count: 1 } } },
    });
    const reads = fs.readFileSync(path.join(out, "proposer_access_log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(reads).toContainEqual(expect.objectContaining({ parent_tool_use_id: "delegate", tool_name: "Read", target_path: "agents/baseline_kira.py" }));

    const route = "/experiments/tb2/export-rfc0002";
    const exp = await post(route, { harnessName: "Test Harness", harnessVersion: "1.2.3", trainBenchmark: "tb2-train",
      testBenchmark: "tb2-test", author: "test author", authorHomepage: "https://example.org/author",
      reference: "https://example.org/a, https://example.org/b", algorithm: "custom" });
    expect(exp.status).toBe(201);
    expect(exp.body).toMatchObject({ train_phases: 2, winner_version: 0 });
    const expDir = (exp.body as { exported_dir: string }).exported_dir;
    expect(yamlAt(expDir, "meta_info.yaml")).toMatchObject({
      harness_name: "Test Harness", harness_version: "1.2.3", training_data: ["tb2-train"], test_data: ["tb2-test"],
      algorithm: "custom", author: { name: "test author", homepage: "https://example.org/author" },
      references: ["https://example.org/a", "https://example.org/b"],
    });
    for (const [phase, benchmark] of [["train-1", "tb2-train"], ["test", "tb2-test"]] as const) {
      const summary = yamlAt(expDir, `${phase}/summary.yaml`);
      expect(summary).toMatchObject({
        time: finish, summary: "Try: a different agent", score_mean: 80, score_std: expect.closeTo(100 / Math.sqrt(2)),
        cost_mean: 0.5, cost_std: expect.closeTo(0.5 / Math.sqrt(2)), duration_ms_mean: 6500, duration_ms_std: expect.closeTo(7000 / Math.sqrt(2)),
        n_input_tokens_mean: 16, n_input_tokens_std: expect.closeTo(8 / Math.sqrt(2)), n_cache_tokens_mean: 6,
        n_cache_tokens_std: expect.closeTo(4 / Math.sqrt(2)), n_output_tokens_mean: 4, n_output_tokens_std: expect.closeTo(4 / Math.sqrt(2)),
      });
      const file = `${phase}/attempt-1.yaml`;
      expect(fs.readFileSync(path.join(expDir, file), "utf8")).toMatch(/^- source:/);
      expect(yamlAt(expDir, file)).toEqual([
        { source: [{ benchmark_id: benchmark, task_id: "alpha" }], time: finish, score: 100, cost: 0.25,
          duration_ms: 3000, n_input_tokens: 12, n_cache_tokens: 4, n_output_tokens: 2, error_reason: "" },
        { source: [{ benchmark_id: benchmark, task_id: "beta" }], time: finish, score: 0, cost: 0.75,
          duration_ms: 10000, n_input_tokens: 20, n_cache_tokens: 8, n_output_tokens: 6, error_reason: "Timeout" },
      ]);
    }
    const noTraining = await post(route, { algorithm: "none", trainBenchmark: "" });
    expect(noTraining.status).toBe(201);
    const meta = yamlAt((noTraining.body as { exported_dir: string }).exported_dir, "meta_info.yaml");
    expect(meta).not.toHaveProperty("algorithm");
    expect(meta).not.toHaveProperty("training_data");
  });

  it("rejects non-Meta-Harness directories on register, bad diff versions, and missing sync sources", async () => {
    const root = mkTmp();
    const emptyDir = path.join(root, "empty");
    fs.mkdirSync(emptyDir, { recursive: true });
    const wb = createExplorerWorkbench({
      dataPaths: () => ({ dataDir: path.join(root, "d"), cacheDir: path.join(root, "c"), stateDir: path.join(root, "s") }),
    });

    const badReg = await wb.handle({ method: "POST", path: "/experiments/register", query: {}, headers: {}, body: { dir: emptyDir } });
    expect(badReg.status).toBe(400);

    const badSync = await wb.handle({ method: "POST", path: "/experiments/sync-harbor", query: {}, headers: {}, body: {} });
    expect(badSync.status).toBe(400);

    const notFound = await wb.handle({ method: "GET", path: "/experiments/missing/diff", query: { from: "v1", to: "v2" }, headers: {}, body: null });
    expect(notFound.status).toBe(404);
  });
});
