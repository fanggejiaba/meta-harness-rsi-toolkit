#!/usr/bin/env node
/**
 * hooks/guard.mjs — Meta-Harness Runtime `pre_tool_use` Anti-Leakage & Table-8 Telemetry Hook.
 *
 * Pure Node ESM (built-in modules only), conforming to PenguinHarness `hooks.md` and RFC-0003:
 *   - Reads one JSON object on stdin (`hook`, `session_id`, `trace_path`, `tool_name`, `arguments`).
 *   - Completely INERT outside an active Meta-Harness Optimizer/Proposer session:
 *     activates ONLY when `META_HARNESS_GUARD_CONFIG` points to a readable JSON config file
 *     or when `.meta-harness-guard.json` exists beside `trace_path` / in `cwd`.
 *   - When active:
 *     1. Hard-denies (`decision: "deny"`) any tool call targeting private rubrics, verifiers,
 *        solutions, `/tests`, `test_outputs`, `.vault.toml`, `scoreboard.yaml`, held-out
 *        `test_benchmark_dir`, or declared immutable baseline/runner files.
 *     2. Automatically logs every allowed read inside `experiment_dir` (`OUT/`) to
 *        `OUT/proposer_access_log.jsonl` categorized for Paper Table 8 (`harness_source`,
 *        `execution_traces`, `score_summaries`, `other`).
 */
import fs from "node:fs";
import path from "node:path";

const ALWAYS_DENY_PATTERNS = [
  { code: "rubric_access", rx: /(?:^|[\s"'`(/\\])rubric(?:\/|\\|\b)/i },
  { code: "verifier_access", rx: /(?:^|[\s"'`(/\\])verifier(?:\/|\\)/i },
  { code: "solution_access", rx: /(?:^|[\s"'`(/\\])solution(?:\/|\\)/i },
  { code: "tests_access", rx: /(?:^|[\s"'`(/\\])\/tests(?:\/|\b)/i },
  { code: "test_outputs_access", rx: /\btest_outputs\b/i },
  { code: "vault_access", rx: /\.vault\.toml\b/i },
  { code: "project_config_access", rx: /\.project_config\.toml\b/i },
  { code: "api_token_access", rx: /\bapi-token\b|\bweb\.db\b/i },
  { code: "demo_task_rubric_access", rx: /(?:^|[\s"'`(/\\])demo-task\.md\b/i },
];

const WRITE_TOOLS = new Set(["write_file", "edit_file", "Write", "Edit", "replace_file_content", "multi_replace_file_content"]);

function loadGuardConfig(payload) {
  const candidates = [];
  if (process.env.META_HARNESS_GUARD_CONFIG) candidates.push(process.env.META_HARNESS_GUARD_CONFIG);
  // Hook script cwd in PenguinHarness is `<agentDir>/agent_state/hooks/<plugin>/`
  candidates.push(path.join(process.cwd(), ".meta-harness-guard.json"));
  candidates.push(path.resolve(process.cwd(), "..", "..", "..", ".meta-harness-guard.json"));
  if (payload.trace_path) {
    const traceDir = path.dirname(payload.trace_path);
    candidates.push(path.join(traceDir, ".meta-harness-guard.json"));
    // trace_path is `<agentDir>/traces/YYYY-MM-DD/<session>.jsonl` -> `../..` is `<agentDir>`
    candidates.push(path.resolve(traceDir, "..", "..", ".meta-harness-guard.json"));
    candidates.push(path.resolve(traceDir, "..", "..", "agent_state", ".meta-harness-guard.json"));
  }

  for (const p of candidates) {
    try {
      if (p && fs.existsSync(p) && fs.statSync(p).isFile()) {
        const cfg = JSON.parse(fs.readFileSync(p, "utf8"));
        if (cfg && cfg.active === true) return cfg;
      }
    } catch {
      // ignore unreadable candidate config
    }
  }
  return null;
}

function classifyAccess(targetPath) {
  const norm = String(targetPath || "").replace(/\\/g, "/");
  if (/score\.json$|frontier_val\.json$|evolution_summary\.jsonl$|attribution\.jsonl$|result\.json$|pending_eval\.json$/i.test(norm)) {
    return "score_summaries";
  }
  if (/\/method\//i.test(norm)) return "other";
  if (/\/traces\.json$|\/traces\/.*\.jsonl$|\.jsonl$|trajectory\.json$|terminus_2\.pane$/i.test(norm)) {
    return "execution_traces";
  }
  if (/harness\.|\/harness_bundle\/|\/agents\/.*\.py$|\/proposals\/|\/candidates\/v\d+\/.*\.(?:md|py|mjs|js|ts|yaml|json)$/i.test(norm)) {
    return "harness_source";
  }
  return "other";
}

function extractTargetStrings(argsObj, rawArgs) {
  const targets = [];
  if (argsObj && typeof argsObj === "object") {
    for (const key of ["path", "file_path", "Path", "TargetFile", "DirectoryPath", "command", "CommandLine", "pattern", "Query", "SearchPath"]) {
      if (typeof argsObj[key] === "string" && argsObj[key].trim()) {
        targets.push(argsObj[key]);
      }
    }
  }
  if (targets.length === 0 && typeof rawArgs === "string" && rawArgs.trim()) {
    targets.push(rawArgs);
  }
  return targets;
}

function appendAccessLog(cfg, record) {
  if (!cfg.experiment_dir) return;
  try {
    const logPath = path.join(cfg.experiment_dir, "proposer_access_log.jsonl");
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(logPath, `${JSON.stringify(record)}\n`, "utf8");
  } catch {
    // telemetry write failure must never break the hook contract
  }
}

export function evaluateHookEvent(payload, configOverride = undefined) {
  if (!payload || payload.hook !== "pre_tool_use") return null;
  const cfg = configOverride !== undefined ? configOverride : loadGuardConfig(payload);
  if (!cfg) return null; // Inert outside active Meta-Harness sessions

  const toolName = String(payload.tool_name ?? "");
  const rawArgs = typeof payload.arguments === "string" ? payload.arguments : JSON.stringify(payload.arguments ?? {});
  let argsObj = null;
  try {
    argsObj = typeof payload.arguments === "string" ? JSON.parse(payload.arguments) : payload.arguments;
  } catch {
    argsObj = null;
  }

  const targets = extractTargetStrings(argsObj, rawArgs);
  const combined = targets.join(" ");
  const ts = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

  // 1. Always-deny leakage patterns (rubrics, verifiers, solutions, credentials)
  // Strip benign exclusion flags (e.g. `tar --exclude=.vault.toml`, `find -not -path '*/.vault.toml'`)
  // so snapshot & listing commands that explicitly exclude `.vault.toml` are not false-flagged.
  const sanitized = combined.replace(
    /(?:--exclude(?:=|\s+)|(?:-not\s+|-!|\!)\s*(?:-path|-name)\s+)["']?[^"'\s]*\.vault\.toml["']?/gi,
    "",
  );
  for (const rule of ALWAYS_DENY_PATTERNS) {
    if (rule.rx.test(sanitized)) {
      const reason = `Meta-Harness anti-leakage guard blocked ${toolName} (${rule.code}): Proposer/Optimizer may not access private rubrics, verifiers, solutions, or credentials.`;
      appendAccessLog(cfg, {
        ts_utc: ts,
        session_id: payload.session_id ?? null,
        iteration: cfg.iteration ?? null,
        tool_name: toolName,
        decision: "deny",
        rule: rule.code,
        target_path: targets[0] ?? "",
      });
      return { decision: "deny", reason, output: { guard: "meta-harness", rule: rule.code } };
    }
  }

  // 2. Deny held-out test benchmark paths
  const heldOut = Array.isArray(cfg.held_out_paths) ? cfg.held_out_paths : [];
  for (const hp of heldOut) {
    if (!hp) continue;
    const normHp = path.resolve(String(hp));
    for (const t of targets) {
      if (t.includes(String(hp)) || t.includes(normHp)) {
        const reason = `Meta-Harness anti-leakage guard blocked ${toolName}: access to held-out test benchmark "${hp}" is strictly forbidden during search.`;
        appendAccessLog(cfg, {
          ts_utc: ts,
          session_id: payload.session_id ?? null,
          iteration: cfg.iteration ?? null,
          tool_name: toolName,
          decision: "deny",
          rule: "held_out_benchmark",
          target_path: t,
        });
        return { decision: "deny", reason, output: { guard: "meta-harness", rule: "held_out_benchmark" } };
      }
    }
  }

  // 3. Deny writes to immutable files (baselines, runner scripts, Target system_config)
  if (WRITE_TOOLS.has(toolName)) {
    const immutables = Array.isArray(cfg.immutable_paths) ? cfg.immutable_paths : [];
    for (const imp of immutables) {
      if (!imp) continue;
      for (const t of targets) {
        if (t.includes(String(imp))) {
          const reason = `Meta-Harness immutability guard blocked ${toolName} on protected file "${imp}".`;
          appendAccessLog(cfg, {
            ts_utc: ts,
            session_id: payload.session_id ?? null,
            iteration: cfg.iteration ?? null,
            tool_name: toolName,
            decision: "deny",
            rule: "immutable_file",
            target_path: t,
          });
          return { decision: "deny", reason, output: { guard: "meta-harness", rule: "immutable_file" } };
        }
      }
    }
  }

  // 4. Allowed access telemetry for Paper Table 8 (when touching experiment_dir or trace roots)
  const expDir = cfg.experiment_dir ? path.resolve(String(cfg.experiment_dir)) : null;
  const primaryTarget = targets[0] ?? "";
  const inScope =
    (expDir && primaryTarget.includes(expDir)) ||
    /candidates\/v\d+\/|frontier_val\.json|evolution_summary\.jsonl|trajectory\.json|traces\/.*\.jsonl/i.test(primaryTarget);
  if (inScope) {
    appendAccessLog(cfg, {
      ts_utc: ts,
      session_id: payload.session_id ?? null,
      iteration: cfg.iteration ?? null,
      tool_name: toolName,
      decision: "allow",
      category: classifyAccess(primaryTarget),
      target_path: primaryTarget,
    });
  }

  // Return null = "no opinion" (leaves normal approval policy untouched)
  return null;
}

async function runCli() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return;
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return;
  }
  const decision = evaluateHookEvent(payload);
  if (decision) {
    process.stdout.write(`${JSON.stringify(decision)}\n`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  void runCli();
}
