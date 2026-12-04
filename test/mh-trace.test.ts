import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { inspectPath } from "../skills/meta-harness-rsi-toolkit/scripts/mh-trace.mjs";

const MH_TRACE = path.resolve(import.meta.dirname, "../skills/meta-harness-rsi-toolkit/scripts/mh-trace.mjs");
const tmpDirs: string[] = [];

function mkTmp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-trace-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

describe("mh-trace.mjs unified Penguin + Harbor trace miner", () => {
  it("parses PenguinHarness JSONL trace and flags redundant command loops + token usage", () => {
    const root = mkTmp();
    const traceFile = path.join(root, "sess123_20261204.jsonl");
    const events = [
      { type: "session_meta", payload: { session_id: "sess123", provider: "bedrock", model_id: "claude-haiku-4-5", workspace: "/tmp/ws" } },
      { type: "model_msg", payload: { text: "Checking logs..." } },
      ...Array.from({ length: 4 }, () => ({ type: "event_msg", payload: { type: "tool_call", name: "exec_command", arguments: { command: "ls -la /app" } } })),
      { type: "event_msg", payload: { type: "tool_result", is_error: true, output: "Exit code 1: file not found" } },
      { type: "event_msg", payload: { type: "token_usage", input_tokens: 1200, cache_read_input_tokens: 800, output_tokens: 200, cost_usd: 0.012 } },
    ];
    fs.writeFileSync(traceFile, events.map((e) => JSON.stringify(e)).join("\n") + "\n");

    const res = inspectPath(traceFile);
    expect(res.total_records).toBe(1);
    expect(res.records[0].context_tokens).toBe(2000);
    expect(res.records[0].cost_usd).toBe(0.012);
    expect(res.records[0].failure_modes).toContain("redundant_command_loop");
  });

  it("parses Harbor job directory and clusters tmux crashes, context overflows, and no-tool-call loops", () => {
    const root = mkTmp();
    const jobDir = path.join(root, "kira-baseline-t1");
    const t1 = path.join(jobDir, "dna-assembly__abc123");
    const t2 = path.join(jobDir, "sam-cell-seg__def456");
    fs.mkdirSync(path.join(t1, "agent"), { recursive: true });
    fs.mkdirSync(path.join(t2, "agent"), { recursive: true });

    fs.writeFileSync(
      path.join(t1, "result.json"),
      JSON.stringify({
        verifier_result: { rewards: { reward: 0.0 } },
        exception_info: { exception_type: "ContextLengthExceededError", exception_message: "max context length" },
        agent_result: { n_input_tokens: 150000, n_cache_tokens: 50000, n_output_tokens: 4000, cost_usd: 18.2, metadata: { n_episodes: 1100 } },
      }),
    );
    fs.writeFileSync(
      path.join(t1, "agent", "trajectory.json"),
      JSON.stringify({ steps: Array.from({ length: 6 }, () => ({ observation: "Response contained no tool calls", tool_calls: [] })) }),
    );

    fs.writeFileSync(
      path.join(t2, "result.json"),
      JSON.stringify({
        verifier_result: { rewards: { reward: 0.0 } },
        exception_info: { exception_type: "RuntimeError", exception_message: "failed to send non-blocking keys: tmux send-keys" },
        agent_result: { n_input_tokens: 20000, n_output_tokens: 1000, cost_usd: 0.45, metadata: { n_episodes: 18 } },
      }),
    );

    const t3 = path.join(jobDir, "extract-elf__ghi789");
    fs.mkdirSync(path.join(t3, "agent"), { recursive: true });
    fs.writeFileSync(
      path.join(t3, "result.json"),
      JSON.stringify({ verifier_result: { rewards: { reward: 1.0 } }, agent_result: { cost_usd: 0.3, metadata: { n_episodes: 5 } } }),
    );
    fs.writeFileSync(
      path.join(t3, "agent", "trajectory.json"),
      JSON.stringify({ steps: Array.from({ length: 5 }, () => ({ tool_calls: [{ arguments: { keystrokes: "echo FINAL CHECK\n" } }] })) }),
    );

    const cliOut = execFileSync(process.execPath, [MH_TRACE, "inspect", "--path", jobDir, "--failed-only"], { encoding: "utf8" });
    const parsed = JSON.parse(cliOut);
    expect(parsed.total_records).toBe(2);
    expect(parsed.passed_count).toBe(0);
    expect(parsed.total_cost_usd).toBe(18.65);
    const modes = parsed.failure_mode_clusters.map((c: { mode: string }) => c.mode);
    expect(modes).toEqual(expect.arrayContaining(["context_length_exceeded", "no_tool_call_loop", "tmux_exit_crash"]));
    expect(parsed.hotspots[0].id).toBe("dna-assembly");
  });

  it("parses Harbor penguin_agent trials with fractional GDPevo rewards and embedded Penguin JSONL traces", () => {
    const root = mkTmp();
    const trialDir = path.join(root, "tg003-test-001__xyz999");
    const embeddedDir = path.join(trialDir, "agent", "penguin", "traces", "default_agent");
    fs.mkdirSync(embeddedDir, { recursive: true });

    fs.writeFileSync(
      path.join(trialDir, "result.json"),
      JSON.stringify({
        task_name: "tg003-test-001",
        verifier_result: { rewards: { reward: 0.625 } },
        agent_result: { n_input_tokens: 18000, n_cache_tokens: 4000, n_output_tokens: 900, cost_usd: 0.04, metadata: { max_turns_reached: true } },
      }),
    );
    fs.writeFileSync(path.join(trialDir, "agent", "penguin-outcome.json"), JSON.stringify({ status: "completed", soft_timeout: false }));
    fs.writeFileSync(
      path.join(embeddedDir, "sess-gdp_001.jsonl"),
      [
        { type: "model_msg", payload: { text: "Inspecting API..." } },
        ...Array.from({ length: 4 }, () => ({ type: "event_msg", payload: { type: "tool_call", name: "exec_command", arguments: { command: "curl http://localhost:8000/tickets" } } })),
      ].map((e) => JSON.stringify(e)).join("\n") + "\n",
    );

    const res = inspectPath(trialDir);
    expect(res.total_records).toBe(1);
    expect(res.records[0].source_kind).toBe("harbor_penguin_trial");
    expect(res.records[0].score).toBe(62.5);
    expect(res.records[0].passed).toBe(false);
    expect(res.records[0].failure_modes).toEqual(expect.arrayContaining(["max_turns_reached", "redundant_command_loop"]));
  });

  it("parses PenguinHarness v0.2.21 request_end turns, payload.request token usage, and tool_call_output error bursts", () => {
    const root = mkTmp();
    const traceFile = path.join(root, "session-v0221_001.jsonl");
    const events = [
      { type: "session_meta", payload: { session_id: "session-v0221", provider: "penguin-go", model_id: "deepseek-v4-pro" } },
      { type: "model_msg", payload: { type: "thinking", thinking: "Step 1" } },
      { type: "model_msg", payload: { type: "tool_call", name: "exec_command", arguments: "{\"cmd\":\"python3 solve.py\"}" } },
      ...Array.from({ length: 5 }, () => ({ type: "model_msg", payload: { type: "tool_call_output", output: "Traceback (most recent call last): KeyError" } })),
      { type: "event_msg", payload: { type: "token_usage", request: { cache_read: 60000, cache_write: 500, output: 300, total: 60800 } } },
      { type: "event_msg", payload: { type: "request_end", status: "completed" } },
      { type: "model_msg", payload: { type: "text", content: "Done." } },
      { type: "event_msg", payload: { type: "request_end", status: "completed" } },
    ];
    fs.writeFileSync(traceFile, events.map((e) => JSON.stringify(e)).join("\n") + "\n");

    const res = inspectPath(traceFile);
    expect(res.records[0].n_turns).toBe(2);
    expect(res.records[0].context_tokens).toBe(60500);
    expect(res.records[0].failure_modes).toContain("tool_error_burst");
    expect(res.records[0].excerpts.length).toBeGreaterThan(0);
  });
});
