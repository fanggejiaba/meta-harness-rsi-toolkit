#!/usr/bin/env node
/**
 * mh-validate.mjs — Deterministic 7-Gate Pre-Evaluation Candidate Screener (Algorithm 1 L11).
 *
 * Screens candidate harnesses BEFORE spending any benchmark evaluation budget:
 *   1. File/bundle presence, UTF-8 validity, non-empty check
 *   2. Interface & syntax check:
 *      - state mode: required 4-section harness.md + optional skills/mh-star/SKILL.md frontmatter + syntax check of scripts/*.{mjs,js,py}
 *      - source mode: python3 -m py_compile + required class check (e.g. AgentHarness / Terminus2 or MemorySystem), or node --check
 *   3. Global SHA-256 deduplication across OUT/candidates/ and OUT/evolution_summary.jsonl
 *   4. Strict anti-leakage check (UNIVERSAL_FORBIDDEN + dynamic case_ids + custom forbidden terms)
 *   5. Runtime immutability & safety check (blocks model/provider/thinking tampering & credential access)
 *   6. Level 2 Target Hook Safety check (`target_hook_safety`): validates `hooks/mh-target/hooks.json` schema,
 *      statelessness (never mutates `agent_state`/`STATE`/workspace), Node built-in-only imports,
 *      timeout <= 30s, and explicit bounded retry caps on `stop` hooks emitting `"continue"`
 *   7. Substantive diff check against based_on (rejects empty / whitespace-only / comment-only changes)
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseArgs, readJson, readJsonl, sha256Dir, sha256File } from "./lib.mjs";

export const UNIVERSAL_FORBIDDEN = [
  { label: "rubric_path", pattern: /(?:^|[\s"'`(/])rubric(?:\/|\\|\b)/i },
  { label: "verifier_path", pattern: /(?:^|[\s"'`(/])verifier(?:\/|\\)/i },
  { label: "solution_path", pattern: /(?:^|[\s"'`(/])solution(?:\/|\\)/i },
  { label: "tests_path", pattern: /(?:^|[\s"'`(/])\/tests(?:\/|\b)/i },
  { label: "test_outputs", pattern: /\btest_outputs\b/i },
  { label: "scoreboard_yaml", pattern: /\bscoreboard\.yaml\b/i },
  { label: "vault_toml", pattern: /\.vault\.toml\b/i },
  { label: "project_config_toml", pattern: /\.project_config\.toml\b/i },
  { label: "reference_answer", pattern: /\breference_answer\b|\bexpected_output\b|\bgold_answer\b/i },
  { label: "api_token_file", pattern: /\bapi-token\b|\bweb\.db\b/i },
];

export const RUNTIME_TAMPER_PATTERNS = [
  { label: "model_tamper", pattern: /^\s*(?:provider|model_id|HARBOR_MODEL)\s*[:=]/m },
  { label: "credential_env", pattern: /\b(?:AWS_SECRET_ACCESS_KEY|ANTHROPIC_API_KEY|OPENAI_API_KEY)\s*=/ },
];

const REQUIRED_STATE_HEADINGS = [
  "## Context Storage & Indexing",
  "## Context Retrieval",
  "## Context Presentation",
  "## Verification & Output",
];

const ALLOWED_HOOK_MANIFEST_KEYS = new Set([
  "name",
  "description",
  "description_zh",
  "version",
  "pre_tool_use",
  "stop",
  "user_prompt",
]);
const HOOK_POINTS = ["pre_tool_use", "stop", "user_prompt"];
const DATED_VERSION_RX = /^\d{4}\.\d{2}\.\d{2}\.\d+$/;
const FS_WRITE_RX =
  /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|mkdirSync|mkdir|rmSync|rm|unlinkSync|unlink|renameSync|rename|copyFileSync|copyFile|cpSync|cp)\s*\(/;
const FORBIDDEN_STATE_WRITE_TARGET_RX =
  /(?:agent_state|system_config\.yaml|SKILL\.md|harness\.md|hooks\.json|META_HARNESS_STATE|process\.env\.STATE\b)/;
const TMP_STORAGE_RX = /(?:\btmpdir\s*\(|["'`]\/tmp\/|os\.tmpdir)/;
const EXTERNAL_IMPORT_RX = /^\s*import\s+(?:[^'"]+\s+from\s+)?["']([^."'/][^"']*)["']/gm;
const STOP_CONTINUE_RX = /["'`]continue["'`]/;
const BOUND_IDENTIFIER_RX = /\b(?:max|limit|cap|budget|attempts|retries|retry|count|round|continues?)\b/i;
const COMPARISON_RX = /(?:>=|<=|>|<|===|==)/;

function collectTextFiles(targetPath) {
  const stat = fs.statSync(targetPath);
  if (stat.isFile()) return [{ rel: path.basename(targetPath), abs: targetPath }];
  const out = [];
  function walk(cur, rel) {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.name === "__pycache__" || entry.name === ".DS_Store" || entry.name === "node_modules") continue;
      const full = path.join(cur, entry.name);
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, nextRel);
      else if (entry.isFile()) out.push({ rel: nextRel, abs: full });
    }
  }
  walk(targetPath, "");
  return out;
}

function stripCommentsAndBlank(text, ext) {
  return text
    .split(/\r?\n/)
    .map((line) => {
      if (ext === ".py") return line.replace(/#.*$/, "").trim();
      if (ext === ".js" || ext === ".mjs" || ext === ".ts") return line.replace(/\/\/.*$/, "").trim();
      return line.trim();
    })
    .filter(Boolean)
    .join("\n");
}

function collectHistoricalHashes(outDir) {
  const hashes = new Map();
  if (!outDir || !fs.existsSync(outDir)) return hashes;
  const candRoot = path.join(outDir, "candidates");
  if (fs.existsSync(candRoot)) {
    for (const entry of fs.readdirSync(candRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const score = readJson(path.join(candRoot, entry.name, "score.json"));
      if (score?.harness_sha256) hashes.set(score.harness_sha256, `${entry.name} (${score.name ?? ""})`);
    }
  }
  for (const row of readJsonl(path.join(outDir, "evolution_summary.jsonl"))) {
    if (row.harness_sha256 && !hashes.has(row.harness_sha256)) {
      hashes.set(row.harness_sha256, `iter${row.iteration}/${row.name}`);
    }
  }
  return hashes;
}

/**
 * Validate Level 2 stateless Target runtime hooks (`hooks/mh-target/`).
 * Returns `{ status: "skipped" | "pass" | "fail", errors: string[], warnings: string[] }`.
 */
export function validateTargetHooks(candidateRoot, files) {
  const hookFiles = files.filter((f) => f.rel === "hooks" || f.rel.startsWith("hooks/"));
  if (hookFiles.length === 0) {
    return { status: "skipped", errors: [], warnings: [] };
  }

  const hookErrors = [];
  const hookWarnings = [];

  // Only hooks/mh-target/* is permitted so candidates can never overwrite meta-harness-rsi-toolkit guard hooks
  for (const hf of hookFiles) {
    if (!hf.rel.startsWith("hooks/mh-target/")) {
      hookErrors.push(`Target hook path "${hf.rel}" is outside allowed package "hooks/mh-target/"`);
    }
  }

  const manifestFile = hookFiles.find((f) => f.rel === "hooks/mh-target/hooks.json");
  if (!manifestFile) {
    hookErrors.push('Target hook package is missing required "hooks/mh-target/hooks.json"');
    return { status: "fail", errors: hookErrors, warnings: hookWarnings };
  }

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestFile.abs, "utf8"));
  } catch (err) {
    hookErrors.push(`Invalid JSON in hooks/mh-target/hooks.json: ${err.message}`);
    return { status: "fail", errors: hookErrors, warnings: hookWarnings };
  }

  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    hookErrors.push("hooks/mh-target/hooks.json must be a JSON object");
    return { status: "fail", errors: hookErrors, warnings: hookWarnings };
  }

  if (manifest.name !== "mh-target") {
    hookErrors.push(`hooks/mh-target/hooks.json "name" must be "mh-target", got "${manifest.name}"`);
  }
  if (typeof manifest.version !== "string" || !DATED_VERSION_RX.test(manifest.version)) {
    hookErrors.push(`hooks/mh-target/hooks.json "version" must match YYYY.MM.DD.N, got "${manifest.version}"`);
  }
  for (const key of Object.keys(manifest)) {
    if (!ALLOWED_HOOK_MANIFEST_KEYS.has(key)) {
      hookErrors.push(`hooks/mh-target/hooks.json contains disallowed key "${key}"`);
    }
  }

  const hookDirAbs = path.resolve(candidateRoot, "hooks", "mh-target");
  const stopScripts = new Set();
  let declaredCommandCount = 0;

  for (const point of HOOK_POINTS) {
    if (manifest[point] === undefined) continue;
    if (!Array.isArray(manifest[point])) {
      hookErrors.push(`hooks.json "${point}" must be an array`);
      continue;
    }
    for (const item of manifest[point]) {
      if (!item || typeof item !== "object" || typeof item.command !== "string" || !item.command.trim()) {
        hookErrors.push(`hooks.json "${point}" entry must have a non-empty string "command"`);
        continue;
      }
      declaredCommandCount++;
      const cmd = item.command.trim();
      if (cmd.includes("..") || path.isAbsolute(cmd)) {
        hookErrors.push(`hooks.json "${point}" command "${cmd}" must be a relative path inside hooks/mh-target/`);
        continue;
      }
      if (!cmd.endsWith(".mjs") && !cmd.endsWith(".js")) {
        hookErrors.push(`hooks.json "${point}" command "${cmd}" must be a Node ESM script (.mjs or .js)`);
      }
      const resolvedCmd = path.resolve(hookDirAbs, cmd);
      if (!resolvedCmd.startsWith(`${hookDirAbs}${path.sep}`) || !fs.existsSync(resolvedCmd)) {
        hookErrors.push(`hooks.json "${point}" command "${cmd}" does not exist inside hooks/mh-target/`);
      } else if (point === "stop") {
        stopScripts.add(resolvedCmd);
      }
      if (item.timeout !== undefined) {
        if (typeof item.timeout !== "number" || !Number.isFinite(item.timeout) || item.timeout <= 0 || item.timeout > 30) {
          hookErrors.push(`hooks.json "${point}" timeout for "${cmd}" must be a number in (0, 30], got ${item.timeout}`);
        }
      }
    }
  }

  if (declaredCommandCount === 0) {
    hookErrors.push("hooks/mh-target/hooks.json declares no hook commands (pre_tool_use, stop, or user_prompt)");
  }

  // Static safety & statelessness audit of every JS/MJS hook script
  for (const hf of hookFiles) {
    if (!hf.rel.startsWith("hooks/mh-target/") || hf.rel.endsWith("hooks.json")) continue;
    if (!hf.rel.endsWith(".mjs") && !hf.rel.endsWith(".js")) continue;
    const text = fs.readFileSync(hf.abs, "utf8");

    // 1. Disallow non-builtin bare npm imports
    let m;
    EXTERNAL_IMPORT_RX.lastIndex = 0;
    while ((m = EXTERNAL_IMPORT_RX.exec(text)) !== null) {
      const spec = m[1];
      if (!spec.startsWith("node:")) {
        hookErrors.push(`${hf.rel}: external package import "${spec}" not allowed in Target hooks (use node:* built-ins only)`);
      }
    }

    // 2. Statelessness enforcement (never mutate agent_state / STATE / workspace)
    if (FS_WRITE_RX.test(text)) {
      if (FORBIDDEN_STATE_WRITE_TARGET_RX.test(text)) {
        hookErrors.push(
          `${hf.rel}: Target hook performs filesystem writes referencing protected Agent State paths (must be stateless w.r.t. STATE)`,
        );
      }
      if (!TMP_STORAGE_RX.test(text)) {
        hookErrors.push(
          `${hf.rel}: Target hook performs filesystem writes without targeting os.tmpdir() or /tmp/ (stateless contract violated)`,
        );
      }
    }

    // 3. Disallow detached background daemon spawning
    if (/\bdetached\s*:\s*true\b/.test(text)) {
      hookErrors.push(`${hf.rel}: Target hook may not spawn detached background processes`);
    }

    // 4. Bounded termination check on stop hooks emitting "continue"
    if (stopScripts.has(path.resolve(hf.abs)) && STOP_CONTINUE_RX.test(text)) {
      if (!BOUND_IDENTIFIER_RX.test(text) || !COMPARISON_RX.test(text)) {
        hookErrors.push(
          `${hf.rel}: Unbounded stop hook emits "continue" without an explicit numeric retry/count cap (max_continues <= 2 required)`,
        );
      }
    }
  }

  return {
    status: hookErrors.length === 0 ? "pass" : "fail",
    errors: hookErrors,
    warnings: hookWarnings,
  };
}

export function validateCandidate({
  outDir = null,
  candidatePath,
  mode = "state",
  basedOnPath = null,
  caseIds = [],
  forbiddenTerms = [],
  pythonClass = null,
}) {
  const errors = [];
  const warnings = [];
  const checks = {};

  const abs = path.resolve(candidatePath);
  if (!fs.existsSync(abs)) {
    return { valid: false, sha256: null, errors: [`Candidate path does not exist: ${abs}`], warnings, checks };
  }

  const stat = fs.statSync(abs);
  const files = collectTextFiles(abs);
  if (files.length === 0) {
    errors.push("Candidate contains no files");
    return { valid: false, sha256: null, errors, warnings, checks };
  }

  const digest = stat.isDirectory() ? sha256Dir(abs) : sha256File(abs);
  checks.presence = "pass";

  // 1. Structure & syntax check
  if (mode === "state") {
    const harnessFile = stat.isFile()
      ? abs
      : files.find((f) => f.rel === "harness.md")?.abs ?? files.find((f) => f.rel.endsWith("harness.md"))?.abs;
    if (!harnessFile) {
      errors.push("State-mode candidate must contain harness.md");
    } else {
      const content = fs.readFileSync(harnessFile, "utf8");
      if (!content.trim()) errors.push("harness.md is empty");
      for (const h of REQUIRED_STATE_HEADINGS) {
        if (!content.includes(h)) errors.push(`harness.md missing required section: "${h}"`);
      }
    }
    // Validate any nested sub-skills under skills/mh-*/SKILL.md
    for (const f of files) {
      if (/^skills\/[^/]+\/SKILL\.md$/.test(f.rel)) {
        if (!/^skills\/mh-[a-z0-9-]+\/SKILL\.md$/.test(f.rel)) {
          errors.push(`Nested sub-skill "${f.rel}" must match skills/mh-<topic>/SKILL.md`);
        } else {
          const skText = fs.readFileSync(f.abs, "utf8");
          if (!/^---\r?\n[\s\S]*?\bname:\s*\S+[\s\S]*?\bdescription:\s*\S+[\s\S]*?\r?\n---/.test(skText)) {
            errors.push(`Nested sub-skill "${f.rel}" is missing valid YAML frontmatter (name + description)`);
          }
        }
      }
      if (f.rel.endsWith(".mjs") || f.rel.endsWith(".js")) {
        try {
          execFileSync(process.execPath, ["--check", f.abs], { stdio: "pipe", timeout: 10_000 });
        } catch (err) {
          errors.push(`JS syntax error in ${f.rel}: ${String(err.stderr || err.message).slice(0, 240)}`);
        }
      } else if (f.rel.endsWith(".py")) {
        try {
          execFileSync("python3", ["-m", "py_compile", f.abs], { stdio: "pipe", timeout: 10_000 });
        } catch (err) {
          errors.push(`Python syntax error in ${f.rel}: ${String(err.stderr || err.message).slice(0, 240)}`);
        }
      }
    }
    checks.structure = errors.length === 0 ? "pass" : "fail";
  } else if (mode === "source") {
    const pyFiles = files.filter((f) => f.rel.endsWith(".py"));
    const jsFiles = files.filter((f) => f.rel.endsWith(".mjs") || f.rel.endsWith(".js"));
    for (const pf of pyFiles) {
      try {
        execFileSync("python3", ["-m", "py_compile", pf.abs], { stdio: "pipe", timeout: 15_000 });
      } catch (err) {
        errors.push(`Python compile failed for ${pf.rel}: ${String(err.stderr || err.message).slice(0, 240)}`);
      }
      if (pythonClass) {
        const src = fs.readFileSync(pf.abs, "utf8");
        const classRx = new RegExp(`^\\s*class\\s+${pythonClass}\\b`, "m");
        if (!classRx.test(src)) {
          errors.push(`Source file ${pf.rel} does not define required class \`${pythonClass}\``);
        }
      }
    }
    for (const jf of jsFiles) {
      try {
        execFileSync(process.execPath, ["--check", jf.abs], { stdio: "pipe", timeout: 10_000 });
      } catch (err) {
        errors.push(`JS syntax error in ${jf.rel}: ${String(err.stderr || err.message).slice(0, 240)}`);
      }
    }
    if (pyFiles.length === 0 && jsFiles.length === 0 && files.every((f) => !f.rel.endsWith(".ts"))) {
      warnings.push("Source-mode candidate has no .py, .js, .mjs, or .ts files");
    }
    checks.structure = errors.length === 0 ? "pass" : "fail";
  }

  // 2. Global SHA-256 deduplication
  const prior = collectHistoricalHashes(outDir);
  if (prior.has(digest)) {
    errors.push(`Duplicate candidate: SHA-256 ${digest.slice(0, 12)} already exists as ${prior.get(digest)}`);
    checks.dedup = "fail";
  } else {
    checks.dedup = "pass";
  }

  // 3. Anti-leakage & runtime immutability scan across every file in candidate
  const leakageHits = [];
  const tamperHits = [];
  for (const f of files) {
    const text = fs.readFileSync(f.abs, "utf8");
    if (text.includes("\r\n")) warnings.push(`${f.rel} contains CRLF line endings (normalize to LF)`);
    for (const rule of UNIVERSAL_FORBIDDEN) {
      if (rule.pattern.test(text)) {
        leakageHits.push(`${f.rel}: matched forbidden pattern [${rule.label}]`);
      }
    }
    for (const cid of caseIds) {
      if (!cid || cid.length < 3) continue;
      if (text.toLowerCase().includes(cid.toLowerCase())) {
        leakageHits.push(`${f.rel}: mentions literal case_id "${cid}"`);
      }
    }
    for (const term of forbiddenTerms) {
      if (!term || term.length < 3) continue;
      if (text.toLowerCase().includes(term.toLowerCase())) {
        leakageHits.push(`${f.rel}: mentions forbidden term "${term}"`);
      }
    }
    for (const rule of RUNTIME_TAMPER_PATTERNS) {
      if (rule.pattern.test(text)) {
        tamperHits.push(`${f.rel}: runtime/credential tampering [${rule.label}]`);
      }
    }
  }
  if (leakageHits.length > 0) {
    errors.push(...leakageHits.map((h) => `Anti-leakage violation: ${h}`));
    checks.anti_leakage = "fail";
  } else {
    checks.anti_leakage = "pass";
  }
  if (tamperHits.length > 0) {
    errors.push(...tamperHits.map((h) => `Runtime guard violation: ${h}`));
    checks.runtime_guard = "fail";
  } else {
    checks.runtime_guard = "pass";
  }

  // 4. Gate #7: Level 2 Target Hook Safety (statelessness + schema + bounded stop)
  if (mode === "state" && stat.isDirectory()) {
    const hookCheck = validateTargetHooks(abs, files);
    checks.target_hook_safety = hookCheck.status;
    errors.push(...hookCheck.errors.map((e) => `Target hook safety violation: ${e}`));
    warnings.push(...hookCheck.warnings);
  } else {
    checks.target_hook_safety = "skipped";
  }

  // 5. Substantive diff check against based_on
  if (basedOnPath && fs.existsSync(path.resolve(basedOnPath))) {
    const baseAbs = path.resolve(basedOnPath);
    if (stat.isFile() && fs.statSync(baseAbs).isFile()) {
      const ext = path.extname(abs);
      const normCand = stripCommentsAndBlank(fs.readFileSync(abs, "utf8"), ext);
      const normBase = stripCommentsAndBlank(fs.readFileSync(baseAbs, "utf8"), ext);
      if (normCand === normBase) {
        errors.push("No substantive change relative to based_on (empty, whitespace-only, or comment-only diff)");
        checks.substantive_diff = "fail";
      } else {
        checks.substantive_diff = "pass";
      }
    } else if (stat.isDirectory() && fs.statSync(baseAbs).isDirectory()) {
      if (sha256Dir(abs) === sha256Dir(baseAbs)) {
        errors.push("Candidate directory is byte-identical to based_on");
        checks.substantive_diff = "fail";
      } else {
        checks.substantive_diff = "pass";
      }
    } else if (stat.isDirectory() && fs.statSync(baseAbs).isFile()) {
      // Upgraded single-file H0 to multi-component bundle -> substantive unless identical single harness.md
      if (files.length === 1 && files[0].rel === "harness.md") {
        const normCand = stripCommentsAndBlank(fs.readFileSync(files[0].abs, "utf8"), ".md");
        const normBase = stripCommentsAndBlank(fs.readFileSync(baseAbs, "utf8"), ".md");
        if (normCand === normBase) {
          errors.push("No substantive change relative to based_on");
          checks.substantive_diff = "fail";
        } else {
          checks.substantive_diff = "pass";
        }
      } else {
        checks.substantive_diff = "pass";
      }
    }
  } else {
    checks.substantive_diff = "skipped";
  }

  return {
    valid: errors.length === 0,
    sha256: digest,
    mode,
    files_checked: files.length,
    checks,
    errors,
    warnings,
  };
}

function main() {
  const [sub, ...rest] = process.argv.slice(2);
  const { flags } = parseArgs(rest);
  if (sub !== "check" || !flags.candidate) {
    console.error(
      "Usage: node mh-validate.mjs check --candidate <path> [--out <OUT_DIR>] [--mode state|source] [--based-on <path>] [--case-ids a,b] [--forbidden-terms x,y] [--python-class AgentHarness]",
    );
    process.exit(1);
  }
  const result = validateCandidate({
    outDir: typeof flags.out === "string" ? path.resolve(flags.out) : null,
    candidatePath: String(flags.candidate),
    mode: typeof flags.mode === "string" ? flags.mode : "state",
    basedOnPath: typeof flags["based-on"] === "string" ? flags["based-on"] : null,
    caseIds: typeof flags["case-ids"] === "string" ? flags["case-ids"].split(",").map((s) => s.trim()).filter(Boolean) : [],
    forbiddenTerms:
      typeof flags["forbidden-terms"] === "string"
        ? flags["forbidden-terms"].split(",").map((s) => s.trim()).filter(Boolean)
        : [],
    pythonClass: typeof flags["python-class"] === "string" ? flags["python-class"] : null,
  });
  console.log(JSON.stringify(result, null, 2));
  if (!result.valid) process.exit(2);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
