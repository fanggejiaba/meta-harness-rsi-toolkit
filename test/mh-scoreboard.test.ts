import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse } from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import { appendToScoreboard, buildScoreboardEntry } from "../skills/meta-harness-rsi-toolkit/scripts/mh-scoreboard.mjs";

const tmpDirs: string[] = [];
function mkTmp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-sb-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

describe("mh-scoreboard.mjs Evaluation Center scoreboard writer", () => {
  it("writes valid YAML matching Evaluation Center schema and appends multiple evaluations cleanly", () => {
    const root = mkTmp();
    const sbPath = path.join(root, "scoreboard.yaml");
    fs.writeFileSync(sbPath, "evaluations: []\n");

    const e1 = buildScoreboardEntry({
      scoreData: {
        version: 1,
        cases: {
          "CASE-001": { runs: [{ score: 50, cost: 0.012, duration_ms: 4100, session_id: "s1" }] },
          "CASE-002": { runs: [{ score: 70, cost: 0.018, duration_ms: 5900, session_id: "s2" }] },
        },
      },
      agentId: "mh_demo_agent",
      provider: "bedrock",
      modelId: "claude-haiku-4-5",
      thinkingLevel: "medium",
      summaryTitle: "Meta-Harness iter 0 · H0 baseline · 60.00",
      summary: "Initial H0 seed harness",
      timeUtc: "2026-12-04T12:00:00Z",
    });
    appendToScoreboard(sbPath, e1);

    const e2 = buildScoreboardEntry({
      scoreData: {
        version: 2,
        cases: {
          "CASE-001": { runs: [{ score: 100, cost: null, duration_ms: 3200, session_id: "s3" }] },
          "CASE-002": { runs: [{ score: 90, cost: null, duration_ms: 3800, session_id: "s4" }] },
        },
      },
      agentId: "mh_demo_agent",
      provider: "bedrock",
      modelId: "claude-haiku-4-5",
      thinkingLevel: "medium",
      summaryTitle: "Meta-Harness iter 1 · index_first · 95.00",
      summary: "Added two-stage heading index",
      timeUtc: "2026-12-04T12:15:00Z",
    });
    appendToScoreboard(sbPath, e2);

    const parsed = parse(fs.readFileSync(sbPath, "utf8")) as { evaluations: Array<Record<string, unknown>> };
    expect(parsed.evaluations).toHaveLength(2);
    expect(parsed.evaluations[0]!.score).toBe(60);
    expect(parsed.evaluations[0]!.cost).toBe(0.015);
    expect(parsed.evaluations[0]!.duration_ms).toBe(5000);
    expect(parsed.evaluations[1]!.score).toBe(95);
    expect(parsed.evaluations[1]!.cost).toBeNull();
  });

  it("rejects out-of-range scores", () => {
    expect(() =>
      buildScoreboardEntry({
        scoreData: { version: 1, cases: { c1: { runs: [{ score: 105, cost: null, duration_ms: 10, session_id: "s1" }] } } },
        agentId: "a",
        provider: "p",
        modelId: "m",
        summaryTitle: "t",
        summary: "s",
      }),
    ).toThrow(/0\.\.100/);
  });
});
