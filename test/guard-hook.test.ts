import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { evaluateHookEvent } from "../hooks/guard.mjs";

const GUARD_BIN = path.resolve(import.meta.dirname, "../hooks/guard.mjs");
const tmpDirs: string[] = [];

function mkTmp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-guard-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

describe("hooks/guard.mjs pre_tool_use anti-leakage & Table-8 telemetry hook", () => {
  it("is completely inert (empty stdout) outside active Meta-Harness sessions", () => {
    const stdout = execFileSync(process.execPath, [GUARD_BIN], {
      input: JSON.stringify({ hook: "pre_tool_use", session_id: "normal", tool_name: "read_file", arguments: JSON.stringify({ path: "/tmp/rubric/README.md" }) }),
      encoding: "utf8",
      env: { ...process.env, META_HARNESS_GUARD_CONFIG: "" },
    });
    expect(stdout.trim()).toBe("");
  });

  it("hard-denies rubric, verifier, held-out benchmark, and immutable baseline writes when active", () => {
    const root = mkTmp();
    const outDir = path.join(root, "OUT");
    const heldOut = path.join(root, "gdpevo-test");
    const cfg = {
      active: true,
      experiment_dir: outDir,
      iteration: 3,
      held_out_paths: [heldOut],
      immutable_paths: ["baseline_kira.py"],
    };

    const denyRubric = evaluateHookEvent(
      { hook: "pre_tool_use", session_id: "s1", tool_name: "read_file", arguments: JSON.stringify({ path: "/bench/CASE-1/rubric/README.md" }) },
      cfg,
    );
    expect(denyRubric?.decision).toBe("deny");

    const denyHeldOut = evaluateHookEvent(
      { hook: "pre_tool_use", session_id: "s1", tool_name: "exec_command", arguments: JSON.stringify({ command: `cat ${heldOut}/c1/statement/README.md` }) },
      cfg,
    );
    expect(denyHeldOut?.decision).toBe("deny");

    const denyWriteBase = evaluateHookEvent(
      { hook: "pre_tool_use", session_id: "s1", tool_name: "edit_file", arguments: JSON.stringify({ path: "agents/baseline_kira.py" }) },
      cfg,
    );
    expect(denyWriteBase?.decision).toBe("deny");

    // Allowed reads in OUT/ return null (no opinion) and append Table-8 telemetry
    const allowTrace = evaluateHookEvent(
      { hook: "pre_tool_use", session_id: "s1", tool_name: "read_file", arguments: JSON.stringify({ path: `${outDir}/candidates/v1/traces.json` }) },
      cfg,
    );
    expect(allowTrace).toBeNull();

    const allowSrc = evaluateHookEvent(
      { hook: "pre_tool_use", session_id: "s1", tool_name: "read_file", arguments: JSON.stringify({ path: `${outDir}/candidates/v1/harness.md` }) },
      cfg,
    );
    expect(allowSrc).toBeNull();

    evaluateHookEvent(
      { hook: "pre_tool_use", session_id: "s1", tool_name: "read_file", arguments: JSON.stringify({ path: `${outDir}/evolution_summary.jsonl` }) },
      cfg,
    );
    evaluateHookEvent(
      { hook: "pre_tool_use", session_id: "s1", tool_name: "read_file", arguments: JSON.stringify({ path: `${outDir}/method/scripts/mh-db.mjs` }) },
      cfg,
    );

    const logLines = fs
      .readFileSync(path.join(outDir, "proposer_access_log.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(logLines.filter((r) => r.decision === "deny")).toHaveLength(3);
    expect(logLines.filter((r) => r.decision === "allow" && r.category === "execution_traces")).toHaveLength(1);
    expect(logLines.filter((r) => r.decision === "allow" && r.category === "harness_source")).toHaveLength(1);
    expect(logLines.filter((r) => r.decision === "allow" && r.category === "score_summaries")).toHaveLength(1);
    expect(logLines.filter((r) => r.decision === "allow" && r.category === "other")).toHaveLength(1);
  });

  it("works end-to-end via stdin/stdout CLI when META_HARNESS_GUARD_CONFIG is set", () => {
    const root = mkTmp();
    const cfgPath = path.join(root, ".meta-harness-guard.json");
    fs.writeFileSync(cfgPath, JSON.stringify({ active: true, experiment_dir: path.join(root, "OUT"), iteration: 1 }));
    const stdout = execFileSync(process.execPath, [GUARD_BIN], {
      input: JSON.stringify({ hook: "pre_tool_use", session_id: "s2", tool_name: "read_file", arguments: JSON.stringify({ path: "/x/.vault.toml" }) }),
      encoding: "utf8",
      env: { ...process.env, META_HARNESS_GUARD_CONFIG: cfgPath },
    });
    const parsed = JSON.parse(stdout);
    expect(parsed.decision).toBe("deny");
    expect(parsed.output.rule).toBe("vault_access");
  });

  it("blocks verifier, solution, /tests, and api-token reads while permitting benign non-experiment reads", () => {
    const root = mkTmp();
    const cfg = { active: true, experiment_dir: path.join(root, "OUT"), iteration: 2 };
    for (const badPath of ["/bench/c1/verifier/test.sh", "/bench/c1/solution/solve.sh", "/tests/test_outputs.py", "/home/.penguin/api-token", "/OUT/method/references/demo-task.md"]) {
      const res = evaluateHookEvent(
        { hook: "pre_tool_use", session_id: "s3", tool_name: "read_file", arguments: JSON.stringify({ path: badPath }) },
        cfg,
      );
      expect(res?.decision, `should block ${badPath}`).toBe("deny");
    }
    const ok = evaluateHookEvent(
      { hook: "pre_tool_use", session_id: "s3", tool_name: "read_file", arguments: JSON.stringify({ path: "/workspace/README.md" }) },
      cfg,
    );
    expect(ok).toBeNull();
    // Benign exclusion flags (e.g., tar --exclude=.vault.toml, find -not -path '*/.vault.toml') must not false-trigger
    const okTar = evaluateHookEvent(
      { hook: "pre_tool_use", session_id: "s3", tool_name: "exec_command", arguments: JSON.stringify({ command: "tar --exclude=.vault.toml -czf snap.tar.gz agent_state" }) },
      cfg,
    );
    expect(okTar).toBeNull();
    const okFind = evaluateHookEvent(
      { hook: "pre_tool_use", session_id: "s3", tool_name: "exec_command", arguments: JSON.stringify({ command: "find . -not -path '*/.vault.toml' | sort" }) },
      cfg,
    );
    expect(okFind).toBeNull();
  });

  it("auto-discovers <agentDir>/.meta-harness-guard.json from PenguinHarness v0.2.21 trace_path layout", () => {
    const root = mkTmp();
    const agentDir = path.join(root, "agents", "mh_opt");
    const traceDir = path.join(agentDir, "traces", "2026-12-05");
    fs.mkdirSync(traceDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentDir, ".meta-harness-guard.json"),
      JSON.stringify({ active: true, experiment_dir: path.join(root, "OUT"), iteration: 2 }),
    );
    const stdout = execFileSync(process.execPath, [GUARD_BIN], {
      input: JSON.stringify({
        hook: "pre_tool_use",
        session_id: "s4",
        trace_path: path.join(traceDir, "session-123_001.jsonl"),
        tool_name: "read_file",
        arguments: JSON.stringify({ path: "/bench/CASE-1/rubric/README.md" }),
      }),
      encoding: "utf8",
      env: { ...process.env, META_HARNESS_GUARD_CONFIG: "" },
    });
    const parsed = JSON.parse(stdout);
    expect(parsed.decision).toBe("deny");
    expect(parsed.output.rule).toBe("rubric_access");
  });
});
