#!/usr/bin/env node
/**
 * mh-trace.mjs — Unified PenguinHarness & Harbor Execution Trace Miner.
 *
 * Parses both:
 *   1. PenguinHarness root JSONL traces (`TARGET/traces/* /<session_id>_*.jsonl`)
 *   2. Harbor trial/job directories (`result.json` + `agent/trajectory.json`)
 *
 * Extracts exact token/cost/turn metrics, clusters failure modes
 * (no_tool_call_loop, context_length_exceeded, agent_timeout, tmux_exit_crash,
 * verification_spiral, redundant_command_loop, rate_limit, tool_error_burst),
 * and emits compact diagnostic excerpts for the Proposer without lossy pre-summarization.
 */
import fs from "node:fs";
import path from "node:path";
import { parseArgs, readJson, readJsonl, roundTo } from "./lib.mjs";

/** Inspect a single PenguinHarness root JSONL trace file. */
export function parsePenguinTrace(traceFile) {
  const rows = readJsonl(traceFile);
  let sessionId = path.basename(traceFile).split("_")[0];
  let provider = null;
  let modelId = null;
  let workspace = null;
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let cacheCreationTokens = 0;
  let outputTokens = 0;
  let lastTurnContext = null;
  let costUsd = null;
  let turns = 0;
  let requestTurns = 0;
  let toolErrors = 0;
  const toolCounts = {};
  const cmdHistory = [];
  const failureTags = new Set();
  const excerpts = [];

  for (const row of rows) {
    const type = row.type ?? row.event_type ?? "";
    const payload = row.payload ?? row;
    const ptype = payload.type ?? type;

    if (type === "session_meta" || ptype === "session_meta") {
      sessionId = payload.session_id ?? sessionId;
      provider = payload.provider ?? provider;
      modelId = payload.model_id ?? payload.model ?? modelId;
      workspace = payload.workspace ?? workspace;
    }

    if (ptype === "request_end") {
      requestTurns++;
    }

    if (ptype === "token_usage" || payload.usage) {
      const u = payload.request ?? payload.usage ?? payload;
      const inp = Number(u.input_tokens ?? u.prompt_tokens ?? u.input ?? 0);
      const cr = Number(u.cache_read_input_tokens ?? u.cached_tokens ?? u.cache_read ?? 0);
      const cc = Number(u.cache_creation_input_tokens ?? u.cache_write ?? 0);
      const out = Number(u.output_tokens ?? u.completion_tokens ?? u.output ?? 0);
      if (inp || cr || cc) {
        inputTokens += inp;
        cacheReadTokens += cr;
        cacheCreationTokens += cc;
        lastTurnContext = inp + cr + cc;
      }
      if (out) outputTokens += out;
      if (typeof u.cost_usd === "number") costUsd = (costUsd ?? 0) + u.cost_usd;
    }

    if (ptype === "model_msg" || (type === "model_msg" && ptype !== "tool_call_output")) {
      if (ptype !== "thinking") turns++;
      const text = String(payload.text ?? payload.content ?? "");
      if (/context.?length|too many tokens|maximum context/i.test(text)) {
        failureTags.add("context_length_exceeded");
      }
    }

    if (ptype === "tool_call") {
      const name = String(payload.name ?? payload.tool_name ?? "unknown");
      toolCounts[name] = (toolCounts[name] ?? 0) + 1;
      const argsStr = typeof payload.arguments === "string" ? payload.arguments : JSON.stringify(payload.arguments ?? {});
      if (name === "exec_command" || name === "Bash" || name === "bash") {
        cmdHistory.push(argsStr.slice(0, 140));
      }
    }

    if (ptype === "tool_result" || ptype === "tool_call_output") {
      const isErr = Boolean(payload.is_error || payload.error);
      const body = String(payload.output ?? payload.content ?? payload.error ?? "");
      if (isErr || /error|exception|traceback|exit code [1-9]/i.test(body.slice(0, 300))) {
        toolErrors++;
        if (excerpts.length < 4) {
          excerpts.push({ kind: "tool_error", preview: body.slice(0, 260) });
        }
      }
    }
  }

  // Detect redundant repeated command loops
  const cmdFreq = new Map();
  for (const c of cmdHistory) cmdFreq.set(c, (cmdFreq.get(c) ?? 0) + 1);
  if ([...cmdFreq.values()].some((n) => n >= 4)) failureTags.add("redundant_command_loop");
  if (toolErrors >= 5) failureTags.add("tool_error_burst");

  return {
    source_kind: "penguin_jsonl",
    path: traceFile,
    session_id: sessionId,
    provider,
    model_id: modelId,
    workspace,
    n_turns: requestTurns > 0 ? requestTurns : turns,
    n_input_tokens: inputTokens || null,
    n_cache_tokens: cacheReadTokens + cacheCreationTokens || null,
    n_output_tokens: outputTokens || null,
    context_tokens: lastTurnContext ?? (inputTokens || null),
    cost_usd: costUsd !== null ? roundTo(costUsd, 6) : null,
    tool_counts: toolCounts,
    tool_errors: toolErrors,
    failure_modes: [...failureTags].sort(),
    excerpts,
  };
}

/** Find embedded PenguinHarness JSONL traces inside a Harbor `penguin_agent` trial (`agent/penguin/traces/`). */
function findEmbeddedPenguinTraces(trialDir) {
  const root = path.join(trialDir, "agent", "penguin", "traces");
  if (!fs.existsSync(root)) return [];
  const out = [];
  function walk(cur) {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(full);
    }
  }
  walk(root);
  return out;
}

/** Inspect a single Harbor trial directory (`<task>__<hash>/`). */
export function parseHarborTrial(trialDir) {
  const resultPath = path.join(trialDir, "result.json");
  const trajPath = path.join(trialDir, "agent", "trajectory.json");
  const outcomePath = path.join(trialDir, "agent", "penguin-outcome.json");
  const r = readJson(resultPath) ?? {};
  const taskId = String(r.task_name ?? path.basename(trialDir).split("__")[0]);
  const vr = r.verifier_result ?? {};
  const reward = vr.rewards?.reward ?? null;
  const numericReward = reward !== null && Number.isFinite(Number(reward)) ? Number(reward) : 0;
  const score = reward !== null ? roundTo(numericReward <= 1 ? numericReward * 100 : numericReward, 4) : 0;
  const passed = score >= 100;
  const exc = r.exception_info ?? null;
  const ar = r.agent_result ?? {};
  const md = ar.metadata ?? {};

  const failureTags = new Set();
  const excerpts = [];

  if (exc) {
    const etype = String(exc.exception_type ?? "");
    const emsg = String(exc.exception_message ?? "");
    if (/ContextLengthExceeded/i.test(etype) || /context length/i.test(emsg)) failureTags.add("context_length_exceeded");
    else if (/AgentTimeout/i.test(etype)) failureTags.add("agent_timeout");
    else if (/VerifierTimeout/i.test(etype)) failureTags.add("verifier_timeout");
    else if (/RateLimit|Throttling|429|Too many tokens/i.test(`${etype} ${emsg}`)) failureTags.add("rate_limit");
    else if (/tmux send-keys|no server running/i.test(emsg)) failureTags.add("tmux_exit_crash");
    else failureTags.add(`exception:${etype || "unknown"}`);
    excerpts.push({ kind: "exception", preview: `${etype}: ${emsg.slice(0, 260)}` });
  }

  // Inspect penguin_agent outcome metadata when present (Harbor PenguinAgent adapter)
  const outcome = readJson(outcomePath);
  if (outcome) {
    if (outcome.status === "timeout" || outcome.soft_timeout) failureTags.add("agent_timeout");
    else if (outcome.status === "aborted") failureTags.add("agent_aborted");
    else if (outcome.status === "server_failed" || outcome.status === "config_failed") failureTags.add(outcome.status);
  }
  if (md.max_turns_reached) failureTags.add("max_turns_reached");

  let nTurns = md.n_episodes ?? null;
  let noToolCalls = 0;
  let verifyCmds = 0;
  if (fs.existsSync(trajPath)) {
    const traj = readJson(trajPath);
    const steps = Array.isArray(traj?.steps) ? traj.steps : Array.isArray(traj) ? traj : [];
    if (nTurns === null && steps.length > 0) nTurns = steps.length;
    const seenCmds = new Map();
    for (const s of steps) {
      const msg = String(s.observation ?? s.message ?? s.content ?? "");
      if (/contained no tool calls/i.test(msg)) noToolCalls++;
      const tcs = Array.isArray(s.tool_calls) ? s.tool_calls : [];
      for (const tc of tcs) {
        const ks = String(tc?.arguments?.keystrokes ?? tc?.input?.command ?? "");
        if (ks.trim()) {
          const norm = ks.trim().slice(0, 120);
          seenCmds.set(norm, (seenCmds.get(norm) ?? 0) + 1);
          if (/VERIFICATION|QA ENGINEER|TEST ENGINEER|FINAL CHECK/i.test(ks)) verifyCmds++;
        }
      }
    }
    if (noToolCalls >= 5) failureTags.add("no_tool_call_loop");
    if (verifyCmds >= 4) failureTags.add("verification_spiral");
    if ([...seenCmds.values()].some((c) => c >= 4)) failureTags.add("redundant_command_loop");
  }

  // Also mine embedded PenguinHarness JSONL traces from penguin_agent:PenguinAgent Harbor trials
  const embeddedTraces = findEmbeddedPenguinTraces(trialDir);
  let embeddedTurns = 0;
  for (const tf of embeddedTraces) {
    const pt = parsePenguinTrace(tf);
    embeddedTurns += pt.n_turns ?? 0;
    for (const fm of pt.failure_modes) failureTags.add(fm);
    for (const ex of pt.excerpts) {
      if (excerpts.length < 4) excerpts.push(ex);
    }
  }
  if (nTurns === null && embeddedTurns > 0) nTurns = embeddedTurns;

  const nIn = ar.n_input_tokens ?? null;
  const nCache = ar.n_cache_tokens ?? null;
  const nOut = ar.n_output_tokens ?? null;

  return {
    source_kind: embeddedTraces.length > 0 ? "harbor_penguin_trial" : "harbor_trial",
    task_id: taskId,
    trial_name: path.basename(trialDir),
    path: trialDir,
    embedded_traces: embeddedTraces.length > 0 ? embeddedTraces : undefined,
    passed,
    reward: numericReward,
    score,
    n_turns: nTurns,
    n_input_tokens: nIn,
    n_cache_tokens: nCache,
    n_output_tokens: nOut,
    context_tokens: nIn !== null ? nIn + (nCache ?? 0) : null,
    cost_usd: typeof ar.cost_usd === "number" ? roundTo(ar.cost_usd, 6) : null,
    no_tool_call_count: noToolCalls,
    failure_modes: [...failureTags].sort(),
    excerpts,
  };
}

/** Inspect a Harbor job directory, Penguin trace file, or `traces.json` manifest. */
export function inspectPath(targetPath, options = {}) {
  const abs = path.resolve(targetPath);
  const stat = fs.statSync(abs);
  let records = [];

  if (stat.isFile() && abs.endsWith(".jsonl")) {
    records = [parsePenguinTrace(abs)];
  } else if (stat.isFile() && abs.endsWith(".json")) {
    const manifest = readJson(abs);
    const items = Array.isArray(manifest) ? manifest : manifest?.cells ?? manifest?.traces ?? [];
    for (const item of items) {
      const p = item.trace_path ?? item.path ?? (Array.isArray(item.trace_paths) ? item.trace_paths[0] : null);
      if (!p || !fs.existsSync(p)) continue;
      const rec = p.endsWith(".jsonl") ? parsePenguinTrace(p) : parseHarborTrial(p);
      records.push({ case_id: item.case_id ?? rec.task_id ?? null, score: item.score ?? rec.score ?? null, ...rec });
    }
  } else if (stat.isDirectory()) {
    if (fs.existsSync(path.join(abs, "result.json")) && path.basename(abs).includes("__")) {
      records = [parseHarborTrial(abs)];
    } else {
      for (const entry of fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
        const full = path.join(abs, entry.name);
        if (entry.isDirectory() && entry.name.includes("__")) {
          records.push(parseHarborTrial(full));
        } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
          records.push(parsePenguinTrace(full));
        }
      }
    }
  }

  // Apply filters
  if (options.caseFilter) {
    records = records.filter((r) => (r.task_id ?? r.case_id ?? "") === options.caseFilter);
  }
  if (options.failedOnly) {
    records = records.filter((r) => r.passed === false || (typeof r.score === "number" && r.score < 100));
  } else if (options.anomaliesOnly) {
    records = records.filter((r) => (r.failure_modes?.length ?? 0) > 0);
  }
  if (options.grep) {
    const rx = new RegExp(options.grep, "i");
    records = records.filter((r) => rx.test(JSON.stringify(r)));
  }

  // Aggregate summary
  const modeCounts = {};
  let totalCost = 0;
  let costKnown = 0;
  let ctxSum = 0;
  let ctxKnown = 0;
  let passedCount = 0;
  for (const r of records) {
    if (r.passed) passedCount++;
    if (typeof r.cost_usd === "number") {
      totalCost += r.cost_usd;
      costKnown++;
    }
    if (typeof r.context_tokens === "number") {
      ctxSum += r.context_tokens;
      ctxKnown++;
    }
    for (const fm of r.failure_modes ?? []) {
      modeCounts[fm] = (modeCounts[fm] ?? 0) + 1;
    }
  }

  const hotspots = [...records]
    .sort((a, b) => (b.cost_usd ?? 0) - (a.cost_usd ?? 0) || (b.n_turns ?? 0) - (a.n_turns ?? 0))
    .slice(0, Number(options.topHotspots ?? 8))
    .map((r) => ({
      id: r.task_id ?? r.case_id ?? r.session_id,
      score: r.score ?? null,
      cost_usd: r.cost_usd ?? null,
      n_turns: r.n_turns ?? null,
      failure_modes: r.failure_modes ?? [],
    }));

  return {
    target: abs,
    total_records: records.length,
    passed_count: passedCount,
    total_cost_usd: costKnown ? roundTo(totalCost, 4) : null,
    mean_context_tokens: ctxKnown ? Math.round(ctxSum / ctxKnown) : null,
    failure_mode_clusters: Object.entries(modeCounts)
      .sort((a, b) => b[1] - a[1])
      .map(([mode, count]) => ({ mode, count })),
    hotspots,
    records,
  };
}

function main() {
  const [sub, ...rest] = process.argv.slice(2);
  const { flags } = parseArgs(rest);
  if (sub !== "inspect" || !flags.path) {
    console.error("Usage: node mh-trace.mjs inspect --path <trace.jsonl|trial_dir|job_dir|traces.json> [--failed-only] [--case <id>] [--grep <regex>] [--format json|md]");
    process.exit(1);
  }
  const summary = inspectPath(flags.path, {
    failedOnly: Boolean(flags["failed-only"]),
    anomaliesOnly: Boolean(flags["anomalies-only"]),
    caseFilter: typeof flags.case === "string" ? flags.case : null,
    grep: typeof flags.grep === "string" ? flags.grep : null,
    topHotspots: flags["top-hotspots"] ?? 8,
  });

  if (flags.format === "md") {
    const lines = [
      `## Trace Failure-Mode Summary (\`${path.basename(summary.target)}\`)`,
      `- **Records**: ${summary.total_records} (passed: ${summary.passed_count})`,
      `- **Total Cost**: ${summary.total_cost_usd !== null ? `$${summary.total_cost_usd.toFixed(2)}` : "n/a"} · **Mean Context Tokens**: ${summary.mean_context_tokens ?? "n/a"}`,
      "",
      "### Failure Mode Clusters",
      ...(summary.failure_mode_clusters.length
        ? summary.failure_mode_clusters.map((c) => `- \`${c.mode}\`: **${c.count}**`)
        : ["- (none detected)"]),
      "",
      "### Top Cost / Turn Hotspots",
      "| Task / Session | Score | Cost | Turns | Failure Modes |",
      "| :--- | :---: | :---: | :---: | :--- |",
      ...summary.hotspots.map(
        (h) => `| \`${h.id}\` | ${h.score ?? "n/a"} | ${h.cost_usd !== null ? `$${h.cost_usd.toFixed(2)}` : "n/a"} | ${h.n_turns ?? "n/a"} | ${(h.failure_modes ?? []).join(", ") || "—"} |`,
      ),
    ];
    console.log(lines.join("\n"));
    return;
  }
  console.log(JSON.stringify(summary, null, 2));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
