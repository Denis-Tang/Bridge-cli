#!/usr/bin/env node
// Offline only. Check the reported metrics and path syntax, never open evidence
// or echo free text. Provider provenance and pre-gates require separate review.
import { readFileSync } from "node:fs";
import schema from "../docs/REAL-PROVIDER-AB-RESULT-TEMPLATE.json" with { type: "json" };
import { syntheticReport } from "./ab-demo.mjs";

const MODES = schema.properties.runs.items.properties.mode.enum;
const THRESHOLD = 0.30;
const CORRECTNESS_PASS_MAP = {
  runStatus: "completed",
  stageStatus: "completed",
  allTasksMerged: true,
  targetBranchContentCorrect: true,
  hasConflict: false,
  hasPaused: false,
  hasWaitingDecision: false,
  hasMergeBlocked: false,
  hasLeftoverWorktree: false,
};

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const isCount = (v) => Number.isSafeInteger(v) && v >= 0;

function isDateTime(value) {
  const match = /^(\d{4}-\d\d-\d\d)T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i.exec(value);
  // Date.parse normalizes invalid dates like Feb 30. Verify the local calendar
  // date separately so a legitimate timezone offset can cross a day boundary.
  return match && Number.isFinite(Date.parse(value)) && new Date(match[1]).toISOString().slice(0, 10) === match[1];
}

// Use the checked-in template as the single source for required fields,
// allowed values and path patterns. Only its small set of schema keywords is
// needed here so the validator still runs before npm ci.
function validate(value, rule, path, fail) {
  const invalid = () => fail(path || "/", "missing_or_invalid");
  if (rule.enum && !rule.enum.includes(value)) return invalid();
  switch (rule.type) {
    case "object":
      if (!isObject(value)) return invalid();
      if (!rule.additionalProperties && Object.keys(value).some((key) => !Object.hasOwn(rule.properties, key))) {
        fail(path || "/", "schema_violation"); // never print an unknown key
      }
      for (const key of Object.keys(rule.properties)) {
        if (!Object.hasOwn(value, key) && !rule.required.includes(key)) continue;
        validate(value[key], rule.properties[key], path + "/" + key, fail);
      }
      break;
    case "array":
      if (!Array.isArray(value)) return invalid();
      if (value.length < rule.minItems) fail(path, path === "/runs" ? "insufficient_repeats" : "missing_or_invalid");
      value.forEach((item, i) => validate(item, rule.items, path + "[" + i + "]", fail));
      break;
    case "string":
      if (typeof value !== "string" || !value.trim() || value.length < rule.minLength || value.length > rule.maxLength ||
          (rule.pattern && (!new RegExp(rule.pattern).test(value) || value.includes("//"))) ||
          (rule.format === "date-time" && !isDateTime(value))) invalid();
      break;
    case "integer":
      if (!Number.isSafeInteger(value) || value < rule.minimum) invalid();
      break;
    case "number":
      if (!Number.isFinite(value) || value < rule.minimum) invalid();
      break;
    case "boolean":
      if (typeof value !== "boolean") invalid();
      break;
    default:
      fail(path, "schema_violation");
  }
}

function median(sorted) {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : sorted[mid - 1] / 2 + sorted[mid] / 2;
}

// Never drop a failed run or substitute zero for absent or unverified data.
function stats(runs, get, check = isCount) {
  const values = runs.map(get);
  if (!values.length || !values.every(check)) return null;
  values.sort((a, b) => a - b);
  return { median: median(values), min: values[0], max: values.at(-1) };
}

function summarize(group, classification) {
  const runs = group.filter((r) => r.correctness?.runStatus !== "cancelled");
  const usage = (provider, key) => stats(runs, (r) =>
    classification && r.usage?.[provider]?.status === classification ? r.usage[provider][key] : null);
  return {
    repeats: group.length,
    failed: runs.filter((r) => Object.entries(CORRECTNESS_PASS_MAP).some(([k, v]) => r.correctness?.[k] !== v)).length,
    cancelled: group.length - runs.length,
    wallTimeMs: stats(runs, (r) => r.timing?.wallTimeMs),
    retryCount: stats(runs, (r) => r.timing?.retryCount),
    failureCount: stats(runs, (r) => r.timing?.failureCount),
    recoveryTimeMs: stats(runs, (r) => r.timing?.recoveryTimeMs),
    codexInputTokens: usage("codex", "inputTokens"),
    codexOutputTokens: usage("codex", "outputTokens"),
    codexCacheTokens: usage("codex", "cacheTokens"),
    codexCallCount: usage("codex", "callCount"),
    piInputTokens: usage("pi", "inputTokens"),
    piOutputTokens: usage("pi", "outputTokens"),
    piCacheTokens: usage("pi", "cacheTokens"),
    totalTokens: stats(runs, (r) => classification && r.usage?.totalTokensStatus === classification ? r.usage.totalTokens : null),
    weightedCost: stats(runs, (r) => classification && r.cost?.status === classification ? r.cost.weightedCost : null, (v) => Number.isFinite(v) && v >= 0),
  };
}

function compare(report, demo) {
  const failures = [];
  const runs = Array.isArray(report?.runs) ? report.runs : [];
  const fail = (path, category) => {
    const match = /^\/runs\[(\d+)\]/.exec(path);
    const run = match && runs[match[1]];
    const mode = MODES.includes(run?.mode) ? run.mode : null;
    const repeat = isCount(run?.repeatNumber) ? run.repeatNumber : null;
    failures.push({ mode, repeat, path, category });
  };
  validate(report, schema, "", fail);
  const classification = report?.reportMeta?.dataClassification;
  const dataClassification = ["confirmed", "synthetic"].includes(classification) ? classification : null;
  const modes = {};
  const runIds = new Set();
  const rounds = new Set();
  const first = runs.find(isObject);
  for (const [i, run] of runs.entries()) {
    if (!isObject(run)) continue;
    const prefix = "/runs[" + i + "]";
    if (runIds.has(run.runId)) fail(prefix + "/runId", "duplicate_run");
    runIds.add(run.runId);
    if (MODES.includes(run.mode) && isCount(run.repeatNumber)) {
      const key = run.mode + "/" + run.repeatNumber;
      if (rounds.has(key)) fail(prefix + "/repeatNumber", "duplicate_repeat");
      rounds.add(key);
    }
    for (const key of ["taskFingerprint", "qualityGateFingerprint", "acceptanceFingerprint"]) {
      if (run[key] !== first[key]) fail(prefix + "/" + key, "fingerprint_mismatch");
    }
    for (const key of ["model", "providerVersion"]) {
      if (run.modelInfo?.[key] !== first.modelInfo?.[key]) fail(prefix + "/modelInfo/" + key, "cross_mode_inconsistency");
    }
    const { codex, pi, totalTokens, totalTokensStatus } = run.usage ?? {};
    if (codex?.callCount === 0 && [codex.inputTokens, codex.outputTokens, codex.cacheTokens].some((v) => isCount(v) && v > 0)) {
      fail(prefix + "/usage/codex/callCount", "inconsistent_calls");
    }
    // Cached tokens may already be included in input. Only enforce the lower bound.
    const counts = [codex?.inputTokens, codex?.outputTokens, pi?.inputTokens, pi?.outputTokens];
    if (isCount(totalTokens) && counts.every(isCount) && totalTokens < counts.reduce((a, b) => a + b)) {
      fail(prefix + "/usage/totalTokens", "inconsistent_total");
    }
    const labels = [codex?.status, pi?.status, totalTokensStatus, run.cost?.status];
    if (new Set(labels).size > 1) fail(prefix + "/usage/*/status", "token_classification_mixed");
    else if (labels[0] !== dataClassification) fail(prefix + "/usage/*/status", "token_classification_mismatch");
  }
  for (const mode of MODES) {
    const group = runs.filter((run) => run?.mode === mode);
    modes[mode] = summarize(group, dataClassification);
    if (group.length < 3) fail("/runs/" + mode, group.length ? "insufficient_repeats" : "missing_mode");
    // Unique positive repeat numbers within 1..n are contiguous in any order.
    if (group.some((r) => isCount(r.repeatNumber) && r.repeatNumber > group.length)) {
      fail("/runs/" + mode + "/repeatNumber", "missing_repeat");
    }
  }

  // Report failed/cancelled rounds but never award an efficiency pass on them.
  const comparable = failures.length === 0;
  for (const [i, run] of runs.entries()) {
    if (!isObject(run)) continue;
    for (const [key, expected] of Object.entries(CORRECTNESS_PASS_MAP)) {
      if (run.correctness?.[key] !== expected) fail("/runs[" + i + "]/correctness/" + key, "correctness_fail");
    }
  }
  const correctness = comparable ? !failures.length : null;
  const reduction = (metric) => {
    const baseline = modes["sequential-baseline"][metric]?.median;
    const efficient = modes["token-efficient"][metric]?.median;
    return comparable && baseline > 0 && efficient != null ? 1 - efficient / baseline : null;
  };
  const codexInputReduction = reduction("codexInputTokens");
  const codexCallReduction = reduction("codexCallCount");
  const passed = correctness ? [codexInputReduction, codexCallReduction].some((v) => v !== null && v >= THRESHOLD) : null;
  if (passed === false) fail("/efficiency-gate", "efficiency_gate_fail");
  if (!demo && dataClassification === "synthetic") fail("/reportMeta/dataClassification", "synthetic_not_real");
  const status = failures.length ? "FAIL" : demo ? "SYNTHETIC" : "PASS";
  return { status, dataClassification, correctness, modes,
    efficiency: { threshold: THRESHOLD, codexInputReduction, codexCallReduction, passed }, failures };
}

const formatRatio = (v) => v === null ? "n/a" : (v * 100).toFixed(1) + "%";
const gate = (v) => v === null ? "n/a" : v ? "PASS" : "FAIL";

function printSummary(result) {
  console.log("=== A/B Summary (" + (result.dataClassification ?? "invalid") + ") ===");
  if (result.dataClassification === "synthetic") console.log("Synthetic fixture only. No provider measurements.");
  for (const [mode, { repeats, failed, cancelled, ...metrics }] of Object.entries(result.modes)) {
    console.log(`Mode: ${mode} (${repeats} repeats, ${failed} failed, ${cancelled} cancelled)`);
    for (const [name, values] of Object.entries(metrics)) {
      const text = values ? `median=${values.median} range=[${values.min}, ${values.max}]` : "n/a";
      console.log("  " + name.padEnd(19) + text);
    }
  }
  const e = result.efficiency;
  console.log("=== Correctness Gate: " + gate(result.correctness) + " ===");
  console.log("  Codex input reduction: " + formatRatio(e.codexInputReduction));
  console.log("  Codex call reduction:  " + formatRatio(e.codexCallReduction));
  console.log("  Efficiency gate: " + gate(e.passed) + " (threshold: " + formatRatio(e.threshold) + ")");
  for (const f of result.failures) {
    const label = f.mode && f.repeat ? `${f.mode} repeat #${f.repeat}` : "report";
    console.log(label + ": " + f.path + " — " + f.category);
  }
  console.log("=== Overall: " + result.status + " ===");
}

function main() {
  const args = process.argv.slice(2);
  const json = args.includes("--json");
  if (json) args.splice(args.indexOf("--json"), 1);
  const demo = args.length === 1 && args[0] === "--demo";
  if (!demo && !(args.length === 2 && args[0] === "--report" && args[1] && !args[1].startsWith("--"))) {
    console.error("Usage: node tools/validate-real-provider-ab-report.mjs (--report <path-to-json> | --demo) [--json]");
    return 2;
  }
  let report;
  try {
    report = demo ? syntheticReport() : JSON.parse(readFileSync(args[1], "utf8"));
  } catch {
    const failure = { path: "/", category: "schema_violation" };
    if (json) console.log(JSON.stringify({ status: "FAIL", failures: [failure] }));
    else console.error("report: / — schema_violation (unable to read or parse report JSON)");
    return 1;
  }
  const result = compare(report, demo);
  if (json) console.log(JSON.stringify(result, null, 2));
  else printSummary(result);
  return result.failures.length ? 1 : 0;
}

process.exitCode = main();
