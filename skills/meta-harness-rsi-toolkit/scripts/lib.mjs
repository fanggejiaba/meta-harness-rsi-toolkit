import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** Compute SHA-256 hex digest of UTF-8 text or Buffer. */
export function sha256(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

/** Compute SHA-256 hex digest of a file. */
export function sha256File(filePath) {
  return sha256(fs.readFileSync(filePath));
}

/**
 * Compute deterministic SHA-256 digest of a directory tree, skipping excluded names
 * (e.g. `.vault.toml`, `__pycache__`, `.DS_Store`).
 */
export function sha256Dir(dirPath, excludeNames = new Set([".vault.toml", ".DS_Store", "__pycache__"])) {
  const files = [];
  function walk(cur, rel) {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (excludeNames.has(entry.name)) continue;
      const full = path.join(cur, entry.name);
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, nextRel);
      else if (entry.isFile()) files.push({ rel: nextRel, hash: sha256File(full) });
    }
  }
  walk(dirPath, "");
  return sha256(files.map((f) => `${f.hash}  ${f.rel}`).join("\n"));
}

/** Read and parse JSON file, returning fallback if missing. */
export function readJson(filePath, fallback = null) {
  if (!fs.existsSync(filePath)) return fallback;
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

/** Atomically write JSON file with trailing newline. */
export function writeJsonAtomic(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, filePath);
}

/** Read JSONL file, skipping blank lines. */
export function readJsonl(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const rows = [];
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      rows.push(JSON.parse(trimmed));
    } catch {
      // skip malformed trailing lines
    }
  }
  return rows;
}

/** Append one JSON object as a line to a JSONL file. */
export function appendJsonl(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, `${JSON.stringify(obj)}\n`, "utf8");
}

/** Parse CLI flags of the form `--key value` or `--flag` into an object. */
export function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

/** Round number to fixed decimal places safely. */
export function roundTo(num, decimals) {
  if (typeof num !== "number" || !Number.isFinite(num)) return null;
  const factor = 10 ** decimals;
  return Math.round(num * factor) / factor;
}

/**
 * Exact 2D Pareto dominance for Meta-Harness:
 * Maximize `score`, minimize `mean_context_tokens`.
 * Candidate A dominates B iff A.score >= B.score and A.tokens <= B.tokens
 * with at least one strict inequality. When either token metric is null,
 * compare strictly on score alone.
 */
export function dominates(a, b) {
  const scoreGe = a.score >= b.score;
  const scoreGt = a.score > b.score;
  const aTok = typeof a.mean_context_tokens === "number" ? a.mean_context_tokens : null;
  const bTok = typeof b.mean_context_tokens === "number" ? b.mean_context_tokens : null;

  if (aTok === null || bTok === null) {
    return scoreGt;
  }
  const tokLe = aTok <= bTok;
  const tokLt = aTok < bTok;
  return scoreGe && tokLe && (scoreGt || tokLt);
}

/**
 * Compute sorted Pareto frontier and overall best from candidate score summaries.
 * Tie-break order: highest score -> lowest mean_context_tokens -> earliest version.
 */
export function computeParetoFrontier(candidates) {
  const valid = candidates.filter((c) => typeof c.score === "number" && Number.isFinite(c.score));
  const cmp = (a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const at = typeof a.mean_context_tokens === "number" ? a.mean_context_tokens : Number.POSITIVE_INFINITY;
    const bt = typeof b.mean_context_tokens === "number" ? b.mean_context_tokens : Number.POSITIVE_INFINITY;
    if (at !== bt) return at - bt;
    return (a.version ?? 0) - (b.version ?? 0);
  };

  const pareto = [];
  for (const cand of valid) {
    let dominated = false;
    for (const other of valid) {
      if (other.version === cand.version && other.name === cand.name) continue;
      if (dominates(other, cand)) {
        dominated = true;
        break;
      }
      // Exact tie on both objectives: keep earliest version on frontier
      if (
        other.score === cand.score &&
        (other.mean_context_tokens ?? null) === (cand.mean_context_tokens ?? null) &&
        (other.version ?? 0) < (cand.version ?? 0)
      ) {
        dominated = true;
        break;
      }
    }
    if (!dominated) pareto.push(cand);
  }
  pareto.sort(cmp);

  const sortedAll = [...valid].sort(cmp);
  const bestOverall = sortedAll[0] ?? null;

  const perCase = {};
  for (const cand of valid) {
    const cases = cand.cases ?? {};
    for (const [caseId, info] of Object.entries(cases)) {
      const caseScore = typeof info === "number" ? info : info?.mean_score;
      if (typeof caseScore !== "number") continue;
      const cur = perCase[caseId];
      const candTok = typeof cand.mean_context_tokens === "number" ? cand.mean_context_tokens : Number.POSITIVE_INFINITY;
      const curTok = cur && typeof cur.mean_context_tokens === "number" ? cur.mean_context_tokens : Number.POSITIVE_INFINITY;
      const better =
        !cur ||
        caseScore > cur.best_score ||
        (caseScore === cur.best_score && candTok < curTok) ||
        (caseScore === cur.best_score && candTok === curTok && cand.version < cur.best_version);
      if (better) {
        perCase[caseId] = {
          best_version: cand.version,
          best_name: cand.name,
          best_score: roundTo(caseScore, 4),
          mean_context_tokens: cand.mean_context_tokens ?? null,
        };
      }
    }
  }

  return {
    _best_overall: bestOverall
      ? {
          version: bestOverall.version,
          name: bestOverall.name,
          score: roundTo(bestOverall.score, 4),
          mean_context_tokens: bestOverall.mean_context_tokens ?? null,
          iteration: bestOverall.iteration ?? 0,
        }
      : null,
    _pareto: pareto.map((c) => ({
      version: c.version,
      name: c.name,
      score: roundTo(c.score, 4),
      mean_context_tokens: c.mean_context_tokens ?? null,
      iteration: c.iteration ?? 0,
    })),
    cases: perCase,
  };
}

/**
 * Pure-JS unified line diff (LCS-based, falls back to block diff for very large files).
 */
export function unifiedDiff(oldText, newText, oldLabel = "a", newLabel = "b", contextLines = 3) {
  const a = oldText.split(/\r?\n/);
  const b = newText.split(/\r?\n/);
  if (oldText === newText) return "";

  const ops = [];
  if (a.length * b.length <= 2_500_000) {
    const m = a.length;
    const n = b.length;
    const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      const row = dp[i];
      const next = dp[i + 1];
      for (let j = n - 1; j >= 0; j--) {
        row[j] = a[i] === b[j] ? next[j + 1] + 1 : Math.max(next[j], row[j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (a[i] === b[j]) {
        ops.push({ type: " ", line: a[i], oldNo: i + 1, newNo: j + 1 });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ type: "-", line: a[i], oldNo: i + 1, newNo: j + 1 });
        i++;
      } else {
        ops.push({ type: "+", line: b[j], oldNo: i + 1, newNo: j + 1 });
        j++;
      }
    }
    while (i < m) {
      ops.push({ type: "-", line: a[i], oldNo: i + 1, newNo: n + 1 });
      i++;
    }
    while (j < n) {
      ops.push({ type: "+", line: b[j], oldNo: m + 1, newNo: j + 1 });
      j++;
    }
  } else {
    // Prefix/suffix fallback for massive files
    let pre = 0;
    while (pre < a.length && pre < b.length && a[pre] === b[pre]) {
      ops.push({ type: " ", line: a[pre], oldNo: pre + 1, newNo: pre + 1 });
      pre++;
    }
    let suf = 0;
    while (
      suf < a.length - pre &&
      suf < b.length - pre &&
      a[a.length - 1 - suf] === b[b.length - 1 - suf]
    ) {
      suf++;
    }
    for (let i = pre; i < a.length - suf; i++) {
      ops.push({ type: "-", line: a[i], oldNo: i + 1, newNo: pre + 1 });
    }
    for (let j = pre; j < b.length - suf; j++) {
      ops.push({ type: "+", line: b[j], oldNo: a.length - suf + 1, newNo: j + 1 });
    }
    for (let k = 0; k < suf; k++) {
      const ai = a.length - suf + k;
      const bi = b.length - suf + k;
      ops.push({ type: " ", line: a[ai], oldNo: ai + 1, newNo: bi + 1 });
    }
  }

  // Group hunks with context
  const changedIdx = [];
  ops.forEach((op, idx) => {
    if (op.type !== " ") changedIdx.push(idx);
  });
  if (changedIdx.length === 0) return "";

  const hunks = [];
  let start = Math.max(0, changedIdx[0] - contextLines);
  let end = Math.min(ops.length - 1, changedIdx[0] + contextLines);
  for (let k = 1; k < changedIdx.length; k++) {
    const nextStart = Math.max(0, changedIdx[k] - contextLines);
    const nextEnd = Math.min(ops.length - 1, changedIdx[k] + contextLines);
    if (nextStart <= end + 1) {
      end = nextEnd;
    } else {
      hunks.push([start, end]);
      start = nextStart;
      end = nextEnd;
    }
  }
  hunks.push([start, end]);

  const out = [`--- ${oldLabel}`, `+++ ${newLabel}`];
  for (const [hs, he] of hunks) {
    const slice = ops.slice(hs, he + 1);
    const oldStart = slice[0].oldNo;
    const newStart = slice[0].newNo;
    const oldCount = slice.filter((o) => o.type !== "+").length;
    const newCount = slice.filter((o) => o.type !== "-").length;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const op of slice) {
      out.push(`${op.type}${op.line}`);
    }
  }
  return out.join("\n");
}

/** Quote a scalar string safely for YAML. */
export function yamlScalar(val) {
  if (val === null || val === undefined) return "null";
  if (typeof val === "boolean" || typeof val === "number") return String(val);
  const str = String(val);
  if (/^[A-Za-z0-9_./:@+-]+$/.test(str) && !/^(true|false|null|yes|no|on|off|~)$/i.test(str)) {
    return str;
  }
  return JSON.stringify(str);
}

/** Deterministic UTC ISO-8601 timestamp (seconds precision). */
export function utcNow() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}
