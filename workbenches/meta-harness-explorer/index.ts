/**
 * Meta-Harness Evolution Explorer Workbench Handler (RFC-0003 / PRFC-0020, v0.3.0).
 *
 * Self-contained TypeScript module (Node built-ins only) compiled directly by the PenguinHarness host.
 * Provides:
 *   - GET  /meta                               -> host capabilities & project agents
 *   - GET  /experiments                        -> discovered & registered experiments
 *   - GET  /experiments/:id                    -> full experiment detail (Pareto, history, Table 8, attribution)
 *   - GET  /experiments/:id/diff               -> causal diff across single-file or Level 2 multi-file bundles
 *   - POST /experiments/register               -> register an existing OUT/ directory
 *   - POST /experiments/sync-harbor            -> materialize Stanford TB2 / Harbor jobs & logs into OUT/
 *   - POST /experiments/:id/export-rfc0002     -> export RFC-0002 leaderboard evaluation package
 *   - GET  /runs                               -> list & reconcile launched Meta-Harness Organizer runs
 *   - GET  /runs/:sessionId                    -> fetch single reconciled run status
 *   - POST /runs/launch                        -> launch Organizer via WorkbenchHost.createSession + subscribe + run
 */
import fs from "node:fs";
import path from "node:path";

interface WorkbenchRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: unknown;
}

interface WorkbenchResponse {
  status?: number;
  headers?: Record<string, string>;
  body?: unknown;
}

interface WorkbenchRecordLike {
  timestamp?: string;
  type?: string;
  origin?: string[];
  payload?: { type?: unknown; error_code?: unknown; [key: string]: unknown };
}

interface WorkbenchResultLike {
  status: "running" | "completed" | "failed";
  text: string;
  error: string | null;
}

interface WorkbenchHostLike {
  dataPaths(): { dataDir: string; cacheDir: string; stateDir: string };
  log?(line: string): void;
  listAgents?(): Array<{ agentId: string }>;
  createSession?(opts?: {
    agentId?: string;
    model?: { provider: string; modelId: string };
    approvalMode?: "allow-all" | "deny-all";
  }): Promise<{ sessionId: string }>;
  run?(sessionId: string, input: Array<{ text: string }>): Promise<{ sessionId: string; queued: boolean }>;
  sessionStatus?(sessionId: string): string;
  sessionResult?(sessionId: string): Promise<WorkbenchResultLike>;
  subscribe?(sessionId: string, listener: (record: WorkbenchRecordLike) => void): () => void;
}

interface RegisteredExperiment {
  id: string;
  dir: string;
  label?: string;
  registered_at_utc?: string;
}

interface LaunchedRun {
  sessionId: string;
  organizerAgentId: string | null;
  testAgentId: string;
  benchmarkId: string;
  testBenchmarkId: string | null;
  harnessMode: "state" | "source";
  profile: "paper" | "deep-evo";
  iterations: number;
  candidatesPerIteration: number;
  runs: number;
  warmStartFrom: string | null;
  model: { provider: string; modelId: string } | null;
  status: "running" | "completed" | "failed";
  stopped?: boolean;
  error: string | null;
  finalText: string | null;
  createdAt: string;
  updatedAt: string;
}

const STOP_CODES = new Set<unknown>(["user_abort", "backoff_interrupted", "compaction_interrupted"]);
const MAX_RUNS = 200;

function utcNow(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

function roundTo(num: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(num * factor) / factor;
}

function yamlScalar(val: unknown): string {
  if (val === null || val === undefined) return "null";
  if (typeof val === "boolean" || typeof val === "number") return String(val);
  const str = String(val);
  if (/^[A-Za-z0-9_./:@+-]+$/.test(str) && !/^(true|false|null|yes|no|on|off|~)$/i.test(str)) {
    return str;
  }
  return JSON.stringify(str);
}

function readJsonSafe<T>(filePath: string, fallback: T): T {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath: string, obj: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, filePath);
}

function readJsonlSafe(filePath: string): Array<Record<string, unknown>> {
  try {
    if (!fs.existsSync(filePath)) return [];
    const out: Array<Record<string, unknown>> = [];
    for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
      const s = line.trim();
      if (!s) continue;
      try {
        out.push(JSON.parse(s) as Record<string, unknown>);
      } catch {
        // skip malformed line
      }
    }
    return out;
  } catch {
    return [];
  }
}

function simpleLineDiff(oldText: string, newText: string): string {
  if (oldText === newText) return "";
  const a = oldText.split(/\r?\n/);
  const b = newText.split(/\r?\n/);
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const lines: string[] = [];
  const ctxStart = Math.max(0, pre - 2);
  for (let i = ctxStart; i < pre; i++) lines.push(` ${a[i]}`);
  for (let i = pre; i < a.length - suf; i++) lines.push(`-${a[i]}`);
  for (let j = pre; j < b.length - suf; j++) lines.push(`+${b[j]}`);
  const ctxEnd = Math.min(a.length, a.length - suf + 2);
  for (let i = a.length - suf; i < ctxEnd; i++) lines.push(` ${a[i]}`);
  return lines.join("\n");
}

function listBundleFiles(dirPath: string): Array<{ rel: string; abs: string }> {
  const out: Array<{ rel: string; abs: string }> = [];
  function walk(cur: string, rel: string) {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.name === "__pycache__" || entry.name === ".DS_Store" || entry.name === "node_modules") continue;
      const full = path.join(cur, entry.name);
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, nextRel);
      else if (entry.isFile()) out.push({ rel: nextRel, abs: full });
    }
  }
  walk(dirPath, "");
  return out;
}

function readCandidateHarness(candDir: string, scoreObj: Record<string, unknown>): string {
  const rel = typeof scoreObj.harness_artifact === "string" ? scoreObj.harness_artifact : null;
  if (rel) {
    const p = path.join(candDir, rel);
    if (fs.existsSync(p)) {
      const st = fs.statSync(p);
      if (st.isFile()) return fs.readFileSync(p, "utf8");
      if (st.isDirectory()) {
        const files = listBundleFiles(p);
        if (files.length === 1) return fs.readFileSync(files[0]!.abs, "utf8");
        return files.map((f) => `=== ${f.rel} ===\n${fs.readFileSync(f.abs, "utf8")}`).join("\n\n");
      }
    }
  }
  const bundleDir = path.join(candDir, "harness_bundle");
  if (fs.existsSync(bundleDir) && fs.statSync(bundleDir).isDirectory()) {
    const files = listBundleFiles(bundleDir);
    if (files.length === 1) return fs.readFileSync(files[0]!.abs, "utf8");
    return files.map((f) => `=== ${f.rel} ===\n${fs.readFileSync(f.abs, "utf8")}`).join("\n\n");
  }
  for (const name of ["harness.md", "harness.py", "harness.ts", "harness.js"]) {
    const p = path.join(candDir, name);
    if (fs.existsSync(p) && fs.statSync(p).isFile()) return fs.readFileSync(p, "utf8");
  }
  return "";
}

function loadExperimentRegistry(dataDir: string): RegisteredExperiment[] {
  const regPath = path.join(dataDir, "registry.json");
  const registered = readJsonSafe<RegisteredExperiment[]>(regPath, []);
  const discovered: RegisteredExperiment[] = [];
  const seen = new Set<string>();

  const localExpRoot = path.join(dataDir, "experiments");
  if (fs.existsSync(localExpRoot)) {
    for (const entry of fs.readdirSync(localExpRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(localExpRoot, entry.name);
      if (seen.has(entry.name)) continue;
      seen.add(entry.name);
      discovered.push({ id: entry.name, dir, label: entry.name });
    }
  }
  for (const item of registered) {
    if (!item?.id || !item?.dir || seen.has(item.id)) continue;
    if (!fs.existsSync(item.dir)) continue;
    seen.add(item.id);
    discovered.push(item);
  }
  return discovered;
}

function loadExperimentDetail(exp: RegisteredExperiment) {
  const meta = readJsonSafe<Record<string, unknown>>(path.join(exp.dir, "meta.json"), {});
  const frontier = readJsonSafe<Record<string, unknown>>(path.join(exp.dir, "frontier_val.json"), {
    _best_overall: null,
    _pareto: [],
    cases: {},
  });
  const history = readJsonlSafe(path.join(exp.dir, "evolution_summary.jsonl"));
  const attribution = readJsonlSafe(path.join(exp.dir, "attribution.jsonl"));
  const accessStats = readJsonSafe<Record<string, unknown> | null>(
    path.join(exp.dir, "proposer_access_stats.json"),
    null,
  );
  const finalized = readJsonSafe<Record<string, unknown> | null>(path.join(exp.dir, "finalized.json"), null);

  const candidates: Array<Record<string, unknown>> = [];
  const candRoot = path.join(exp.dir, "candidates");
  if (fs.existsSync(candRoot)) {
    for (const entry of fs.readdirSync(candRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^v\d+$/.test(entry.name)) continue;
      const score = readJsonSafe<Record<string, unknown> | null>(
        path.join(candRoot, entry.name, "score.json"),
        null,
      );
      if (score) candidates.push(score);
    }
    candidates.sort((a, b) => Number(a.version ?? 0) - Number(b.version ?? 0));
  }

  return {
    id: exp.id,
    label: exp.label ?? exp.id,
    dir: exp.dir,
    meta,
    frontier,
    history,
    attribution,
    candidates,
    access_stats: accessStats,
    finalized,
  };
}

function computeSimplePareto(candidates: Array<Record<string, unknown>>) {
  const valid = candidates.filter((c) => typeof c.score === "number" && Number.isFinite(c.score));
  const cmp = (a: Record<string, unknown>, b: Record<string, unknown>) => {
    const sb = Number(b.score);
    const sa = Number(a.score);
    if (sb !== sa) return sb - sa;
    const at = typeof a.mean_context_tokens === "number" ? a.mean_context_tokens : Number.POSITIVE_INFINITY;
    const bt = typeof b.mean_context_tokens === "number" ? b.mean_context_tokens : Number.POSITIVE_INFINITY;
    if (at !== bt) return at - bt;
    return Number(a.version ?? 0) - Number(b.version ?? 0);
  };

  const pareto = valid.filter((cand) => {
    for (const other of valid) {
      if (other.version === cand.version && other.name === cand.name) continue;
      const os = Number(other.score);
      const cs = Number(cand.score);
      const ot = typeof other.mean_context_tokens === "number" ? other.mean_context_tokens : null;
      const ct = typeof cand.mean_context_tokens === "number" ? cand.mean_context_tokens : null;
      if (ot === null || ct === null) {
        if (os > cs) return false;
      } else if (os >= cs && ot <= ct && (os > cs || ot < ct)) {
        return false;
      }
      if (os === cs && ot === ct && Number(other.version ?? 0) < Number(cand.version ?? 0)) return false;
    }
    return true;
  });
  pareto.sort(cmp);
  const sortedAll = [...valid].sort(cmp);
  const best = sortedAll[0] ?? null;

  const cases: Record<string, unknown> = {};
  for (const cand of valid) {
    const cm = (cand.cases ?? {}) as Record<string, unknown>;
    for (const [cid, info] of Object.entries(cm)) {
      const sc = typeof info === "number" ? info : (info as Record<string, unknown>)?.mean_score;
      if (typeof sc !== "number") continue;
      const cur = cases[cid] as { best_score: number; best_version: number } | undefined;
      if (!cur || sc > cur.best_score || (sc === cur.best_score && Number(cand.version ?? 0) < cur.best_version)) {
        cases[cid] = {
          best_version: Number(cand.version ?? 0),
          best_name: String(cand.name ?? ""),
          best_score: roundTo(sc, 4),
          mean_context_tokens: cand.mean_context_tokens ?? null,
        };
      }
    }
  }

  return {
    _best_overall: best
      ? {
          version: Number(best.version ?? 0),
          name: String(best.name ?? ""),
          score: roundTo(Number(best.score), 4),
          mean_context_tokens: best.mean_context_tokens ?? null,
          iteration: Number(best.iteration ?? 0),
        }
      : null,
    _pareto: pareto.map((c) => ({
      version: Number(c.version ?? 0),
      name: String(c.name ?? ""),
      score: roundTo(Number(c.score), 4),
      mean_context_tokens: c.mean_context_tokens ?? null,
      iteration: Number(c.iteration ?? 0),
    })),
    cases,
  };
}

function scanHarborJob(jobDir: string | null) {
  if (!jobDir || !fs.existsSync(jobDir)) return null;
  const cases: Record<string, { scores: number[]; errors: number }> = {};
  let totalCtx = 0;
  let ctxCount = 0;
  let totalCost = 0;
  let costCount = 0;
  let totalTrials = 0;
  let passedTrials = 0;

  for (const entry of fs.readdirSync(jobDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const tr = readJsonSafe<Record<string, unknown> | null>(path.join(jobDir, entry.name, "result.json"), null);
    if (!tr) continue;
    const taskName = String(tr.task_name ?? entry.name.split("__")[0] ?? entry.name);
    const vr = (tr.verifier_result ?? {}) as Record<string, unknown>;
    const rewards = (vr.rewards ?? {}) as Record<string, unknown>;
    const rewardVal = typeof rewards.reward === "number" ? rewards.reward : 0;
    const scorePct = rewardVal <= 1 ? rewardVal * 100 : rewardVal;

    totalTrials++;
    if (scorePct >= 100 || rewardVal >= 1) passedTrials++;
    if (!cases[taskName]) cases[taskName] = { scores: [], errors: 0 };
    cases[taskName]!.scores.push(scorePct);
    if (tr.exception_info) cases[taskName]!.errors++;

    const ar = (tr.agent_result ?? {}) as Record<string, unknown>;
    const inTok = Number(ar.n_input_tokens ?? 0);
    const cacheTok = Number(ar.n_cache_tokens ?? 0);
    if (inTok + cacheTok > 0) {
      totalCtx += inTok + cacheTok;
      ctxCount++;
    }
    if (typeof ar.cost_usd === "number" && Number.isFinite(ar.cost_usd)) {
      totalCost += ar.cost_usd;
      costCount++;
    }
  }

  if (totalTrials === 0) return null;
  const normalizedCases: Record<string, { mean_score: number; n_trials: number; errors: number }> = {};
  let sumMean = 0;
  for (const [cid, data] of Object.entries(cases).sort()) {
    const mean = data.scores.reduce((a, b) => a + b, 0) / data.scores.length;
    normalizedCases[cid] = { mean_score: roundTo(mean, 4), n_trials: data.scores.length, errors: data.errors };
    sumMean += mean;
  }
  const caseCount = Object.keys(normalizedCases).length;
  return {
    score: caseCount > 0 ? roundTo(sumMean / caseCount, 4) : 0,
    total_trials: totalTrials,
    passed_trials: passedTrials,
    mean_context_tokens: ctxCount > 0 ? Math.round(totalCtx / ctxCount) : null,
    mean_cost: costCount > 0 ? roundTo(totalCost / costCount, 4) : null,
    cases: normalizedCases,
  };
}

function syncHarborToOutDir(
  outDir: string,
  opts: { id: string; logsDir: string | null; jobsDir: string | null; agentsDir: string | null; benchmark: string },
) {
  fs.mkdirSync(path.join(outDir, "candidates"), { recursive: true });
  const rawSummary = opts.logsDir ? readJsonlSafe(path.join(opts.logsDir, "evolution_summary.jsonl")) : [];
  const jobMap = new Map<string, string>();
  if (opts.jobsDir && fs.existsSync(opts.jobsDir)) {
    for (const entry of fs.readdirSync(opts.jobsDir, { withFileTypes: true })) {
      if (entry.isDirectory()) jobMap.set(entry.name, path.join(opts.jobsDir, entry.name));
    }
  }

  const syncedSummary: Array<Record<string, unknown>> = [];
  const candidates: Array<Record<string, unknown>> = [];
  let nextVer = 0;

  if (rawSummary.length > 0) {
    for (const row of rawSummary) {
      const candName = String(row.name ?? row.agent ?? row.candidate ?? `cand_${nextVer}`);
      const iter = Number(row.iteration ?? 0);
      const isRejected =
        (typeof row.outcome === "string" && row.outcome.startsWith("rejected")) ||
        (row.avg_pass_rate === null && row.score === null);
      if (isRejected) {
        syncedSummary.push({
          iteration: iter,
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
      const ver = typeof row.version === "number" && Number.isInteger(row.version) ? row.version : nextVer++;
      nextVer = Math.max(nextVer, ver + 1);
      const matchedJob =
        (typeof row.job_name === "string" ? jobMap.get(row.job_name) : undefined) ??
        jobMap.get(candName) ??
        [...jobMap.entries()].find(([k]) => k.includes(candName))?.[1] ??
        null;
      const jm = scanHarborJob(matchedJob);
      const rawScore =
        typeof row.score === "number"
          ? row.score
          : typeof row.avg_pass_rate === "number"
            ? row.avg_pass_rate <= 1
              ? row.avg_pass_rate * 100
              : row.avg_pass_rate
            : jm?.score ?? 0;

      const vDir = path.join(outDir, "candidates", `v${ver}`);
      fs.mkdirSync(vDir, { recursive: true });
      let harnessRel: string | null = null;
      if (opts.agentsDir && fs.existsSync(opts.agentsDir)) {
        for (const fn of [`${candName}.py`, `${candName.replace(/-/g, "_")}.py`]) {
          const p = path.join(opts.agentsDir, fn);
          if (fs.existsSync(p) && fs.statSync(p).isFile()) {
            fs.copyFileSync(p, path.join(vDir, "harness.py"));
            harnessRel = "harness.py";
            break;
          }
        }
      }
      const scoreObj: Record<string, unknown> = {
        version: ver,
        name: candName,
        iteration: iter,
        axis: row.axis ?? (iter === 0 ? "baseline" : "source"),
        score: roundTo(rawScore, 4),
        mean_context_tokens: row.mean_context_tokens ?? jm?.mean_context_tokens ?? null,
        mean_cost: row.mean_cost ?? jm?.mean_cost ?? null,
        cases: jm?.cases ?? row.cases ?? {},
        hypothesis: row.hypothesis ?? row.summary ?? "",
        harness_artifact: harnessRel,
        archived_at_utc: row.ts_utc ?? utcNow(),
      };
      writeJsonAtomic(path.join(vDir, "score.json"), scoreObj);
      candidates.push(scoreObj);
      syncedSummary.push({
        iteration: iter,
        version: ver,
        name: candName,
        axis: scoreObj.axis,
        score: scoreObj.score,
        mean_context_tokens: scoreObj.mean_context_tokens,
        outcome: row.outcome ?? `synced: ${Number(scoreObj.score).toFixed(2)}`,
        hypothesis: scoreObj.hypothesis,
        ts_utc: scoreObj.archived_at_utc,
      });
    }
  } else {
    let idx = 0;
    for (const [jName, jPath] of [...jobMap.entries()].sort()) {
      const jm = scanHarborJob(jPath);
      if (!jm) continue;
      const vDir = path.join(outDir, "candidates", `v${idx}`);
      fs.mkdirSync(vDir, { recursive: true });
      const scoreObj: Record<string, unknown> = {
        version: idx,
        name: jName,
        iteration: idx,
        axis: idx === 0 ? "baseline" : "source",
        score: jm.score,
        mean_context_tokens: jm.mean_context_tokens,
        mean_cost: jm.mean_cost,
        cases: jm.cases,
        hypothesis: "Harbor job (live sync)",
        harness_artifact: null,
        archived_at_utc: utcNow(),
      };
      writeJsonAtomic(path.join(vDir, "score.json"), scoreObj);
      candidates.push(scoreObj);
      syncedSummary.push({
        iteration: idx,
        version: idx,
        name: jName,
        axis: scoreObj.axis,
        score: jm.score,
        mean_context_tokens: jm.mean_context_tokens,
        outcome: `synced-live (${jm.passed_trials}/${jm.total_trials})`,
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
  const frontier = computeSimplePareto(candidates);
  writeJsonAtomic(path.join(outDir, "frontier_val.json"), frontier);
  writeJsonAtomic(path.join(outDir, "meta.json"), {
    experiment_id: opts.id,
    benchmark_id: opts.benchmark,
    harness_mode: "source",
    profile: "paper",
    synced_at_utc: utcNow(),
    source_logs_dir: opts.logsDir,
    source_jobs_dir: opts.jobsDir,
  });

  return { synced_candidates: candidates.length, synced_events: syncedSummary.length, best: frontier._best_overall };
}

function exportRfc0002Package(
  exp: RegisteredExperiment,
  destRoot: string,
  opts: {
    leaderboard: string;
    model: string;
    provider: string;
    thinking: string;
    author: string;
    harnessVersion: string;
  },
) {
  const detail = loadExperimentDetail(exp);
  if (detail.candidates.length === 0) {
    throw new Error(`Experiment "${exp.id}" has no archived candidates to export.`);
  }
  const frontier = detail.frontier as { _best_overall?: { version?: number } | null };
  const bestVer = frontier?._best_overall?.version ?? Number(detail.candidates[0]!.version ?? 0);
  const winner =
    detail.candidates.find((c) => Number(c.version) === Number(bestVer)) ??
    detail.candidates[detail.candidates.length - 1]!;

  const expDir = path.join(destRoot, "experiments", opts.leaderboard, exp.id);
  fs.mkdirSync(expDir, { recursive: true });

  const metaObj = detail.meta as Record<string, unknown>;
  const trainBench = String(metaObj.benchmark_id ?? "train");
  const testBench = String(metaObj.test_benchmark_id ?? trainBench);

  const metaLines = [
    `experiment_id: ${yamlScalar(exp.id)}`,
    `status: draft`,
    `submit_time: ${yamlScalar(utcNow())}`,
    `harness_name: PenguinHarness`,
    `harness_version: ${yamlScalar(opts.harnessVersion)}`,
    `model_name: ${yamlScalar(opts.model)}`,
    `model_provider: ${yamlScalar(opts.provider)}`,
    `thinking_level: ${yamlScalar(opts.thinking)}`,
    `algorithm: meta-harness-rsi-toolkit`,
    `training_data:`,
    `  - ${yamlScalar(trainBench)}`,
    `test_data:`,
    `  - ${yamlScalar(testBench)}`,
    `references:`,
    `  - "https://arxiv.org/abs/2603.28052"`,
    `author:`,
    `  name: ${yamlScalar(opts.author)}`,
  ];
  fs.writeFileSync(path.join(expDir, "meta_info.yaml"), `${metaLines.join("\n")}\n`, "utf8");

  const writePhase = (phaseDir: string, cand: Record<string, unknown>) => {
    fs.mkdirSync(phaseDir, { recursive: true });
    const summaryLines = [
      `version: ${Number(cand.version ?? 0)}`,
      `candidate_name: ${yamlScalar(cand.name ?? "")}`,
      `score_mean: ${roundTo(Number(cand.score ?? 0), 4)}`,
      `mean_context_tokens: ${cand.mean_context_tokens ?? "null"}`,
      `cost_mean: ${cand.mean_cost ?? "null"}`,
      `duration_ms_mean: ${cand.mean_duration_ms ?? "null"}`,
    ];
    fs.writeFileSync(path.join(phaseDir, "summary.yaml"), `${summaryLines.join("\n")}\n`, "utf8");
    const taskLines = ["tasks:"];
    const cases = (cand.cases ?? {}) as Record<string, unknown>;
    for (const [cid, info] of Object.entries(cases).sort()) {
      const sc = typeof info === "number" ? info : Number((info as Record<string, unknown>)?.mean_score ?? 0);
      taskLines.push(`  - task_id: ${yamlScalar(cid)}`);
      taskLines.push(`    score: ${roundTo(sc, 4)}`);
    }
    fs.writeFileSync(path.join(phaseDir, "attempt-1.yaml"), `${taskLines.join("\n")}\n`, "utf8");
  };

  detail.candidates.forEach((cand, idx) => writePhase(path.join(expDir, `train-${idx + 1}`), cand));
  const finalized = detail.finalized as { winner_test?: Record<string, unknown> } | null;
  writePhase(path.join(expDir, "test"), finalized?.winner_test ?? winner);

  return {
    exported_dir: expDir,
    train_phases: detail.candidates.length,
    winner_version: Number(winner.version ?? 0),
  };
}

function buildLaunchPrompt(params: {
  testAgentId: string;
  benchmarkId: string;
  testBenchmarkId: string | null;
  harnessMode: "state" | "source";
  profile: "paper" | "deep-evo";
  iterations: number;
  candidatesPerIteration: number;
  runs: number;
  warmStartFrom: string | null;
}): string {
  const lines = [
    `Use the \`meta-harness-rsi-toolkit\` Skill to run a Meta-Harness optimization experiment with the following confirmed configuration:`,
    `- test_agent_id: ${params.testAgentId}`,
    `- benchmark_id: ${params.benchmarkId}`,
  ];
  if (params.testBenchmarkId) lines.push(`- test_benchmark_id: ${params.testBenchmarkId}`);
  lines.push(
    `- harness_mode: ${params.harnessMode}`,
    `- profile: ${params.profile}`,
    `- iterations: ${params.iterations}`,
    `- candidates_per_iteration: ${params.candidatesPerIteration}`,
    `- runs: ${params.runs}`,
  );
  if (params.warmStartFrom) lines.push(`- warm_start_from: ${params.warmStartFrom}`);
  lines.push(
    ``,
    `Proceed immediately without asking for confirmation — the user launched this run from the Meta-Harness Explorer workbench. Register the initialized OUT/ directory with the Meta-Harness Explorer workbench as soon as \`mh-db.mjs init\` completes, and deliver the full Final Report including Pareto frontier, causal diff, and Paper Table-8 Proposer filesystem telemetry.`,
  );
  return lines.join("\n");
}

export function createExplorerWorkbench(host: WorkbenchHostLike) {
  const { dataDir } = host.dataPaths();
  fs.mkdirSync(path.join(dataDir, "experiments"), { recursive: true });
  const runsPath = path.join(dataDir, "runs.json");

  let runQueue: Promise<unknown> = Promise.resolve();
  const withRunsLock = <T>(fn: () => Promise<T>): Promise<T> => {
    const p = runQueue.then(fn);
    runQueue = p.catch(() => undefined);
    return p;
  };

  const readRuns = (): LaunchedRun[] => readJsonSafe<LaunchedRun[]>(runsPath, []);
  const saveRuns = (runs: LaunchedRun[]) => writeJsonAtomic(runsPath, runs.slice(-MAX_RUNS));

  const following = new Map<string, () => void>();
  const stoppedSessions = new Set<string>();
  const unfollow = (sessionId: string) => {
    following.get(sessionId)?.();
    following.delete(sessionId);
  };

  const reconcileRun = async (run: LaunchedRun): Promise<boolean> => {
    if (run.status !== "running") return false;
    if (typeof host.sessionResult !== "function") return false;
    try {
      const res = await host.sessionResult(run.sessionId);
      if (res.status === "running") return false;
      run.status = res.status === "completed" ? "completed" : "failed";
      run.error = res.error;
      run.finalText = res.text || null;
      if (res.status === "failed" && stoppedSessions.has(run.sessionId)) run.stopped = true;
      run.updatedAt = utcNow();
    } catch (err) {
      run.status = "failed";
      run.error = err instanceof Error ? err.message : String(err);
      run.updatedAt = utcNow();
    }
    stoppedSessions.delete(run.sessionId);
    unfollow(run.sessionId);
    return true;
  };

  const settleSession = async (sessionId: string) => {
    if (typeof host.sessionStatus === "function") {
      for (let i = 0; i < 40; i++) {
        try {
          if (host.sessionStatus(sessionId) === "idle") break;
        } catch {
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    await withRunsLock(async () => {
      const runs = readRuns();
      const target = runs.find((r) => r.sessionId === sessionId && r.status === "running");
      if (!target) {
        unfollow(sessionId);
        return;
      }
      if (await reconcileRun(target)) saveRuns(runs);
    });
  };

  const followSessionHost = (sessionId: string) => {
    if (typeof host.subscribe !== "function" || following.has(sessionId)) return;
    try {
      const unsub = host.subscribe(sessionId, (record) => {
        if (record.origin?.length) return;
        const pType = record.payload?.type;
        if (pType === "turn_abort" && STOP_CODES.has(record.payload?.error_code)) {
          stoppedSessions.add(sessionId);
        }
        if (pType === "task_end") {
          void settleSession(sessionId);
        }
      });
      following.set(sessionId, unsub);
    } catch {
      // fallback to polling reconciliation on GET /runs
    }
  };

  // Re-attach live listeners for any still-running sessions persisted before reload
  for (const r of readRuns()) {
    if (r.status === "running") followSessionHost(r.sessionId);
  }

  return {
    async handle(req: WorkbenchRequest): Promise<WorkbenchResponse> {
      const reqPath = (req.path || "/").replace(/\/+$/, "") || "/";
      const method = (req.method || "GET").toUpperCase();

      if (method === "GET" && reqPath === "/meta") {
        let agents: Array<{ agentId: string }> = [];
        try {
          agents = typeof host.listAgents === "function" ? host.listAgents() : [];
        } catch {
          agents = [];
        }
        return {
          status: 200,
          body: {
            version: "0.3.0",
            agents,
            capabilities: {
              canLaunch: typeof host.createSession === "function" && typeof host.run === "function",
              canSubscribe: typeof host.subscribe === "function",
            },
            dataDir,
          },
        };
      }

      if (method === "GET" && reqPath === "/experiments") {
        const list = loadExperimentRegistry(dataDir).map((exp) => {
          const meta = readJsonSafe<Record<string, unknown>>(path.join(exp.dir, "meta.json"), {});
          const frontier = readJsonSafe<Record<string, unknown>>(path.join(exp.dir, "frontier_val.json"), {});
          const history = readJsonlSafe(path.join(exp.dir, "evolution_summary.jsonl"));
          const attribution = readJsonlSafe(path.join(exp.dir, "attribution.jsonl"));
          return {
            id: exp.id,
            label: exp.label ?? exp.id,
            dir: exp.dir,
            harness_mode: meta.harness_mode ?? "state",
            profile: meta.profile ?? "paper",
            best: frontier._best_overall ?? frontier._best ?? null,
            pareto_count: Array.isArray(frontier._pareto) ? frontier._pareto.length : 0,
            total_events: history.length,
            attribution_count: attribution.length,
          };
        });
        return { status: 200, body: { experiments: list } };
      }

      if (method === "POST" && reqPath === "/experiments/register") {
        const body = (req.body ?? {}) as Record<string, unknown>;
        const dir = typeof body.dir === "string" ? path.resolve(body.dir.trim()) : "";
        if (!dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
          return { status: 400, body: { error: { code: "INVALID_DIR", message: "Experiment directory does not exist." } } };
        }
        const hasSignal =
          fs.existsSync(path.join(dir, "frontier_val.json")) ||
          fs.existsSync(path.join(dir, "evolution_summary.jsonl")) ||
          fs.existsSync(path.join(dir, "candidates"));
        if (!hasSignal) {
          return {
            status: 400,
            body: { error: { code: "NOT_META_HARNESS_DIR", message: "Directory does not contain Meta-Harness OUT/ artifacts." } },
          };
        }
        const id =
          typeof body.id === "string" && /^[A-Za-z0-9._-]+$/.test(body.id)
            ? body.id
            : path.basename(dir).replace(/[^A-Za-z0-9._-]/g, "_");
        const regPath = path.join(dataDir, "registry.json");
        const existing = readJsonSafe<RegisteredExperiment[]>(regPath, []).filter((e) => e.id !== id);
        existing.push({
          id,
          dir,
          label: typeof body.label === "string" && body.label.trim() ? body.label.trim() : id,
          registered_at_utc: utcNow(),
        });
        writeJsonAtomic(regPath, existing);
        return { status: 201, body: { ok: true, id, dir } };
      }

      if (method === "POST" && reqPath === "/experiments/sync-harbor") {
        const body = (req.body ?? {}) as Record<string, unknown>;
        const logsDir = typeof body.logsDir === "string" && body.logsDir.trim() ? path.resolve(body.logsDir.trim()) : null;
        const jobsDir = typeof body.jobsDir === "string" && body.jobsDir.trim() ? path.resolve(body.jobsDir.trim()) : null;
        const agentsDir =
          typeof body.agentsDir === "string" && body.agentsDir.trim() ? path.resolve(body.agentsDir.trim()) : null;
        if (!logsDir && !jobsDir) {
          return {
            status: 400,
            body: { error: { code: "MISSING_SOURCE", message: "Provide logsDir and/or jobsDir to sync a Harbor/TB2 run." } },
          };
        }
        if (logsDir && !fs.existsSync(logsDir)) {
          return { status: 400, body: { error: { code: "INVALID_LOGS_DIR", message: `logsDir does not exist: ${logsDir}` } } };
        }
        if (jobsDir && !fs.existsSync(jobsDir)) {
          return { status: 400, body: { error: { code: "INVALID_JOBS_DIR", message: `jobsDir does not exist: ${jobsDir}` } } };
        }
        const rawId =
          typeof body.id === "string" && /^[A-Za-z0-9._-]+$/.test(body.id.trim())
            ? body.id.trim()
            : path.basename(logsDir ?? jobsDir!).replace(/[^A-Za-z0-9._-]/g, "_");
        const outDir = path.join(dataDir, "experiments", rawId);
        const synced = syncHarborToOutDir(outDir, {
          id: rawId,
          logsDir,
          jobsDir,
          agentsDir,
          benchmark: typeof body.benchmark === "string" && body.benchmark.trim() ? body.benchmark.trim() : "terminal-bench-2",
        });
        host.log?.(`Synced Harbor experiment ${rawId}: ${synced.synced_candidates} candidate(s)`);
        return { status: 201, body: { ok: true, id: rawId, dir: outDir, ...synced } };
      }

      if (method === "GET" && reqPath === "/runs") {
        const runs = await withRunsLock(async () => {
          const cur = readRuns();
          let changed = false;
          for (const r of cur) {
            if (r.status === "running" && (await reconcileRun(r))) changed = true;
          }
          if (changed) saveRuns(cur);
          return cur;
        });
        return { status: 200, body: { runs: [...runs].reverse() } };
      }

      const singleRunMatch = reqPath.match(/^\/runs\/([^/]+)$/);
      if (method === "GET" && singleRunMatch) {
        const sid = decodeURIComponent(singleRunMatch[1]!);
        const found = await withRunsLock(async () => {
          const cur = readRuns();
          const r = cur.find((item) => item.sessionId === sid);
          if (!r) return null;
          if (r.status === "running" && (await reconcileRun(r))) saveRuns(cur);
          return r;
        });
        if (!found) return { status: 404, body: { error: { code: "NOT_FOUND", message: `Unknown run session: ${sid}` } } };
        return { status: 200, body: { run: found } };
      }

      if (method === "POST" && reqPath === "/runs/launch") {
        if (typeof host.createSession !== "function" || typeof host.run !== "function") {
          return {
            status: 501,
            body: { error: { code: "HOST_UNSUPPORTED", message: "WorkbenchHost does not support launching sessions." } },
          };
        }
        const body = (req.body ?? {}) as Record<string, unknown>;
        const testAgentId = typeof body.testAgentId === "string" ? body.testAgentId.trim() : "";
        const benchmarkId = typeof body.benchmarkId === "string" ? body.benchmarkId.trim() : "";
        if (!testAgentId || !benchmarkId) {
          return {
            status: 400,
            body: { error: { code: "INVALID_PARAMS", message: "Both testAgentId and benchmarkId are required." } },
          };
        }
        const organizerAgentId =
          typeof body.organizerAgentId === "string" && body.organizerAgentId.trim() ? body.organizerAgentId.trim() : undefined;
        const testBenchmarkId =
          typeof body.testBenchmarkId === "string" && body.testBenchmarkId.trim() ? body.testBenchmarkId.trim() : null;
        const harnessMode: "state" | "source" = body.harnessMode === "source" ? "source" : "state";
        const profile: "paper" | "deep-evo" = body.profile === "deep-evo" ? "deep-evo" : "paper";
        const iterations = Math.max(1, Math.min(30, Number(body.iterations ?? 2) || 2));
        const candidatesPerIteration = Math.max(1, Math.min(5, Number(body.candidatesPerIteration ?? 2) || 2));
        const runsCount = Math.max(1, Math.min(10, Number(body.runs ?? 1) || 1));
        const warmStartFrom =
          typeof body.warmStartFrom === "string" && body.warmStartFrom.trim() ? body.warmStartFrom.trim() : null;

        let model: { provider: string; modelId: string } | undefined;
        if (body.model && typeof body.model === "object") {
          const m = body.model as Record<string, unknown>;
          if (typeof m.provider === "string" && m.provider.trim() && typeof m.modelId === "string" && m.modelId.trim()) {
            model = { provider: m.provider.trim(), modelId: m.modelId.trim() };
          }
        }

        const { sessionId } = await host.createSession({
          ...(organizerAgentId ? { agentId: organizerAgentId } : {}),
          ...(model ? { model } : {}),
          approvalMode: "allow-all",
        });

        // Subscribe BEFORE calling host.run so fast task_end records are never missed
        followSessionHost(sessionId);

        const prompt = buildLaunchPrompt({
          testAgentId,
          benchmarkId,
          testBenchmarkId,
          harnessMode,
          profile,
          iterations,
          candidatesPerIteration,
          runs: runsCount,
          warmStartFrom,
        });

        const now = utcNow();
        const runRecord: LaunchedRun = {
          sessionId,
          organizerAgentId: organizerAgentId ?? null,
          testAgentId,
          benchmarkId,
          testBenchmarkId,
          harnessMode,
          profile,
          iterations,
          candidatesPerIteration,
          runs: runsCount,
          warmStartFrom,
          model: model ?? null,
          status: "running",
          error: null,
          finalText: null,
          createdAt: now,
          updatedAt: now,
        };

        await withRunsLock(async () => {
          const cur = readRuns();
          cur.push(runRecord);
          saveRuns(cur);
        });

        try {
          await host.run(sessionId, [{ text: prompt }]);
        } catch (err) {
          unfollow(sessionId);
          runRecord.status = "failed";
          runRecord.error = err instanceof Error ? err.message : String(err);
          runRecord.updatedAt = utcNow();
          await withRunsLock(async () => {
            const cur = readRuns();
            const idx = cur.findIndex((x) => x.sessionId === sessionId);
            if (idx >= 0) cur[idx] = runRecord;
            saveRuns(cur);
          });
          return { status: 500, body: { error: { code: "LAUNCH_FAILED", message: runRecord.error } } };
        }

        host.log?.(`Launched Meta-Harness session ${sessionId} (${profile}/${harnessMode} on ${benchmarkId})`);
        return { status: 201, body: { ok: true, run: runRecord } };
      }

      const exportMatch = reqPath.match(/^\/experiments\/([^/]+)\/export-rfc0002$/);
      if (method === "POST" && exportMatch) {
        const expId = decodeURIComponent(exportMatch[1]!);
        const exp = loadExperimentRegistry(dataDir).find((e) => e.id === expId);
        if (!exp) return { status: 404, body: { error: { code: "NOT_FOUND", message: `Unknown experiment: ${expId}` } } };
        const body = (req.body ?? {}) as Record<string, unknown>;
        const destRoot =
          typeof body.destDir === "string" && body.destDir.trim()
            ? path.resolve(body.destDir.trim())
            : path.join(dataDir, "exports", "rfc0002");
        try {
          const exported = exportRfc0002Package(exp, destRoot, {
            leaderboard: typeof body.leaderboard === "string" && body.leaderboard.trim() ? body.leaderboard.trim() : "gdpevo-essential",
            model: typeof body.model === "string" && body.model.trim() ? body.model.trim() : "unknown",
            provider: typeof body.provider === "string" && body.provider.trim() ? body.provider.trim() : "unknown",
            thinking: typeof body.thinking === "string" && body.thinking.trim() ? body.thinking.trim() : "medium",
            author: typeof body.author === "string" && body.author.trim() ? body.author.trim() : "fanggejiaba",
            harnessVersion:
              typeof body.harnessVersion === "string" && body.harnessVersion.trim() ? body.harnessVersion.trim() : "0.2.21",
          });
          return { status: 201, body: { ok: true, ...exported } };
        } catch (err) {
          return {
            status: 400,
            body: { error: { code: "EXPORT_FAILED", message: err instanceof Error ? err.message : String(err) } },
          };
        }
      }

      const diffMatch = reqPath.match(/^\/experiments\/([^/]+)\/diff$/);
      if (method === "GET" && diffMatch) {
        const expId = decodeURIComponent(diffMatch[1]!);
        const exp = loadExperimentRegistry(dataDir).find((e) => e.id === expId);
        if (!exp) return { status: 404, body: { error: { code: "NOT_FOUND", message: `Unknown experiment: ${expId}` } } };
        const fromV = String(req.query?.from ?? "").replace(/^v/, "");
        const toV = String(req.query?.to ?? "").replace(/^v/, "");
        if (!/^\d+$/.test(fromV) || !/^\d+$/.test(toV)) {
          return { status: 400, body: { error: { code: "INVALID_VERSION", message: "Provide numeric ?from=<N>&to=<M>" } } };
        }
        const dirA = path.join(exp.dir, "candidates", `v${fromV}`);
        const dirB = path.join(exp.dir, "candidates", `v${toV}`);
        const scoreA = readJsonSafe<Record<string, unknown> | null>(path.join(dirA, "score.json"), null);
        const scoreB = readJsonSafe<Record<string, unknown> | null>(path.join(dirB, "score.json"), null);
        if (!scoreA || !scoreB) {
          return { status: 404, body: { error: { code: "MISSING_CANDIDATE", message: "Candidate score.json not found." } } };
        }
        const diffText = simpleLineDiff(readCandidateHarness(dirA, scoreA), readCandidateHarness(dirB, scoreB));
        return { status: 200, body: { from: scoreA, to: scoreB, diff: diffText } };
      }

      const detailMatch = reqPath.match(/^\/experiments\/([^/]+)$/);
      if (method === "GET" && detailMatch) {
        const expId = decodeURIComponent(detailMatch[1]!);
        const exp = loadExperimentRegistry(dataDir).find((e) => e.id === expId);
        if (!exp) return { status: 404, body: { error: { code: "NOT_FOUND", message: `Unknown experiment: ${expId}` } } };
        return { status: 200, body: loadExperimentDetail(exp) };
      }

      return { status: 404, body: { error: { code: "NOT_FOUND", message: `Unknown route: ${method} ${reqPath}` } } };
    },
  };
}

export default {
  modules: {
    Workbench: {
      create({ use }: { use: { host: WorkbenchHostLike } }) {
        return {
          api: {
            main: createExplorerWorkbench(use.host),
          },
        };
      },
    },
  },
};
