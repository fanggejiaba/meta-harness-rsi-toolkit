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
  yamlScalar,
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

function scanHarborJobMetrics(jobDir) {
  if (!jobDir || !fs.existsSync(jobDir)) return null;
  const cases = {};
  let totalCtxTokens = 0;
  let ctxCount = 0;
  let totalCost = 0;
  let costCount = 0;
  let totalDurationMs = 0;
  let durCount = 0;
  let totalTrials = 0;
  let passedTrials = 0;

  for (const entry of fs.readdirSync(jobDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const trPath = path.join(jobDir, entry.name, "result.json");
    const tr = readJson(trPath);
    if (!tr) continue;

    const taskName = String(tr.task_name ?? entry.name.split("__")[0] ?? entry.name);
    const rewards = tr.verifier_result?.rewards ?? {};
    const rewardVal = typeof rewards.reward === "number" ? rewards.reward : tr.exception_info ? 0 : 0;
    const scorePct = rewardVal <= 1 ? rewardVal * 100 : rewardVal;

    totalTrials++;
    if (scorePct >= 100 || rewardVal >= 1) passedTrials++;

    if (!cases[taskName]) cases[taskName] = { scores: [], errors: 0 };
    cases[taskName].scores.push(scorePct);
    if (tr.exception_info) cases[taskName].errors++;

    const ar = tr.agent_result ?? {};
    const inTok = Number(ar.n_input_tokens ?? 0);
    const cacheTok = Number(ar.n_cache_tokens ?? 0);
    if (inTok + cacheTok > 0) {
      totalCtxTokens += inTok + cacheTok;
      ctxCount++;
    }
    if (typeof ar.cost_usd === "number" && Number.isFinite(ar.cost_usd)) {
      totalCost += ar.cost_usd;
      costCount++;
    }
    if (tr.started_at && tr.finished_at) {
      const ms = Date.parse(tr.finished_at) - Date.parse(tr.started_at);
      if (Number.isFinite(ms) && ms >= 0) {
        totalDurationMs += ms;
        durCount++;
      }
    }
  }

  if (totalTrials === 0) return null;
  const normalizedCases = {};
  let sumCaseMean = 0;
  for (const [cid, data] of Object.entries(cases).sort()) {
    const mean = data.scores.reduce((a, b) => a + b, 0) / data.scores.length;
    normalizedCases[cid] = {
      mean_score: roundTo(mean, 4),
      n_trials: data.scores.length,
      errors: data.errors,
    };
    sumCaseMean += mean;
  }
  const caseCount = Object.keys(normalizedCases).length;
  return {
    score: caseCount > 0 ? roundTo(sumCaseMean / caseCount, 4) : 0,
    total_trials: totalTrials,
    passed_trials: passedTrials,
    mean_context_tokens: ctxCount > 0 ? Math.round(totalCtxTokens / ctxCount) : null,
    mean_cost: costCount > 0 ? roundTo(totalCost / costCount, 4) : null,
    mean_duration_ms: durCount > 0 ? Math.round(totalDurationMs / durCount) : null,
    cases: normalizedCases,
  };
}

/**
 * Sync a Harbor / Stanford TB2 meta_harness.py run (`logs/<run>/` + optional `jobs/<run>/` + `agents/`)
 * into a standard Meta-Harness OUT/ directory so both CLI tools and Meta-Harness Explorer can visualize it.
 */
function cmdSyncHarbor(flags) {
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
      if (entry.isDirectory()) jobDirs.set(entry.name, path.join(jobsDir, entry.name));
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
        for (const candidateFile of [`${candName}.py`, `${candName.replace(/-/g, "_")}.py`]) {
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
        mean_context_tokens: row.mean_context_tokens ?? jobMetrics?.mean_context_tokens ?? null,
        mean_cost: row.mean_cost ?? jobMetrics?.mean_cost ?? null,
        mean_duration_ms: row.mean_duration_ms ?? jobMetrics?.mean_duration_ms ?? null,
        total_trials: jobMetrics?.total_trials ?? row.n_trials ?? null,
        passed_trials: jobMetrics?.passed_trials ?? null,
        cases: jobMetrics?.cases ?? row.cases ?? {},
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
        mean_context_tokens: jm.mean_context_tokens,
        mean_cost: jm.mean_cost,
        mean_duration_ms: jm.mean_duration_ms,
        total_trials: jm.total_trials,
        passed_trials: jm.passed_trials,
        cases: jm.cases,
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

function cmdAuditAccess(flags) {
  const outDir = path.resolve(flags.out);
  const logRows = readJsonl(path.join(outDir, "proposer_access_log.jsonl"));

  const byIter = new Map();
  const categories = { harness_source: 0, execution_traces: 0, score_summaries: 0, other: 0 };
  const versionsTouched = new Set();

  for (const r of logRows) {
    if (r.decision === "deny") continue;
    const key = r.iteration !== undefined && r.iteration !== null ? `iter:${r.iteration}` : `session:${r.session_id ?? "unknown"}`;
    if (!byIter.has(key)) byIter.set(key, new Set());
    byIter.get(key).add(r.target_path ?? r.path ?? "");
    const cat = categories[r.category] !== undefined ? r.category : "other";
    categories[cat]++;
    const vm = String(r.target_path ?? r.path ?? "").match(/candidates\/(v\d+)\//);
    if (vm) versionsTouched.add(vm[1]);
  }

  const counts = [...byIter.values()].map((s) => s.size).sort((a, b) => a - b);
  const median =
    counts.length === 0
      ? 0
      : counts.length % 2 === 1
        ? counts[(counts.length - 1) / 2]
        : (counts[counts.length / 2 - 1] + counts[counts.length / 2]) / 2;
  const totalReads = Object.values(categories).reduce((a, b) => a + b, 0);
  const pct = (n) => (totalReads > 0 ? roundTo((100 * n) / totalReads, 1) : 0);

  const report = {
    iterations_observed: counts.length,
    total_reads: totalReads,
    denied_leakage_attempts: logRows.filter((r) => r.decision === "deny").length,
    files_read_per_iteration_median: median,
    files_read_per_iteration_range: counts.length ? [counts[0], counts[counts.length - 1]] : [0, 0],
    distinct_prior_versions_inspected: versionsTouched.size,
    breakdown: {
      harness_source: { count: categories.harness_source, pct: pct(categories.harness_source) },
      execution_traces: { count: categories.execution_traces, pct: pct(categories.execution_traces) },
      score_summaries: { count: categories.score_summaries, pct: pct(categories.score_summaries) },
      other: { count: categories.other, pct: pct(categories.other) },
    },
  };
  writeJsonAtomic(path.join(outDir, "proposer_access_stats.json"), report);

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
  fs.mkdirSync(expDir, { recursive: true });

  const metaLines = [
    `experiment_id: ${yamlScalar(expId)}`,
    `status: draft`,
    `submit_time: ${yamlScalar(utcNow())}`,
    `harness_name: ${yamlScalar(flags["harness-name"] ?? "PenguinHarness")}`,
    `harness_version: ${yamlScalar(flags["harness-version"] ?? "0.2.21")}`,
    `model_name: ${yamlScalar(flags.model ?? "unknown")}`,
    `model_provider: ${yamlScalar(flags.provider ?? "unknown")}`,
    `thinking_level: ${yamlScalar(flags.thinking ?? "medium")}`,
    `algorithm: meta-harness-rsi-toolkit`,
    `training_data:`,
    `  - ${yamlScalar(flags["train-benchmark"] ?? "train")}`,
    `test_data:`,
    `  - ${yamlScalar(flags["test-benchmark"] ?? flags["train-benchmark"] ?? "test")}`,
    `references:`,
    `  - "https://arxiv.org/abs/2603.28052"`,
    `author:`,
    `  name: ${yamlScalar(flags.author ?? "fanggejiaba")}`,
  ];
  fs.writeFileSync(path.join(expDir, "meta_info.yaml"), `${metaLines.join("\n")}\n`, "utf8");

  function writePhase(phaseDir, cand) {
    fs.mkdirSync(phaseDir, { recursive: true });
    const summaryLines = [
      `version: ${cand.version}`,
      `candidate_name: ${yamlScalar(cand.name)}`,
      `score_mean: ${roundTo(cand.score, 4)}`,
      `mean_context_tokens: ${cand.mean_context_tokens ?? "null"}`,
      `cost_mean: ${cand.mean_cost ?? "null"}`,
      `duration_ms_mean: ${cand.mean_duration_ms ?? "null"}`,
    ];
    fs.writeFileSync(path.join(phaseDir, "summary.yaml"), `${summaryLines.join("\n")}\n`, "utf8");
    const taskLines = ["tasks:"];
    for (const [cid, info] of Object.entries(cand.cases ?? {}).sort()) {
      const sc = typeof info === "number" ? info : info?.mean_score ?? 0;
      taskLines.push(`  - task_id: ${yamlScalar(cid)}`);
      taskLines.push(`    score: ${roundTo(sc, 4)}`);
    }
    fs.writeFileSync(path.join(phaseDir, "attempt-1.yaml"), `${taskLines.join("\n")}\n`, "utf8");
  }

  all.forEach((cand, idx) => {
    writePhase(path.join(expDir, `train-${idx + 1}`), cand);
  });
  const finalized = readJson(path.join(outDir, "finalized.json"));
  const testCand = finalized?.winner_test ?? winner;
  writePhase(path.join(expDir, "test"), testCand);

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

main();
