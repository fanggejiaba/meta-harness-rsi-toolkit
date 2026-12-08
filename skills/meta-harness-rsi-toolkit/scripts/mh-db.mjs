#!/usr/bin/env node
/**
 * mh-db.mjs — Meta-Harness Filesystem Experience Store (D) CLI (Paper Appendix D).
 *
 * Zero-dependency Node 24 ESM tool supporting:
 *   - init:           initialize OUT/ directory & experiment metadata (profile: paper | deep-evo)
 *   - archive:        archive evaluated candidate, recompute Pareto frontier & evolution_summary
 *   - frontier:       print Accuracy x Context-Token Pareto frontier & per-case leaders
 *   - top-k:          rank candidates by score, context tokens, or delta
 *   - diff:           unified harness diff (file or Level 2 bundle) + per-case flip matrix
 *   - attribute:      score predicted_cases_helped vs. actual flip matrix into OUT/attribution.jsonl
 *   - warm-start:     materialize read-only cross-run transfer brief from a prior OUT/ archive
 *   - sync-harbor:    sync a Harbor / Stanford TB2 meta_harness.py run (logs/ + jobs/) into OUT/
 *   - audit-access:   compute Paper Table 8 Proposer filesystem access telemetry
 *   - export-rfc0002: export experiment in RFC-0002 Evaluation directory layout
 */
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import {
  appendJsonl,
  computeParetoFrontier,
  parseArgs,
  readJson,
  readJsonl,
  roundTo,
  sha256Dir,
  sha256File,
  unifiedDiff,
  utcNow,
  writeJsonAtomic,
} from "./lib.mjs";

function loadAllCandidates(outDir) {
  const candRoot = path.join(outDir, "candidates");
  if (!fs.existsSync(candRoot)) return [];
  const entries = [];
  for (const dir of fs.readdirSync(candRoot, { withFileTypes: true })) {
    if (!dir.isDirectory() || !/^v\d+$/.test(dir.name)) continue;
    const scorePath = path.join(candRoot, dir.name, "score.json");
    const score = readJson(scorePath);
    if (!score) continue;
    entries.push({ ...score, _dir: path.join(candRoot, dir.name) });
  }
  entries.sort((a, b) => (a.version ?? 0) - (b.version ?? 0));
  return entries;
}

function cmdInit(flags) {
  const outDir = path.resolve(flags.out);
  fs.mkdirSync(path.join(outDir, "candidates"), { recursive: true });
  fs.mkdirSync(path.join(outDir, "proposals"), { recursive: true });
  fs.mkdirSync(path.join(outDir, "versions"), { recursive: true });

  const frontierPath = path.join(outDir, "frontier_val.json");
  if (!fs.existsSync(frontierPath)) {
    writeJsonAtomic(frontierPath, { _best_overall: null, _pareto: [], cases: {} });
  }
  const summaryPath = path.join(outDir, "evolution_summary.jsonl");
  if (!fs.existsSync(summaryPath)) {
    fs.writeFileSync(summaryPath, "", "utf8");
  }

  const profile = flags.profile === "deep-evo" ? "deep-evo" : "paper";
  const meta = {
    experiment_id: flags["experiment-id"] ?? path.basename(outDir),
    created_at_utc: utcNow(),
    test_agent_id: flags.target ?? null,
    benchmark_id: flags.benchmark ?? null,
    test_benchmark_id: flags["test-benchmark"] ?? null,
    harness_mode: flags.mode ?? "state",
    profile,
  };
  writeJsonAtomic(path.join(outDir, "meta.json"), meta);
  console.log(JSON.stringify({ ok: true, out: outDir, meta }, null, 2));
}

function copyHarnessArtifact(srcPath, destDir) {
  const stat = fs.statSync(srcPath);
  if (stat.isDirectory()) {
    const dst = path.join(destDir, "harness_bundle");
    fs.cpSync(srcPath, dst, { recursive: true });
    return { kind: "dir", rel: "harness_bundle", sha256: sha256Dir(dst) };
  }
  const ext = path.extname(srcPath) || ".md";
  const fileName = ext === ".md" ? "harness.md" : `harness${ext}`;
  const dst = path.join(destDir, fileName);
  fs.copyFileSync(srcPath, dst);
  return { kind: "file", rel: fileName, sha256: sha256File(dst) };
}

function listBundleFiles(bundleDir) {
  const files = [];
  function walk(cur, rel) {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.name === "__pycache__" || entry.name === ".DS_Store" || entry.name === "node_modules") continue;
      const full = path.join(cur, entry.name);
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, nextRel);
      else if (entry.isFile()) files.push({ rel: nextRel, abs: full });
    }
  }
  walk(bundleDir, "");
  return files;
}

function readHarnessText(candDir, scoreObj) {
  if (scoreObj?.harness_artifact) {
    const p = path.join(candDir, scoreObj.harness_artifact);
    if (fs.existsSync(p)) {
      const st = fs.statSync(p);
      if (st.isFile()) return fs.readFileSync(p, "utf8");
      if (st.isDirectory()) {
        const files = listBundleFiles(p);
        if (files.length === 1) return fs.readFileSync(files[0].abs, "utf8");
        return files.map((f) => `=== ${f.rel} ===\n${fs.readFileSync(f.abs, "utf8")}`).join("\n\n");
      }
    }
  }
  const bundleDir = path.join(candDir, "harness_bundle");
  if (fs.existsSync(bundleDir) && fs.statSync(bundleDir).isDirectory()) {
    const files = listBundleFiles(bundleDir);
    if (files.length === 1) return fs.readFileSync(files[0].abs, "utf8");
    return files.map((f) => `=== ${f.rel} ===\n${fs.readFileSync(f.abs, "utf8")}`).join("\n\n");
  }
  for (const fallback of ["harness.md", "harness.py", "harness.ts", "harness.js"]) {
    const p = path.join(candDir, fallback);
    if (fs.existsSync(p) && fs.statSync(p).isFile()) return fs.readFileSync(p, "utf8");
  }
  return "";
}

function cmdArchive(flags) {
  const outDir = path.resolve(flags.out);
  const version = Number(flags.version);
  if (!Number.isInteger(version) || version < 0) {
    throw new Error(`--version must be a non-negative integer, got: ${flags.version}`);
  }
  const name = String(flags.name || `v${version}`);
  const iteration = Number(flags.iteration ?? 0);
  const scoreData = readJson(path.resolve(flags["score-json"]));
  if (!scoreData || typeof scoreData.score !== "number") {
    throw new Error("score-json must exist and contain a numeric `score` field");
  }

  // Compute pre-archive best score so delta_vs_best compares against the pre-iteration frontier (fixes upstream issue #18)
  const existingFrontier = readJson(path.join(outDir, "frontier_val.json"));
  const prevBest = existingFrontier?._best_overall?.score ?? null;

  const vDir = path.join(outDir, "candidates", `v${version}`);
  fs.mkdirSync(vDir, { recursive: true });

  let harnessInfo = { kind: null, rel: null, sha256: scoreData.harness_sha256 ?? null };
  if (flags.harness) {
    harnessInfo = copyHarnessArtifact(path.resolve(flags.harness), vDir);
  }

  const basedOn = flags["based-on"]
    ? String(flags["based-on"])
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : scoreData.based_on ?? [];

  const archivedScore = {
    ...scoreData,
    version,
    name,
    iteration,
    based_on: basedOn,
    axis: flags.axis ?? scoreData.axis ?? (iteration === 0 ? "baseline" : "general"),
    hypothesis: flags.hypothesis ?? scoreData.hypothesis ?? "",
    changes: flags.changes ?? scoreData.changes ?? "",
    harness_artifact: harnessInfo.rel,
    harness_sha256: harnessInfo.sha256,
    archived_at_utc: utcNow(),
  };
  writeJsonAtomic(path.join(vDir, "score.json"), archivedScore);

  if (flags["traces-json"]) {
    fs.copyFileSync(path.resolve(flags["traces-json"]), path.join(vDir, "traces.json"));
  }

  // Recompute Pareto frontier across all archived versions
  const all = loadAllCandidates(outDir);
  const frontier = computeParetoFrontier(all);
  writeJsonAtomic(path.join(outDir, "frontier_val.json"), frontier);

  const delta = prevBest === null ? 0.0 : roundTo(archivedScore.score - prevBest, 4);
  const summaryRow = {
    iteration,
    version,
    name,
    based_on: basedOn,
    axis: archivedScore.axis,
    score: roundTo(archivedScore.score, 4),
    mean_context_tokens: archivedScore.mean_context_tokens ?? null,
    mean_cost: archivedScore.mean_cost ?? null,
    mean_duration_ms: archivedScore.mean_duration_ms ?? null,
    delta_vs_best: delta,
    harness_sha256: archivedScore.harness_sha256,
    hypothesis: archivedScore.hypothesis,
    changes: archivedScore.changes,
    outcome: `measured: ${archivedScore.score.toFixed(2)} (${delta >= 0 ? "+" : ""}${delta.toFixed(2)})`,
    ts_utc: utcNow(),
  };
  appendJsonl(path.join(outDir, "evolution_summary.jsonl"), summaryRow);

  console.log(JSON.stringify({ archived: summaryRow, frontier_best: frontier._best_overall, pareto_size: frontier._pareto.length }, null, 2));
}

function cmdFrontier(flags) {
  const outDir = path.resolve(flags.out);
  const all = loadAllCandidates(outDir);
  const frontier = computeParetoFrontier(all);
  writeJsonAtomic(path.join(outDir, "frontier_val.json"), frontier);

  if (flags.format === "md") {
    const lines = [
      `## Pareto Frontier (${frontier._pareto.length} non-dominated / ${all.length} measured)`,
      "",
      "| Version | Name | Iter | Score | Mean Context Tokens |",
      "| :--- | :--- | :---: | :---: | :---: |",
    ];
    for (const p of frontier._pareto) {
      lines.push(`| v${p.version} | \`${p.name}\` | ${p.iteration} | **${p.score.toFixed(2)}** | ${p.mean_context_tokens ?? "n/a"} |`);
    }
    console.log(lines.join("\n"));
    return;
  }
  console.log(JSON.stringify(frontier, null, 2));
}

function cmdTopK(flags) {
  const outDir = path.resolve(flags.out);
  const k = Number(flags.k ?? 5);
  const sortKey = flags.sort ?? "score";
  const all = loadAllCandidates(outDir);
  const baseline = all[0]?.score ?? 0;

  const ranked = all.map((c) => ({
    version: c.version,
    name: c.name,
    iteration: c.iteration ?? 0,
    axis: c.axis ?? "",
    score: roundTo(c.score, 4),
    delta_vs_h0: roundTo(c.score - baseline, 4),
    mean_context_tokens: c.mean_context_tokens ?? null,
    mean_cost: c.mean_cost ?? null,
    hypothesis: c.hypothesis ?? "",
  }));

  if (sortKey === "tokens") {
    ranked.sort((a, b) => (a.mean_context_tokens ?? 1e18) - (b.mean_context_tokens ?? 1e18) || b.score - a.score);
  } else if (sortKey === "delta") {
    ranked.sort((a, b) => b.delta_vs_h0 - a.delta_vs_h0 || a.version - b.version);
  } else {
    ranked.sort((a, b) => b.score - a.score || (a.mean_context_tokens ?? 1e18) - (b.mean_context_tokens ?? 1e18) || a.version - b.version);
  }
  const top = ranked.slice(0, k);
  if (flags.format === "md") {
    const lines = [
      "| Rank | Version | Name | Iter | Score | Δ vs H0 | Mean Ctx Tokens | Hypothesis |",
      "| :---: | :--- | :--- | :---: | :---: | :---: | :---: | :--- |",
    ];
    top.forEach((r, idx) => {
      lines.push(
        `| ${idx + 1} | v${r.version} | \`${r.name}\` | ${r.iteration} | ${r.score.toFixed(2)} | ${r.delta_vs_h0 >= 0 ? "+" : ""}${r.delta_vs_h0.toFixed(2)} | ${r.mean_context_tokens ?? "n/a"} | ${r.hypothesis.slice(0, 80)} |`,
      );
    });
    console.log(lines.join("\n"));
    return;
  }
  console.log(JSON.stringify(top, null, 2));
}

function parseVersionNum(vStr) {
  const m = String(vStr).match(/^v?(\d+)$/);
  if (!m) throw new Error(`Invalid version specifier: ${vStr}`);
  return Number(m[1]);
}

function computeFlips(scoreA, scoreB) {
  const casesA = scoreA.cases ?? {};
  const casesB = scoreB.cases ?? {};
  const allCaseIds = [...new Set([...Object.keys(casesA), ...Object.keys(casesB)])].sort();
  const gained = [];
  const lost = [];
  const unchanged = [];

  for (const cid of allCaseIds) {
    const sA = typeof casesA[cid] === "number" ? casesA[cid] : casesA[cid]?.mean_score ?? null;
    const sB = typeof casesB[cid] === "number" ? casesB[cid] : casesB[cid]?.mean_score ?? null;
    if (sA === null || sB === null) continue;
    const delta = roundTo(sB - sA, 4);
    const row = { case_id: cid, from: sA, to: sB, delta };
    if (delta > 0) gained.push(row);
    else if (delta < 0) lost.push(row);
    else unchanged.push(row);
  }
  gained.sort((x, y) => y.delta - x.delta);
  lost.sort((x, y) => x.delta - y.delta);
  return { gained, lost, unchanged };
}

function cmdDiff(flags) {
  const outDir = path.resolve(flags.out);
  const vA = parseVersionNum(flags.from);
  const vB = parseVersionNum(flags.to);
  const dirA = path.join(outDir, "candidates", `v${vA}`);
  const dirB = path.join(outDir, "candidates", `v${vB}`);
  const scoreA = readJson(path.join(dirA, "score.json"));
  const scoreB = readJson(path.join(dirB, "score.json"));
  if (!scoreA || !scoreB) {
    throw new Error(`Missing score.json for v${vA} or v${vB} under ${outDir}/candidates`);
  }

  const { gained, lost, unchanged } = computeFlips(scoreA, scoreB);
  const textA = readHarnessText(dirA, scoreA);
  const textB = readHarnessText(dirB, scoreB);
  const patch = unifiedDiff(textA, textB, `v${vA}/${scoreA.name}`, `v${vB}/${scoreB.name}`);

  const result = {
    from: { version: vA, name: scoreA.name, score: scoreA.score, mean_context_tokens: scoreA.mean_context_tokens ?? null },
    to: { version: vB, name: scoreB.name, score: scoreB.score, mean_context_tokens: scoreB.mean_context_tokens ?? null },
    score_delta: roundTo(scoreB.score - scoreA.score, 4),
    context_token_delta:
      typeof scoreA.mean_context_tokens === "number" && typeof scoreB.mean_context_tokens === "number"
        ? roundTo(scoreB.mean_context_tokens - scoreA.mean_context_tokens, 2)
        : null,
    flip_summary: { gained_count: gained.length, lost_count: lost.length, unchanged_count: unchanged.length },
    gained,
    lost,
    unified_diff: patch,
  };

  if (flags.format === "md") {
    const lines = [
      `## Causal Diff: v${vA} (\`${scoreA.name}\`, ${scoreA.score.toFixed(2)}) -> v${vB} (\`${scoreB.name}\`, ${scoreB.score.toFixed(2)})`,
      `- **Score Delta**: ${result.score_delta >= 0 ? "+" : ""}${result.score_delta.toFixed(2)}`,
      `- **Context Token Delta**: ${result.context_token_delta === null ? "n/a" : result.context_token_delta}`,
      `- **Flip Matrix**: +${gained.length} gained / -${lost.length} lost / ${unchanged.length} unchanged`,
    ];
    if (gained.length) lines.push(`- **Gained**: ${gained.map((g) => `\`${g.case_id}\` (${g.from}->${g.to})`).join(", ")}`);
    if (lost.length) lines.push(`- **Lost**: ${lost.map((l) => `\`${l.case_id}\` (${l.from}->${l.to})`).join(", ")}`);
    lines.push("", "```diff", patch || "(identical harness text)", "```");
    console.log(lines.join("\n"));
    return;
  }
  console.log(JSON.stringify(result, null, 2));
}

/**
 * Score a candidate's predicted_cases_helped against actual per-case flips vs. its parent
 * and append the structured attribution record to OUT/attribution.jsonl (`profile: deep-evo`).
 */
function cmdAttribute(flags) {
  const outDir = path.resolve(flags.out);
  const vChild = parseVersionNum(flags.version);
  const childDir = path.join(outDir, "candidates", `v${vChild}`);
  const scoreChild = readJson(path.join(childDir, "score.json"));
  if (!scoreChild) throw new Error(`Missing score.json for v${vChild}`);

  const all = loadAllCandidates(outDir);
  const parentSpec = flags.parent ?? (Array.isArray(scoreChild.based_on) && scoreChild.based_on[0]) ?? `v${all[0]?.version ?? 0}`;
  const vParent = parseVersionNum(parentSpec);
  const scoreParent = readJson(path.join(outDir, "candidates", `v${vParent}`, "score.json"));
  if (!scoreParent) throw new Error(`Missing score.json for parent v${vParent}`);

  const predicted = flags.predicted
    ? String(flags.predicted)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : Array.isArray(scoreChild.predicted_cases_helped)
      ? scoreChild.predicted_cases_helped.map(String)
      : [];

  const { gained, lost } = computeFlips(scoreParent, scoreChild);
  const gainedSet = new Set(gained.map((g) => g.case_id));
  const predictedSet = new Set(predicted);

  const predictedHits = predicted.filter((cid) => gainedSet.has(cid));
  const predictedMisses = predicted.filter((cid) => !gainedSet.has(cid));
  const unpredictedGains = gained.map((g) => g.case_id).filter((cid) => !predictedSet.has(cid));
  const unpredictedRegressions = lost.map((l) => l.case_id);
  const hitRate = predicted.length > 0 ? roundTo(predictedHits.length / predicted.length, 4) : null;

  const row = {
    version: vChild,
    name: scoreChild.name,
    iteration: scoreChild.iteration ?? 0,
    parent_version: vParent,
    axis: scoreChild.axis ?? "general",
    hypothesis: scoreChild.hypothesis ?? "",
    score_delta: roundTo(scoreChild.score - scoreParent.score, 4),
    predicted_cases: predicted,
    predicted_hits: predictedHits,
    predicted_misses: predictedMisses,
    unpredicted_gains: unpredictedGains,
    unpredicted_regressions: unpredictedRegressions,
    hit_rate: hitRate,
    ts_utc: utcNow(),
  };

  appendJsonl(path.join(outDir, "attribution.jsonl"), row);

  if (flags.format === "md") {
    console.log(
      [
        `## Hypothesis Attribution: v${vChild} (\`${row.name}\`) vs. v${vParent}`,
        `- **Score Delta**: ${row.score_delta >= 0 ? "+" : ""}${row.score_delta.toFixed(2)} · **Axis**: \`${row.axis}\``,
        `- **Prediction Hit Rate**: ${hitRate === null ? "n/a (no predictions)" : `${(hitRate * 100).toFixed(1)}% (${predictedHits.length}/${predicted.length})`}`,
        `- **Predicted Hits**: ${predictedHits.length ? predictedHits.join(", ") : "none"}`,
        `- **Predicted Misses**: ${predictedMisses.length ? predictedMisses.join(", ") : "none"}`,
        `- **Unpredicted Regressions**: ${unpredictedRegressions.length ? unpredictedRegressions.join(", ") : "none"}`,
      ].join("\n"),
    );
    return;
  }
  console.log(JSON.stringify(row, null, 2));
}

/**
 * Mount read-only cross-run architectural transfer context from a prior OUT/ archive
 * (Paper Appendix A.2 Iteration 10 cross-run warm-start; `profile: deep-evo`).
 */
function cmdWarmStart(flags) {
  const outDir = path.resolve(flags.out);
  const priorDir = path.resolve(flags.from);
  if (!fs.existsSync(priorDir)) throw new Error(`Prior archive directory does not exist: ${priorDir}`);

  const priorMeta = readJson(path.join(priorDir, "meta.json"), {});
  const priorAll = loadAllCandidates(priorDir);
  if (priorAll.length === 0) throw new Error(`No archived candidates found in prior archive: ${priorDir}`);
  const priorFrontier = computeParetoFrontier(priorAll);
  const priorAttr = readJsonl(path.join(priorDir, "attribution.jsonl"));
  const h0 = priorAll[0];
  const best = priorFrontier._best_overall;

  const paretoDetails = priorFrontier._pareto.slice(0, 5).map((p) => {
    const full = priorAll.find((c) => c.version === p.version) ?? p;
    return {
      version: p.version,
      name: p.name,
      axis: full.axis ?? "general",
      score: p.score,
      delta_vs_h0: roundTo(p.score - h0.score, 4),
      mean_context_tokens: p.mean_context_tokens ?? null,
      hypothesis: full.hypothesis ?? "",
      changes: full.changes ?? "",
    };
  });

  const regressions = priorAll
    .filter((c) => c.version !== h0.version && c.score < h0.score)
    .sort((a, b) => a.score - b.score)
    .slice(0, 5)
    .map((c) => ({
      version: c.version,
      name: c.name,
      axis: c.axis ?? "general",
      delta_vs_h0: roundTo(c.score - h0.score, 4),
      hypothesis: c.hypothesis ?? "",
    }));

  const mdLines = [
    "# Cross-Run Warm-Start Context (Read-Only Transfer Brief)",
    "",
    `> Sourced from prior Meta-Harness archive \`${priorMeta.experiment_id ?? path.basename(priorDir)}\` (${priorMeta.harness_mode ?? "unknown"} mode, ${priorAll.length} measured versions).`,
    "> Transfer architectural mechanisms only — always ground every new proposal in THIS experiment's raw execution Traces.",
    "",
    `- **Prior Baseline (H0)**: \`${h0.name}\` = ${h0.score.toFixed(2)} (ctx tokens: ${h0.mean_context_tokens ?? "n/a"})`,
    `- **Prior Best**: \`${best?.name ?? "n/a"}\` = ${best ? best.score.toFixed(2) : "n/a"} (Δ ${best ? (best.score - h0.score >= 0 ? "+" : "") + (best.score - h0.score).toFixed(2) : "n/a"})`,
    "",
    "## Winning Pareto Mechanisms",
    "",
  ];
  for (const p of paretoDetails) {
    mdLines.push(
      `- **v${p.version} \`${p.name}\`** [axis: \`${p.axis}\`, score: **${p.score.toFixed(2)}** (${p.delta_vs_h0 >= 0 ? "+" : ""}${p.delta_vs_h0.toFixed(2)}), ctx: ${p.mean_context_tokens ?? "n/a"}]: ${p.hypothesis || "(no hypothesis recorded)"}`,
    );
    if (p.changes) mdLines.push(`  - Changes: ${p.changes}`);
  }
  if (regressions.length > 0) {
    mdLines.push("", "## Known Regression Pitfalls to Avoid", "");
    for (const r of regressions) {
      mdLines.push(
        `- **v${r.version} \`${r.name}\`** [axis: \`${r.axis}\`, Δ ${r.delta_vs_h0.toFixed(2)}]: ${r.hypothesis || "(regression recorded)"}`,
      );
    }
  }
  if (priorAttr.length > 0) {
    const validRates = priorAttr.filter((a) => typeof a.hit_rate === "number").map((a) => a.hit_rate);
    const meanHit = validRates.length ? roundTo((100 * validRates.reduce((a, b) => a + b, 0)) / validRates.length, 1) : null;
    mdLines.push("", `## Prior Attribution Calibration`, "", `- Recorded attributions: ${priorAttr.length}, mean prediction hit rate: ${meanHit !== null ? `${meanHit}%` : "n/a"}.`);
  }

  fs.mkdirSync(outDir, { recursive: true });
  const mdPath = path.join(outDir, "warm_start_context.md");
  fs.writeFileSync(mdPath, `${mdLines.join("\n")}\n`, "utf8");
  const metaOut = {
    source_dir: priorDir,
    source_experiment_id: priorMeta.experiment_id ?? path.basename(priorDir),
    created_at_utc: utcNow(),
    pareto_transferred: paretoDetails.length,
    regressions_noted: regressions.length,
  };
  writeJsonAtomic(path.join(outDir, "warm_start_meta.json"), metaOut);
  console.log(JSON.stringify({ ok: true, warm_start_md: mdPath, ...metaOut }, null, 2));
}

function readHarborJson(file, fallback = null) {
  try {
    return readJson(file, fallback);
  } catch (err) {
    // A live job or session may not have finished writing its JSON yet.
    if (err instanceof SyntaxError) return fallback;
    throw err;
  }
}

function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function mean(vals) {
  return vals.reduce((sum, v) => sum + v, 0) / vals.length;
}

function sampleStd(vals) {
  if (vals.length <= 1) return 0;
  const avg = mean(vals);
  return Math.sqrt(vals.reduce((sum, v) => sum + (v - avg) ** 2, 0) / (vals.length - 1));
}

function elapsedMs(start, end) {
  if (!start || !end) return null;
  const ms = Date.parse(end) - Date.parse(start);
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

function scanHarborJobMetrics(jobDir) {
  if (!jobDir || !fs.existsSync(jobDir)) return null;
  const byTask = new Map();
  let hasCost = false;
  for (const entry of fs.readdirSync(jobDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const trialDir = path.join(jobDir, entry.name);
    const tr = readHarborJson(path.join(trialDir, "result.json"), null);
    if (!tr) continue;
    const taskName = String(tr.task_name ?? entry.name.split("__")[0] ?? entry.name).split("/").pop();
    let reward = tr.verifier_result?.rewards?.reward;
    if (typeof reward !== "number") {
      const file = path.join(trialDir, "verifier", "reward.txt");
      reward = fs.existsSync(file) ? parseFloat(fs.readFileSync(file, "utf8")) : 0;
    }
    reward = finiteNumber(reward);
    const ar = tr.agent_result ?? {};
    if (Number.isFinite(ar.cost_usd)) hasCost = true;
    const trials = byTask.get(taskName) ?? [];
    trials.push({
      score: reward <= 1 ? reward * 100 : reward,
      cost: finiteNumber(ar.cost_usd),
      n_input_tokens: finiteNumber(ar.n_input_tokens),
      n_cache_tokens: finiteNumber(ar.n_cache_tokens),
      n_output_tokens: finiteNumber(ar.n_output_tokens),
      duration_ms: elapsedMs(tr.agent_execution?.started_at, tr.agent_execution?.finished_at)
        ?? elapsedMs(tr.started_at, tr.finished_at) ?? 0,
      time: tr.finished_at ?? tr.started_at ?? utcNow(),
      error: Boolean(tr.exception_info),
      error_reason: tr.exception_info?.exception_type ?? "",
    });
    byTask.set(taskName, trials);
  }
  if (!byTask.size) return null;

  // One case represents the mean of its repeated trials. Keep failures even if a retry succeeded.
  const normalizedCases = Object.fromEntries([...byTask.keys()].sort().map((cid) => {
    const rows = byTask.get(cid);
    return [cid, {
      mean_score: roundTo(mean(rows.map((r) => r.score)), 4),
      n_trials: rows.length,
      errors: rows.filter((r) => r.error).length,
      cost: mean(rows.map((r) => r.cost)),
      duration_ms: Math.round(mean(rows.map((r) => r.duration_ms))),
      n_input_tokens: Math.round(mean(rows.map((r) => r.n_input_tokens))),
      n_cache_tokens: Math.round(mean(rows.map((r) => r.n_cache_tokens))),
      n_output_tokens: Math.round(mean(rows.map((r) => r.n_output_tokens))),
      error_reason: rows.find((r) => r.error_reason)?.error_reason ?? "",
      time: rows.reduce((latest, r) => Date.parse(r.time) > Date.parse(latest.time) ? r : latest).time,
    }];
  }));

  const trials = [...byTask.values()].flat();
  const costs = trials.map((r) => r.cost);
  const inputs = trials.map((r) => r.n_input_tokens);
  const caches = trials.map((r) => r.n_cache_tokens);
  const outputs = trials.map((r) => r.n_output_tokens);
  const contexts = trials.map((r) => r.n_input_tokens + r.n_cache_tokens).filter((n) => n > 0);
  const durations = trials.map((r) => r.duration_ms);
  return {
    score: roundTo(mean(Object.values(normalizedCases).map((c) => c.mean_score)), 4),
    score_std: sampleStd(trials.map((r) => r.score)),
    total_trials: trials.length,
    passed_trials: trials.filter((r) => r.score >= 100).length,
    error_count: trials.filter((r) => r.error).length,
    total_cost: hasCost ? costs.reduce((sum, cost) => sum + cost, 0) : null,
    mean_cost: hasCost ? mean(costs) : null,
    cost_std: sampleStd(costs),
    mean_context_tokens: contexts.length ? Math.round(mean(contexts)) : null,
    mean_input_tokens: mean(inputs),
    n_input_tokens_std: sampleStd(inputs),
    mean_cache_tokens: mean(caches),
    n_cache_tokens_std: sampleStd(caches),
    mean_output_tokens: mean(outputs),
    n_output_tokens_std: sampleStd(outputs),
    mean_duration_ms: mean(durations),
    duration_ms_std: sampleStd(durations),
    cases: normalizedCases,
  };
}

function harborScoreFields(row, jm) {
  const rollout = (row.rollout_metrics ?? {});
  const perTaskCases = () => Object.fromEntries(
    Object.entries(row.per_task ?? {}).flatMap(([task, val]) =>
      typeof val === "number" && Number.isFinite(val)
        ? [[task.split("/").pop(), { mean_score: val <= 1 ? val * 100 : val }]]
        : []),
  );
  return {
    cases: jm?.cases ?? row.cases ?? perTaskCases(),
    disk_score: jm?.score ?? null,
    score_std: jm?.score_std ?? row.score_std ?? null,
    total_trials: jm?.total_trials ?? row.n_trials ?? rollout.n_trials ?? null,
    passed_trials: jm?.passed_trials ?? null,
    error_count: jm?.error_count ?? null,
    total_cost: jm?.total_cost ?? rollout.total_cost_usd ?? null,
    mean_cost: row.mean_cost ?? jm?.mean_cost ?? rollout.mean_cost_usd ?? null,
    cost_std: jm?.cost_std ?? row.cost_std ?? null,
    mean_turns: rollout.mean_turns ?? null,
    mean_context_tokens: row.mean_context_tokens ?? jm?.mean_context_tokens ?? null,
    mean_input_tokens: jm?.mean_input_tokens ?? row.mean_input_tokens ?? null,
    n_input_tokens_std: jm?.n_input_tokens_std ?? row.n_input_tokens_std ?? null,
    mean_cache_tokens: jm?.mean_cache_tokens ?? row.mean_cache_tokens ?? null,
    n_cache_tokens_std: jm?.n_cache_tokens_std ?? row.n_cache_tokens_std ?? null,
    mean_output_tokens: jm?.mean_output_tokens ?? row.mean_output_tokens ?? null,
    n_output_tokens_std: jm?.n_output_tokens_std ?? row.n_output_tokens_std ?? null,
    mean_duration_ms: row.mean_duration_ms ?? jm?.mean_duration_ms ?? null,
    duration_ms_std: jm?.duration_ms_std ?? row.duration_ms_std ?? null,
    import_path: row.import_path ?? null,
  };
}

function harborAgentFiles(importPath, candName) {
  const mod = typeof importPath === "string" && /^agents\.([A-Za-z_][\w]*):[A-Za-z_]\w*$/.exec(importPath);
  return [...(mod ? [`${mod[1]}.py`] : []), `${candName}.py`, `${candName.replace(/-/g, "_")}.py`]
    .filter((file) => path.basename(file) === file);
}

/**
 * Sync a Harbor / Stanford TB2 meta_harness.py run (`logs/<run>/` + optional `jobs/<run>/` + `agents/`)
 * into a standard Meta-Harness OUT/ directory so both CLI tools and Meta-Harness Explorer can visualize it.
 */
async function cmdSyncHarbor(flags) {
  const outDir = path.resolve(flags.out);
  const logsDir = flags["logs-dir"] ? path.resolve(flags["logs-dir"]) : null;
  const jobsDir = flags["jobs-dir"] ? path.resolve(flags["jobs-dir"]) : null;
  const agentsDir = flags["agents-dir"] ? path.resolve(flags["agents-dir"]) : null;

  if (!logsDir && !jobsDir) {
    throw new Error("sync-harbor requires --logs-dir and/or --jobs-dir");
  }

  fs.mkdirSync(path.join(outDir, "candidates"), { recursive: true });
  fs.mkdirSync(path.join(outDir, "proposals"), { recursive: true });
  fs.mkdirSync(path.join(outDir, "versions"), { recursive: true });

  const rawSummary = logsDir ? readJsonl(path.join(logsDir, "evolution_summary.jsonl")) : [];
  const rawFrontier = logsDir ? readJson(path.join(logsDir, "frontier_val.json"), {}) : {};

  // Build ordered list of candidate entries from evolution_summary or jobs directories
  const jobDirs = new Map();
  if (jobsDir && fs.existsSync(jobsDir)) {
    for (const entry of fs.readdirSync(jobsDir, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.name.startsWith("smoke-")) jobDirs.set(entry.name, path.join(jobsDir, entry.name));
    }
  }

  const syncedSummary = [];
  let nextVersion = 0;

  if (rawSummary.length > 0) {
    for (const row of rawSummary) {
      const candName = String(row.name ?? row.agent ?? row.candidate ?? `cand_${nextVersion}`);
      const iteration = Number(row.iteration ?? 0);
      const isRejected =
        (typeof row.outcome === "string" && row.outcome.startsWith("rejected")) ||
        (row.avg_pass_rate === null && row.score === null);
      if (isRejected) {
        syncedSummary.push({
          iteration,
          version: null,
          name: candName,
          axis: row.axis ?? "source",
          score: null,
          outcome: row.outcome ?? "rejected",
          hypothesis: row.hypothesis ?? "",
          ts_utc: row.ts_utc ?? utcNow(),
        });
        continue;
      }

      const ver = Number.isInteger(row.version) ? row.version : nextVersion++;
      nextVersion = Math.max(nextVersion, ver + 1);

      // Find matching Harbor job folder if available
      const matchedJobDir =
        (row.job_name && jobDirs.get(row.job_name)) ||
        jobDirs.get(`evolve-${candName}-t1`) ||
        jobDirs.get(`${candName}-t1`) ||
        jobDirs.get(candName) ||
        [...jobDirs.entries()].find(([k]) => k.includes(candName))?.[1] ||
        null;
      const jobMetrics = scanHarborJobMetrics(matchedJobDir);

      const rawScore =
        typeof row.score === "number"
          ? row.score
          : typeof row.avg_pass_rate === "number"
            ? row.avg_pass_rate <= 1
              ? row.avg_pass_rate * 100
              : row.avg_pass_rate
            : jobMetrics?.score ?? 0;

      const vDir = path.join(outDir, "candidates", `v${ver}`);
      fs.mkdirSync(vDir, { recursive: true });

      let harnessRel = null;
      let harnessSha = row.harness_sha256 ?? null;
      if (agentsDir) {
        for (const candidateFile of harborAgentFiles(row.import_path, candName)) {
          const p = path.join(agentsDir, candidateFile);
          if (fs.existsSync(p) && fs.statSync(p).isFile()) {
            const info = copyHarnessArtifact(p, vDir);
            harnessRel = info.rel;
            harnessSha = info.sha256;
            break;
          }
        }
      }

      const scoreObj = {
        version: ver,
        name: candName,
        iteration,
        based_on: Array.isArray(row.based_on) ? row.based_on : row.parent ? [String(row.parent)] : [],
        axis: row.axis ?? (iteration === 0 ? "baseline" : "source"),
        score: roundTo(rawScore, 4),
        ...harborScoreFields(row, jobMetrics),
        hypothesis: row.hypothesis ?? row.summary ?? "",
        changes: row.changes ?? "",
        harness_artifact: harnessRel,
        harness_sha256: harnessSha,
        archived_at_utc: row.ts_utc ?? utcNow(),
      };
      writeJsonAtomic(path.join(vDir, "score.json"), scoreObj);

      syncedSummary.push({
        iteration,
        version: ver,
        name: candName,
        axis: scoreObj.axis,
        score: scoreObj.score,
        mean_context_tokens: scoreObj.mean_context_tokens,
        mean_cost: scoreObj.mean_cost,
        total_cost: scoreObj.total_cost,
        mean_turns: scoreObj.mean_turns,
        error_count: scoreObj.error_count,
        delta_vs_best: row.delta_vs_best ?? null,
        harness_sha256: harnessSha,
        hypothesis: scoreObj.hypothesis,
        outcome: row.outcome ?? `synced: ${scoreObj.score.toFixed(2)}`,
        ts_utc: scoreObj.archived_at_utc,
      });
    }
  } else if (jobDirs.size > 0) {
    // Fallback when evolution_summary.jsonl does not yet have entries (e.g., Phase 0 baseline in progress)
    let idx = 0;
    for (const [jName, jPath] of [...jobDirs.entries()].sort()) {
      const jm = scanHarborJobMetrics(jPath);
      if (!jm) continue;
      const vDir = path.join(outDir, "candidates", `v${idx}`);
      fs.mkdirSync(vDir, { recursive: true });
      const scoreObj = {
        version: idx,
        name: jName,
        iteration: idx,
        based_on: [],
        axis: idx === 0 ? "baseline" : "source",
        score: jm.score,
        ...harborScoreFields({}, jm),
        hypothesis: idx === 0 ? "Harbor baseline job (live sync)" : "Harbor job (live sync)",
        changes: "",
        harness_artifact: null,
        harness_sha256: null,
        archived_at_utc: utcNow(),
      };
      writeJsonAtomic(path.join(vDir, "score.json"), scoreObj);
      syncedSummary.push({
        iteration: idx,
        version: idx,
        name: jName,
        axis: scoreObj.axis,
        score: jm.score,
        mean_context_tokens: jm.mean_context_tokens,
        mean_cost: jm.mean_cost,
        total_cost: scoreObj.total_cost,
        mean_turns: scoreObj.mean_turns,
        error_count: scoreObj.error_count,
        outcome: `synced-live (${jm.passed_trials}/${jm.total_trials} trials)`,
        hypothesis: scoreObj.hypothesis,
        ts_utc: scoreObj.archived_at_utc,
      });
      idx++;
    }
  }

  fs.writeFileSync(
    path.join(outDir, "evolution_summary.jsonl"),
    syncedSummary.map((r) => JSON.stringify(r)).join("\n") + (syncedSummary.length ? "\n" : ""),
    "utf8",
  );

  await importHarborSessions(outDir, logsDir, rawSummary);
  const all = loadAllCandidates(outDir);
  const frontier = computeParetoFrontier(all);
  if (rawFrontier && typeof rawFrontier === "object" && Object.keys(frontier.cases).length === 0 && rawFrontier.cases) {
    frontier.cases = rawFrontier.cases;
  }
  writeJsonAtomic(path.join(outDir, "frontier_val.json"), frontier);

  const meta = {
    experiment_id: flags["experiment-id"] ?? path.basename(outDir),
    created_at_utc: utcNow(),
    synced_at_utc: utcNow(),
    benchmark_id: flags.benchmark ?? "terminal-bench-2",
    harness_mode: "source",
    profile: "paper",
    source_logs_dir: logsDir,
    source_jobs_dir: jobsDir,
  };
  writeJsonAtomic(path.join(outDir, "meta.json"), meta);

  console.log(
    JSON.stringify(
      {
        ok: true,
        out: outDir,
        synced_candidates: all.length,
        synced_events: syncedSummary.length,
        best: frontier._best_overall,
      },
      null,
      2,
    ),
  );
}

function accessStats(rows) {
  const byIter = new Map();
  const categories = { harness_source: 0, execution_traces: 0, score_summaries: 0, other: 0 };
  const versionsTouched = new Set();
  let denied = 0;
  let bashTraceCalls = 0;
  for (const r of rows) {
    if (r.decision === "deny") {
      denied++;
      continue;
    }
    const key = r.iteration != null ? `iter:${r.iteration}` : `session:${r.session_id ?? "unknown"}`;
    const target = String(r.target_path ?? r.path ?? "");
    const paths = byIter.get(key) ?? new Set();
    paths.add(target);
    byIter.set(key, paths);
    const cat = typeof r.category === "string" && Object.hasOwn(categories, r.category)
      ? r.category : "other";
    categories[cat] += typeof r.read_count === "number" && r.read_count > 0 ? r.read_count : 1;
    for (const m of target.matchAll(/\b(?:candidates\/(v\d+)\/|agents\/([A-Za-z0-9_-]+)\.py\b)/g)) {
      versionsTouched.add(m[1] ?? m[2]);
    }
    if (r.tool_name === "Bash" && cat === "execution_traces") bashTraceCalls++;
  }

  const counts = [...byIter.values()].map((paths) => paths.size).sort((a, b) => a - b);
  const mid = Math.floor(counts.length / 2);
  const median = counts.length ? (counts[mid] + counts[Math.floor((counts.length - 1) / 2)]) / 2 : 0;
  const total = Object.values(categories).reduce((a, b) => a + b, 0);
  const breakdown = Object.fromEntries(Object.entries(categories).map(([cat, count]) =>
    [cat, { count, pct: total ? roundTo(100 * count / total, 1) : 0 }]));
  return {
    iterations_observed: counts.length,
    total_reads: total,
    denied_leakage_attempts: denied,
    files_read_per_iteration_median: median,
    files_read_per_iteration_range: [counts[0] ?? 0, counts.at(-1) ?? 0],
    distinct_prior_versions_inspected: versionsTouched.size,
    breakdown,
    bash_trace_analysis_calls: bashTraceCalls,
  };
}

function inspectionCategory(target) {
  if (/\b(?:agents|prompt-templates)(?:\/|$)/i.test(target)) return "harness_source";
  if (/\bjobs(?:\/|$)|trajectory|result\.json|pane/i.test(target)) return "execution_traces";
  if (/evolution_summary|frontier_val|pending_eval|score\.json/i.test(target)) return "score_summaries";
  return "other";
}

function inspectionTarget(tool, input) {
  switch (tool) {
    case "Read": return input.file_path;
    case "Grep":
    case "Glob": {
      const glob = tool === "Glob" ? input.pattern : input.glob;
      return input.path && glob ? path.join(input.path, glob) : input.path || glob || input.pattern;
    }
    case "Bash":
      return /\b(?:jobs|logs|agents|prompt-templates)\/|trajectory\.json|result\.json|evolution_summary|frontier_val/i.test(input.command ?? "")
        ? input.command : null;
    default: return null;
  }
}

async function importHarborSessions(outDir, logsDir, rawSummary) {
  const root = logsDir && path.join(logsDir, "claude_sessions");
  if (!root || !fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) return;
  const maxIter = rawSummary.length
    ? rawSummary.reduce((max, row) => Math.max(max, Number(row.iteration) || 0), 0) : Infinity;
  const rows = [];
  let cost = 0;
  let duration = 0;
  const sessions = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  for (const session of sessions) {
    const match = /_iter(\d+)$/.exec(session);
    if (!match || Number(match[1]) > maxIter) continue;
    const iteration = Number(match[1]);
    const dir = path.join(root, session);
    const meta = readHarborJson(path.join(dir, "meta.json"), {}) ?? {};
    cost += finiteNumber(meta.cost_usd);
    duration += finiteNumber(meta.duration_seconds);
    const record = (tool, target, ev, reads = 1) => {
      if (tool !== "Bash" && meta.cwd && target.startsWith(meta.cwd + path.sep)) {
        target = path.relative(meta.cwd, target);
      }
      rows.push({
        ts_utc: ev?.timestamp ?? meta.timestamp ?? null,
        iteration,
        session_id: meta.session_id ?? session,
        parent_tool_use_id: ev?.parent_tool_use_id ?? null,
        tool_name: tool,
        decision: "allow",
        target_path: target,
        category: inspectionCategory(target),
        ...(reads > 1 ? { read_count: reads } : {}),
      });
    };

    const events = path.join(dir, "events.jsonl");
    if (fs.existsSync(events)) {
      // Tool results can be very large; retain only inspections, never the whole event stream.
      const lines = createInterface({ input: fs.createReadStream(events), crlfDelay: Infinity });
      for await (const line of lines) {
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        if (!Array.isArray(ev?.message?.content)) continue;
        for (const block of ev.message.content) {
          if (block?.type !== "tool_use" || !block.name || !block.input) continue;
          const target = inspectionTarget(block.name, block.input);
          if (typeof target === "string" && target) record(block.name, target, ev);
        }
      }
    } else if (Array.isArray(meta.files_read)) {
      for (const file of meta.files_read) if (typeof file === "string" && file) record("Read", file);
    } else {
      for (const [file, info] of Object.entries(meta.files_read ?? {})) {
        const reads = info?.reads ?? 1;
        if (Number.isSafeInteger(reads) && reads > 0) record("Read", file, undefined, reads);
      }
    }
  }

  fs.writeFileSync(path.join(outDir, "proposer_access_log.jsonl"), rows.map((r) => JSON.stringify(r) + "\n").join(""), "utf8");
  writeJsonAtomic(path.join(outDir, "proposer_access_stats.json"), {
    ...accessStats(rows),
    proposer_total_cost_usd: roundTo(cost, 8),
    proposer_total_duration_sec: roundTo(duration, 2),
  });
}

function cmdAuditAccess(flags) {
  const outDir = path.resolve(flags.out);
  const statsPath = path.join(outDir, "proposer_access_stats.json");
  const report = accessStats(readJsonl(path.join(outDir, "proposer_access_log.jsonl")));
  // Session-level totals cannot be reconstructed from individual file reads.
  const previous = readJson(statsPath, {});
  for (const key of ["proposer_total_cost_usd", "proposer_total_duration_sec"]) {
    if (Number.isFinite(previous?.[key])) report[key] = previous[key];
  }
  writeJsonAtomic(statsPath, report);

  if (flags.format === "md") {
    console.log(
      [
        "## Proposer Filesystem Access Telemetry (Paper Table 8)",
        `- **Iterations Observed**: ${report.iterations_observed}`,
        `- **Files Read / Iteration (Median [Range])**: ${report.files_read_per_iteration_median} [${report.files_read_per_iteration_range.join("–")}]`,
        `- **Distinct Prior Versions Inspected**: ${report.distinct_prior_versions_inspected}`,
        `- **Blocked Leakage Attempts**: ${report.denied_leakage_attempts}`,
        `- **Breakdown**: Harness Source ${report.breakdown.harness_source.pct}% · Execution Traces ${report.breakdown.execution_traces.pct}% · Score Summaries ${report.breakdown.score_summaries.pct}% · Other ${report.breakdown.other.pct}%`,
      ].join("\n"),
    );
    return;
  }
  console.log(JSON.stringify(report, null, 2));
}

// Keep identifiers, ISO timestamps and free text strings even with YAML 1.1 readers.
function yamlText(value) {
  const text = String(value ?? "");
  return /^[A-Za-z_][A-Za-z0-9_./-]*$/.test(text) && !/^(?:y|n|yes|no|on|off|true|false|null)$/i.test(text)
    ? text : JSON.stringify(text);
}

function writeRfcMetadata(expDir, expId, opts, meta) {
  const archivedBench = String(meta.benchmark_id ?? "").trim();
  const train = (opts.trainBenchmark ?? (archivedBench || "train")).trim();
  const hasTraining = train !== "" && train !== "none";
  const test = opts.testBenchmark?.trim() || String(meta.test_benchmark_id ?? "").trim()
    || (hasTraining ? opts.trainBenchmark?.trim() || archivedBench : archivedBench) || "test";
  const algorithm = opts.algorithm.trim();
  const references = (opts.reference ?? "https://arxiv.org/abs/2603.28052").split(",").map((s) => s.trim()).filter(Boolean);
  const lines = [
    `experiment_id: ${yamlText(expId)}`,
    "status: draft",
    `submit_time: ${yamlText(utcNow())}`,
    `harness_name: ${yamlText(opts.harnessName)}`,
    `harness_version: ${yamlText(opts.harnessVersion)}`,
    `model_name: ${yamlText(opts.model)}`,
    `model_provider: ${yamlText(opts.provider)}`,
    `thinking_level: ${yamlText(opts.thinking)}`,
    ...(algorithm && algorithm !== "none" ? [`algorithm: ${yamlText(algorithm)}`] : []),
    ...(hasTraining ? ["training_data:", `  - ${yamlText(train)}`] : []),
    "test_data:",
    `  - ${yamlText(test)}`,
    ...(references.length ? ["references:", ...references.map((url) => `  - ${yamlText(url)}`)] : []),
    "author:",
    `  name: ${yamlText(opts.author)}`,
    ...(opts.authorHomepage?.trim() ? [`  homepage: ${yamlText(opts.authorHomepage.trim())}`] : []),
  ];
  fs.mkdirSync(expDir, { recursive: true });
  fs.writeFileSync(path.join(expDir, "meta_info.yaml"), lines.join("\n") + "\n", "utf8");
  return { train: hasTraining ? train : archivedBench || test, test };
}

function rfcTime(value, fallback) {
  const ms = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z") : fallback;
}

function writeRfcPhase(phaseDir, cand, benchmark, fallbackName) {
  fs.mkdirSync(phaseDir, { recursive: true });
  const time = rfcTime(cand.time ?? cand.archived_at_utc ?? cand.ts_utc, utcNow());
  const tasks = [];
  const totals = { cost: 0, duration_ms: 0, n_input_tokens: 0, n_cache_tokens: 0, n_output_tokens: 0 };
  const cases = (cand.cases ?? {});
  for (const task of Object.keys(cases).sort()) {
    const value = cases[task];
    const info = typeof value === "number" ? { mean_score: value } : value ?? {};
    tasks.push(
      "- source:",
      `    - benchmark_id: ${yamlText(benchmark)}`,
      `      task_id: ${yamlText(task)}`,
      `  time: ${yamlText(rfcTime(info.time, time))}`,
      `  score: ${finiteNumber(info.mean_score ?? info.score)}`,
    );
    for (const key of Object.keys(totals)) {
      const n = finiteNumber(info[key]);
      tasks.push(`  ${key}: ${n}`);
      totals[key] += n;
    }
    tasks.push(`  error_reason: ${yamlText(info.error_reason ?? "")}`);
  }
  fs.writeFileSync(path.join(phaseDir, "attempt-1.yaml"), (tasks.length ? tasks.join("\n") : "[]") + "\n", "utf8");

  const stats = {
    score_mean: cand.score, score_std: cand.score_std,
    cost_mean: cand.mean_cost, cost_std: cand.cost_std,
    duration_ms_mean: cand.mean_duration_ms, duration_ms_std: cand.duration_ms_std,
    n_input_tokens_mean: cand.mean_input_tokens, n_input_tokens_std: cand.n_input_tokens_std,
    n_cache_tokens_mean: cand.mean_cache_tokens, n_cache_tokens_std: cand.n_cache_tokens_std,
    n_output_tokens_mean: cand.mean_output_tokens, n_output_tokens_std: cand.n_output_tokens_std,
    // RFC phase totals describe the single attempt file exported above.
    n_attempt: 1, ...totals,
  };
  const summary = [
    `time: ${yamlText(time)}`,
    `summary: ${yamlText(cand.hypothesis || cand.name || fallbackName)}`,
    ...Object.entries(stats).map(([key, value]) => `${key}: ${finiteNumber(value)}`),
  ];
  fs.writeFileSync(path.join(phaseDir, "summary.yaml"), summary.join("\n") + "\n", "utf8");
}

function cmdExportRfc0002(flags) {
  const outDir = path.resolve(flags.out);
  const destRoot = path.resolve(flags.dest);
  const leaderboard = String(flags.leaderboard || "custom-leaderboard");
  const expId = String(flags["experiment-id"] || path.basename(outDir));
  const all = loadAllCandidates(outDir);
  if (all.length === 0) throw new Error(`No archived candidates under ${outDir}/candidates`);
  const frontier = computeParetoFrontier(all);
  const bestVersion = frontier._best_overall?.version ?? all[0].version;
  const winner = all.find((c) => c.version === bestVersion) ?? all[all.length - 1];

  const expDir = path.join(destRoot, "experiments", leaderboard, expId);
  const benchmarks = writeRfcMetadata(expDir, expId, {
    harnessName: flags["harness-name"] ?? "PenguinHarness",
    harnessVersion: flags["harness-version"] ?? "0.2.21",
    model: flags.model ?? "unknown",
    provider: flags.provider ?? "unknown",
    thinking: flags.thinking ?? "medium",
    algorithm: flags.algorithm ?? "meta-harness-rsi-toolkit",
    trainBenchmark: flags["train-benchmark"],
    testBenchmark: flags["test-benchmark"],
    author: flags.author ?? "fanggejiaba",
    authorHomepage: flags["author-homepage"],
    reference: flags.reference,
  }, readJson(path.join(outDir, "meta.json"), {}));
  all.forEach((cand, idx) => writeRfcPhase(path.join(expDir, `train-${idx + 1}`), cand, benchmarks.train, cand.name));
  const finalized = readJson(path.join(outDir, "finalized.json"));
  writeRfcPhase(path.join(expDir, "test"), finalized?.winner_test ?? winner, benchmarks.test, winner.name);

  console.log(JSON.stringify({ ok: true, exported_dir: expDir, train_phases: all.length, winner_version: winner.version }, null, 2));
}

function main() {
  const [sub, ...rest] = process.argv.slice(2);
  const { flags } = parseArgs(rest);
  switch (sub) {
    case "init":
      return cmdInit(flags);
    case "archive":
      return cmdArchive(flags);
    case "frontier":
      return cmdFrontier(flags);
    case "top-k":
      return cmdTopK(flags);
    case "diff":
      return cmdDiff(flags);
    case "attribute":
      return cmdAttribute(flags);
    case "warm-start":
      return cmdWarmStart(flags);
    case "sync-harbor":
      return cmdSyncHarbor(flags);
    case "audit-access":
      return cmdAuditAccess(flags);
    case "export-rfc0002":
      return cmdExportRfc0002(flags);
    default:
      console.error(
        "Usage: node mh-db.mjs <init|archive|frontier|top-k|diff|attribute|warm-start|sync-harbor|audit-access|export-rfc0002> --out <OUT_DIR> [flags]",
      );
      process.exit(1);
  }
}

await main();
