#!/usr/bin/env node
/**
 * mh-scoreboard.mjs — Authoritative Evaluation Center `scoreboard.yaml` Writer.
 *
 * Computes full-precision case & overall averages from a complete measurement JSON,
 * enforces the 0..100 score range and exact Evaluation Center schema, and atomically
 * appends the verified record to `BENCHMARK/scoreboard.yaml`.
 */
import fs from "node:fs";
import path from "node:path";
import { parseArgs, readJson, roundTo, utcNow, yamlScalar } from "./lib.mjs";

/** Build one Evaluation Center scoreboard entry object from a candidate score.json. */
export function buildScoreboardEntry({
  scoreData,
  agentId,
  provider,
  modelId,
  thinkingLevel = "medium",
  summaryTitle,
  summary,
  timeUtc = utcNow(),
}) {
  const version = Number(scoreData.version);
  if (!Number.isInteger(version) || version < 1) {
    throw new Error(`Invalid agent_state version for scoreboard: ${scoreData.version}`);
  }
  const caseEntries = Object.entries(scoreData.cases ?? {}).sort((a, b) => (a[0] < b[0] ? -1 : 1));
  if (caseEntries.length === 0) {
    throw new Error("score.json contains no cases; refusing to write empty scoreboard matrix");
  }

  const formattedCases = [];
  const caseScores = [];
  const caseCosts = [];
  const caseDurations = [];

  for (const [caseId, info] of caseEntries) {
    const rawRuns = Array.isArray(info?.runs) ? info.runs : [{ score: info?.mean_score ?? info, cost: null, duration_ms: 0, session_id: "unknown" }];
    if (rawRuns.length === 0) {
      throw new Error(`Case ${caseId} has 0 runs; refusing to average incomplete matrix`);
    }
    const runs = rawRuns.map((r) => {
      const sc = Number(r.score);
      if (!Number.isFinite(sc) || sc < 0 || sc > 100) {
        throw new Error(`Run score out of 0..100 bounds for ${caseId}: ${r.score}`);
      }
      const cost = typeof r.cost === "number" && Number.isFinite(r.cost) ? roundTo(r.cost, 6) : null;
      const dur = Math.max(0, Math.round(Number(r.duration_ms ?? 0)));
      return {
        score: roundTo(sc, 2),
        cost,
        duration_ms: dur,
        session_id: String(r.session_id ?? "unknown"),
      };
    });

    const meanScore = roundTo(runs.reduce((s, r) => s + r.score, 0) / runs.length, 2);
    const knownCosts = runs.filter((r) => r.cost !== null).map((r) => r.cost);
    const meanCost = knownCosts.length ? roundTo(knownCosts.reduce((s, c) => s + c, 0) / knownCosts.length, 6) : null;
    const meanDur = Math.round(runs.reduce((s, r) => s + r.duration_ms, 0) / runs.length);

    caseScores.push(meanScore);
    if (meanCost !== null) caseCosts.push(meanCost);
    caseDurations.push(meanDur);
    formattedCases.push({
      case: caseId,
      score: meanScore,
      cost: meanCost,
      duration_ms: meanDur,
      runs,
    });
  }

  return {
    time: timeUtc,
    agent_id: agentId,
    version,
    provider,
    model_id: modelId,
    thinking_level: thinkingLevel,
    summary_title: String(summaryTitle).replace(/\s+/g, " ").trim(),
    summary: String(summary).replace(/\s+/g, " ").trim(),
    score: roundTo(caseScores.reduce((a, b) => a + b, 0) / caseScores.length, 2),
    cost: caseCosts.length ? roundTo(caseCosts.reduce((a, b) => a + b, 0) / caseCosts.length, 6) : null,
    duration_ms: Math.round(caseDurations.reduce((a, b) => a + b, 0) / caseDurations.length),
    cases: formattedCases,
  };
}

/** Serialize one scoreboard entry in exact Evaluation Center YAML shape. */
export function renderEntryYaml(entry) {
  const lines = [
    `  - time: ${yamlScalar(entry.time)}`,
    `    agent_id: ${yamlScalar(entry.agent_id)}`,
    `    version: ${entry.version}`,
    `    provider: ${yamlScalar(entry.provider)}`,
    `    model_id: ${yamlScalar(entry.model_id)}`,
    `    thinking_level: ${yamlScalar(entry.thinking_level)}`,
    `    summary_title: ${yamlScalar(entry.summary_title)}`,
    `    summary: ${yamlScalar(entry.summary)}`,
    `    score: ${entry.score.toFixed(2)}`,
    `    cost: ${entry.cost === null ? "null" : entry.cost.toFixed(6)}`,
    `    duration_ms: ${entry.duration_ms}`,
    `    cases:`,
  ];
  for (const c of entry.cases) {
    lines.push(`      - case: ${yamlScalar(c.case)}`);
    lines.push(`        score: ${c.score.toFixed(2)}`);
    lines.push(`        cost: ${c.cost === null ? "null" : c.cost.toFixed(6)}`);
    lines.push(`        duration_ms: ${c.duration_ms}`);
    lines.push(`        runs:`);
    for (const r of c.runs) {
      lines.push(`          - score: ${r.score.toFixed(2)}`);
      lines.push(`            cost: ${r.cost === null ? "null" : r.cost.toFixed(6)}`);
      lines.push(`            duration_ms: ${r.duration_ms}`);
      lines.push(`            session_id: ${yamlScalar(r.session_id)}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

/** Atomically append entry to scoreboard.yaml (initializing evaluations: [] if missing). */
export function appendToScoreboard(scoreboardPath, entry) {
  const abs = path.resolve(scoreboardPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  let existing = fs.existsSync(abs) ? fs.readFileSync(abs, "utf8") : "";
  const block = renderEntryYaml(entry);

  let next;
  if (!existing.trim() || /^\s*evaluations:\s*\[\s*\]\s*$/.test(existing)) {
    next = `evaluations:\n${block}`;
  } else {
    if (!existing.endsWith("\n")) existing += "\n";
    next = `${existing}${block}`;
  }

  const tmp = `${abs}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, next, "utf8");
  fs.renameSync(tmp, abs);
  return abs;
}

function main() {
  const [sub, ...rest] = process.argv.slice(2);
  const { flags } = parseArgs(rest);
  if (sub !== "append" || !flags.scoreboard || !flags["score-json"] || !flags["agent-id"] || !flags.provider || !flags["model-id"]) {
    console.error(
      "Usage: node mh-scoreboard.mjs append --scoreboard <path> --score-json <path> --agent-id <id> --provider <p> --model-id <m> [--thinking-level medium] [--summary-title <t>] [--summary <s>]",
    );
    process.exit(1);
  }
  const scoreData = readJson(path.resolve(flags["score-json"]));
  const entry = buildScoreboardEntry({
    scoreData,
    agentId: String(flags["agent-id"]),
    provider: String(flags.provider),
    modelId: String(flags["model-id"]),
    thinkingLevel: String(flags["thinking-level"] ?? "medium"),
    summaryTitle: String(flags["summary-title"] ?? `Meta-Harness v${scoreData.version} · ${scoreData.name ?? "candidate"}`),
    summary: String(flags.summary ?? scoreData.hypothesis ?? "Meta-Harness candidate evaluation"),
  });
  const out = appendToScoreboard(flags.scoreboard, entry);
  console.log(JSON.stringify({ ok: true, scoreboard: out, score: entry.score, version: entry.version, cases: entry.cases.length }, null, 2));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
