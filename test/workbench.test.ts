import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
