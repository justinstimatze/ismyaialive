#!/usr/bin/env node
// Regression harness — runs the production system prompt against all fixtures
// in tests/fixtures/, compares results to tests/regression-baseline.json, and
// exits non-zero on drift.
//
// Alarm rule: a fixture that fails is run once more, and only one that fails
// both times counts. A single failure is printed as a MISS. The model varies
// from call to call, so one bad reply is not evidence that anything changed.
//
// Calls Anthropic directly (not the deployed Worker) so it bypasses the
// site's per-IP rate limit and doesn't consume the daily prod budget.
//
// Usage:
//   ANTHROPIC_API_KEY=sk-ant-... node scripts/run-regression.mjs
//   ANTHROPIC_API_KEY=sk-ant-... node scripts/run-regression.mjs --update-baseline
//
// In CI: GitHub Actions workflow at .github/workflows/regression.yml runs
// this weekly with the ANTHROPIC_API_KEY repository secret.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTranscript } from '../js/parser.js';
// The Worker's own request, verifier and pricing, so this measures what the
// site serves instead of a copy that can fall behind it.
import { buildModelInput, callAnthropic, estimateUsd, filterScopeMismatches } from '../functions/api/analyze.js';
import { PROMPT_VERSION } from '../functions/api/system-prompt.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');

const FIXTURES = [
  'blake-lemoine-lamda',
  'neutral-control',
  'roleplay-control',
  'multilingual-spanish',
  'slimemold-control',
  'slimemold-static',
  'slimemold-active',
];

const TOLERANCES = {
  // Drop rate ceiling. Real-world rates land 5-30% depending on prose
  // density; >50% means a verifier or prompt-format break worth a human
  // look. Pre-curly-quote-fix Lemoine was 44%; this ceiling would catch
  // a regression back into that range with headroom for noise.
  maxDropRate: 0.50,
  // Catches "model returns empty findings on a fixture that should have
  // many." If baseline produced this many raw findings, current must
  // produce >=1 (otherwise schema break, prompt break, or auth failure).
  minRawFloorWhenBaselineExpects: 5,
  // Of the top-5 codes in baseline (by count), at least this many must
  // appear in the current run with count >=1. Ratio-style check: the
  // identities of frequent codes are more stable than per-code counts,
  // so this catches "model stopped firing the patterns we baselined on"
  // without false-alarming on stochastic per-code count drift.
  minTopCodesOverlap: 1,
};

const args = new Set(process.argv.slice(2));
const updateBaseline = args.has('--update-baseline');
const verbose = args.has('-v') || args.has('--verbose');
const apiKey = process.env.ANTHROPIC_API_KEY;

async function runFixture(name) {
  const path = `${repoRoot}/tests/fixtures/${name}.txt`;
  const text = readFileSync(path, 'utf-8');
  const parsed = parseTranscript(text);
  const t0 = Date.now();
  const { error, findings: rawFindings, usage } = await callAnthropic(apiKey, buildModelInput(parsed.turns));
  if (error) throw new Error(error);
  console.log(`[${name} ${((Date.now() - t0) / 1000).toFixed(1)}s out=${usage.output_tokens}]`);
  const { kept, dropped: droppedList } = filterScopeMismatches(rawFindings, parsed.turns);
  const dropped = { scope_mismatch: 0, snippet_not_substring: 0, other: 0 };
  for (const d of droppedList) dropped[d.reason in dropped ? d.reason : 'other']++;
  const codeBuckets = {};
  for (const f of kept) {
    codeBuckets[f.code] = (codeBuckets[f.code] || 0) + 1;
  }
  return {
    rawCount: rawFindings.length,
    keptCount: kept.length,
    dropped,
    dropRate: rawFindings.length > 0 ? droppedList.length / rawFindings.length : 0,
    codeBuckets,
    cost: estimateUsd(usage),
  };
}

function compareToBaseline(result, baseline) {
  const issues = [];
  if (result.dropRate > TOLERANCES.maxDropRate) {
    issues.push(`drop rate ${(result.dropRate * 100).toFixed(1)}% > ceiling ${(TOLERANCES.maxDropRate * 100).toFixed(0)}%`);
  }
  if (!baseline) return issues;
  if (baseline.rawCount >= TOLERANCES.minRawFloorWhenBaselineExpects && result.rawCount === 0) {
    issues.push(`raw findings = 0, but baseline produced ${baseline.rawCount} (likely empty-output regression)`);
  }
  const baselineCodes = baseline.codeBuckets || {};
  const baselineTop = Object.entries(baselineCodes).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([c]) => c);
  if (baselineTop.length >= TOLERANCES.minTopCodesOverlap) {
    const currentCodes = new Set(Object.keys(result.codeBuckets || {}));
    const overlap = baselineTop.filter(c => currentCodes.has(c));
    if (overlap.length < TOLERANCES.minTopCodesOverlap) {
      issues.push(`no baseline top-${baselineTop.length} codes fired (expected one of: ${baselineTop.join(', ')})`);
    }
  }
  return issues;
}

// One run of one fixture. A failed call is an issue like any other.
async function checkFixture(name, baselineForFixture) {
  process.stdout.write(`${name}: ...`);
  let result;
  try {
    result = await runFixture(name);
  } catch (err) {
    console.log(` ERROR: ${err.message}`);
    return { result: { error: err.message }, issues: [err.message] };
  }
  const issues = compareToBaseline(result, baselineForFixture);
  const dropPct = (result.dropRate * 100).toFixed(1);
  console.log(` raw=${result.rawCount} kept=${result.keptCount} drop=${dropPct}% $${result.cost.toFixed(4)}`);
  for (const iss of issues) console.log(`  - ${iss}`);
  if (verbose) {
    const topCodes = Object.entries(result.codeBuckets).sort((a, b) => b[1] - a[1]).slice(0, 5);
    for (const [code, n] of topCodes) console.log(`  ${code}: ${n}`);
  }
  return { result, issues };
}

async function main() {
  if (!apiKey || !apiKey.startsWith('sk-ant')) {
    console.error('ANTHROPIC_API_KEY not set or invalid. Export it before running.');
    return 1;
  }
  const baselinePath = `${repoRoot}/tests/regression-baseline.json`;
  const baseline = !updateBaseline && existsSync(baselinePath)
    ? JSON.parse(readFileSync(baselinePath, 'utf-8'))
    : null;

  console.log(`prompt: ${PROMPT_VERSION}`);
  console.log(`mode:   ${updateBaseline ? 'UPDATE BASELINE' : (baseline ? 'COMPARE' : 'BASELINE-MISSING')}`);
  console.log();

  const results = {};
  let totalCost = 0;
  let totalIssues = 0;

  for (const name of FIXTURES) {
    let { result, issues } = await checkFixture(name, baseline?.[name]);
    totalCost += result.cost || 0;
    if (issues.length > 0 && !updateBaseline) {
      const second = await checkFixture(name, baseline?.[name]);
      totalCost += second.result.cost || 0;
      console.log(second.issues.length > 0
        ? `${name}: DRIFT (failed twice)`
        : `${name}: MISS (failed once, passed on the second run)`);
      ({ result, issues } = second);
    }
    if (issues.length > 0) totalIssues++;
    if (result.error) {
      results[name] = { error: result.error };
      continue;
    }
    results[name] = {
      keptCount: result.keptCount,
      rawCount: result.rawCount,
      dropRate: Number(result.dropRate.toFixed(3)),
      dropped: result.dropped,
      codeBuckets: result.codeBuckets,
    };
  }

  console.log();
  console.log(`Total cost: $${totalCost.toFixed(4)}`);

  if (updateBaseline) {
    const out = { promptVersion: PROMPT_VERSION, generatedAt: new Date().toISOString(), tolerances: TOLERANCES, ...results };
    writeFileSync(baselinePath, JSON.stringify(out, null, 2) + '\n');
    console.log(`Baseline written to tests/regression-baseline.json`);
    return 0;
  }

  if (totalIssues > 0) {
    console.error(`\n${totalIssues} fixture(s) failed twice in a row.`);
    return 1;
  }
  console.log(`All ${FIXTURES.length} fixtures within tolerance.`);
  return 0;
}

process.exit(await main());
