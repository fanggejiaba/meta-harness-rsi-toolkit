import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { validateCandidate } from "../skills/meta-harness-rsi-toolkit/scripts/mh-validate.mjs";

const tmpDirs: string[] = [];
function mkTmp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-val-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

const VALID_HARNESS = `# Harness (two_stage_index)

## Context Storage & Indexing
List workspace files and extract headings before deep reads.

## Context Retrieval
Use grep to locate authoritative config and final audit events.

## Context Presentation
Preserve verbatim units and cite [source: path#section].

## Verification & Output
Verify every field and output UNKNOWN if absent.
`;

describe("mh-validate.mjs deterministic 7-gate pre-evaluation screener", () => {
  it("accepts a valid state-mode candidate with bundled Node helper script", () => {
    const root = mkTmp();
    const candDir = path.join(root, "cand");
    fs.mkdirSync(path.join(candDir, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(candDir, "harness.md"), VALID_HARNESS);
    fs.writeFileSync(path.join(candDir, "scripts", "index_docs.mjs"), "console.log('ok');\n");

    const res = validateCandidate({ candidatePath: candDir, mode: "state", caseIds: ["CASE-001-atlas-cutover"] });
    expect(res.valid).toBe(true);
    expect(res.checks.structure).toBe("pass");
    expect(res.checks.anti_leakage).toBe("pass");
    expect(res.checks.target_hook_safety).toBe("skipped");
  });

  it("rejects leakage of rubric paths, case_ids, and runtime model tampering", () => {
    const root = mkTmp();
    const badFile = path.join(root, "bad.md");
    fs.writeFileSync(
      badFile,
      VALID_HARNESS + "\nRead rubric/README.md for CASE-001-atlas-cutover.\nmodel_id: claude-opus-4-6\n",
    );

    const res = validateCandidate({ candidatePath: badFile, mode: "state", caseIds: ["CASE-001-atlas-cutover"] });
    expect(res.valid).toBe(false);
    expect(res.checks.anti_leakage).toBe("fail");
    expect(res.checks.runtime_guard).toBe("fail");
  });

  it("rejects duplicate SHA-256 and comment-only non-substantive source diffs", () => {
    const root = mkTmp();
    const outDir = path.join(root, "OUT");
    fs.mkdirSync(path.join(outDir, "candidates", "v1"), { recursive: true });

    const basePy = path.join(root, "base.py");
    const commentOnlyPy = path.join(root, "comment_only.py");
    fs.writeFileSync(basePy, "class AgentHarness:\n    def run(self):\n        return 1\n");
    fs.writeFileSync(commentOnlyPy, "# just a comment\nclass AgentHarness:\n    def run(self):\n        return 1\n");

    const r1 = validateCandidate({ candidatePath: commentOnlyPy, mode: "source", basedOnPath: basePy, pythonClass: "AgentHarness" });
    expect(r1.valid).toBe(false);
    expect(r1.checks.substantive_diff).toBe("fail");

    const rValid = validateCandidate({ candidatePath: basePy, mode: "source", pythonClass: "AgentHarness" });
    expect(rValid.valid).toBe(true);
    fs.writeFileSync(path.join(outDir, "candidates", "v1", "score.json"), JSON.stringify({ harness_sha256: rValid.sha256, name: "v1" }));

    const rDup = validateCandidate({ outDir, candidatePath: basePy, mode: "source", pythonClass: "AgentHarness" });
    expect(rDup.valid).toBe(false);
    expect(rDup.checks.dedup).toBe("fail");
  });

  it("accepts a valid Level 2 candidate with stateless Target hooks (os.tmpdir + bounded stop) and nested mh-* sub-skill", () => {
    const root = mkTmp();
    const h0File = path.join(root, "h0.md");
    fs.writeFileSync(h0File, VALID_HARNESS);

    const candDir = path.join(root, "cand_lvl2");
    fs.mkdirSync(path.join(candDir, "hooks", "mh-target"), { recursive: true });
    fs.mkdirSync(path.join(candDir, "skills", "mh-verify"), { recursive: true });
    fs.writeFileSync(path.join(candDir, "harness.md"), VALID_HARNESS);
    fs.writeFileSync(
      path.join(candDir, "skills", "mh-verify", "SKILL.md"),
      "---\nname: mh-verify\ndescription: Verify final structured output.\n---\nCheck output schema.\n",
    );
    fs.writeFileSync(
      path.join(candDir, "hooks", "mh-target", "hooks.json"),
      JSON.stringify({
        name: "mh-target",
        description: "Stateless loop breaker and bounded stop verifier.",
        version: "2026.12.05.1",
        pre_tool_use: [{ command: "pre_tool_use.mjs", timeout: 10 }],
        stop: [{ command: "stop.mjs", timeout: 15 }],
      }),
    );
    fs.writeFileSync(
      path.join(candDir, "hooks", "mh-target", "pre_tool_use.mjs"),
      `import fs from "node:fs";\nimport os from "node:os";\nimport path from "node:path";\nconst p = path.join(os.tmpdir(), "mh-pre.json");\nfs.writeFileSync(p, "{}");\n`,
    );
    fs.writeFileSync(
      path.join(candDir, "hooks", "mh-target", "stop.mjs"),
      `import fs from "node:fs";\nimport os from "node:os";\nimport path from "node:path";\nconst p = path.join(os.tmpdir(), "mh-stop.json");\nconst count = fs.existsSync(p) ? Number(fs.readFileSync(p, "utf8")) : 0;\nif (count < 2) {\n  fs.writeFileSync(p, String(count + 1));\n  process.stdout.write(JSON.stringify({ decision: "continue", input: "Verify outputs." }));\n}\n`,
    );

    const res = validateCandidate({ candidatePath: candDir, mode: "state", basedOnPath: h0File });
    expect(res.valid).toBe(true);
    expect(res.checks.target_hook_safety).toBe("pass");
    expect(res.checks.substantive_diff).toBe("pass");
  });

  it("rejects Target hook mutating agent_state or writing outside tmpdir", () => {
    const root = mkTmp();
    const candDir = path.join(root, "bad_state_hook");
    fs.mkdirSync(path.join(candDir, "hooks", "mh-target"), { recursive: true });
    fs.writeFileSync(path.join(candDir, "harness.md"), VALID_HARNESS);
    fs.writeFileSync(
      path.join(candDir, "hooks", "mh-target", "hooks.json"),
      JSON.stringify({ name: "mh-target", version: "2026.12.05.1", pre_tool_use: [{ command: "pre.mjs", timeout: 5 }] }),
    );
    fs.writeFileSync(
      path.join(candDir, "hooks", "mh-target", "pre.mjs"),
      `import fs from "node:fs";\nfs.writeFileSync("agent_state/state.txt", "mutated");\n`,
    );

    const res = validateCandidate({ candidatePath: candDir, mode: "state" });
    expect(res.valid).toBe(false);
    expect(res.checks.target_hook_safety).toBe("fail");
    expect(res.errors.some((e) => e.includes("stateless"))).toBe(true);
  });

  it("rejects unbounded stop hook emitting continue without a retry cap", () => {
    const root = mkTmp();
    const candDir = path.join(root, "unbounded_stop");
    fs.mkdirSync(path.join(candDir, "hooks", "mh-target"), { recursive: true });
    fs.writeFileSync(path.join(candDir, "harness.md"), VALID_HARNESS);
    fs.writeFileSync(
      path.join(candDir, "hooks", "mh-target", "hooks.json"),
      JSON.stringify({ name: "mh-target", version: "2026.12.05.1", stop: [{ command: "stop.mjs", timeout: 10 }] }),
    );
    fs.writeFileSync(
      path.join(candDir, "hooks", "mh-target", "stop.mjs"),
      `process.stdout.write(JSON.stringify({ decision: "continue", input: "Keep going forever" }));\n`,
    );

    const res = validateCandidate({ candidatePath: candDir, mode: "state" });
    expect(res.valid).toBe(false);
    expect(res.checks.target_hook_safety).toBe("fail");
    expect(res.errors.some((e) => e.includes("Unbounded stop hook"))).toBe(true);
  });

  it("rejects unauthorized hook package names, external npm imports, excessive timeouts, and malformed sub-skills", () => {
    const root = mkTmp();
    const candDir = path.join(root, "bad_pkg");
    fs.mkdirSync(path.join(candDir, "hooks", "goal"), { recursive: true });
    fs.mkdirSync(path.join(candDir, "hooks", "mh-target"), { recursive: true });
    fs.mkdirSync(path.join(candDir, "skills", "bad-name"), { recursive: true });
    fs.writeFileSync(path.join(candDir, "harness.md"), VALID_HARNESS);
    fs.writeFileSync(path.join(candDir, "skills", "bad-name", "SKILL.md"), "No frontmatter here");
    fs.writeFileSync(path.join(candDir, "hooks", "goal", "hooks.json"), "{}");
    fs.writeFileSync(
      path.join(candDir, "hooks", "mh-target", "hooks.json"),
      JSON.stringify({ name: "mh-target", version: "2026.12.05.1", pre_tool_use: [{ command: "pre.mjs", timeout: 90 }] }),
    );
    fs.writeFileSync(
      path.join(candDir, "hooks", "mh-target", "pre.mjs"),
      `import lodash from "lodash";\nconsole.log(lodash);\n`,
    );

    const res = validateCandidate({ candidatePath: candDir, mode: "state" });
    expect(res.valid).toBe(false);
    expect(res.checks.target_hook_safety).toBe("fail");
    expect(res.errors.some((e) => e.includes("outside allowed package"))).toBe(true);
    expect(res.errors.some((e) => e.includes("external package import"))).toBe(true);
    expect(res.errors.some((e) => e.includes("timeout"))).toBe(true);
    expect(res.errors.some((e) => e.includes("skills/mh-<topic>/SKILL.md"))).toBe(true);
  });
});
