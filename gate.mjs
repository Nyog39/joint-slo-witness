// The joint service objective counts requests that are both successful and fast.
// Counts stay decimal strings at the boundary, BigInts inside.
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

class InputError extends Error {}

function requireThat(ok, message) {
  if (!ok) throw new InputError(message);
}

function count(x) {
  requireThat(typeof x === 'string' && /^(0|[1-9]\d{0,39})$/.test(x), 'count must be 1–40 decimal digits without leading zeros');
  return BigInt(x);
}

const validTime = x => Number.isSafeInteger(x) && x >= 0 && x < Number.MAX_SAFE_INTEGER;
const validId = x => typeof x === 'string' && /^[a-zA-Z0-9._-]{1,80}$/.test(x);
const sum = xs => xs.reduce((a, b) => a + b, 0n);

// The manifest is supplied independently of the two metric exports. Never
// silently discard a stratum simply because a join has no matching key.
function index(rows, manifest) {
  requireThat(Array.isArray(rows), 'expected an array of counters');
  const table = new Map();
  for (const row of rows) {
    requireThat(manifest.has(row?.population), 'undeclared population');
    requireThat(!table.has(row.population), 'duplicate population');
    table.set(row.population, row);
  }
  requireThat(table.size === manifest.size, 'missing population');
  return table;
}

function populations(data) {
  requireThat(validTime(data?.cutoffMs), 'invalid cutoffMs');
  const ids = data.populations;
  requireThat(Array.isArray(ids) && ids.length > 0 && ids.every(validId), 'invalid population manifest');
  const manifest = new Set(ids);
  requireThat(manifest.size === ids.length, 'duplicate population in manifest');
  const status = index(data.status, manifest);
  const latency = index(data.latency, manifest);
  return ids.map(population => {
    const s = status.get(population);
    const h = latency.get(population);
    const n = count(s.total);
    const ok = count(s.ok);
    requireThat(n === count(h.total), 'population totals disagree');
    requireThat(ok <= n, 'success count exceeds total');
    requireThat(Array.isArray(h.le), 'missing cumulative histogram');
    const bins = [];
    let start = 0, observed = 0n;
    for (const entry of h.le) {
      requireThat(Array.isArray(entry) && entry.length === 2, 'expected [upperMs, cumulativeCount]');
      const [edge, cumulative] = entry;
      const hits = count(cumulative);
      requireThat(validTime(edge) && edge >= start, 'bucket edges must increase');
      requireThat(observed <= hits && hits <= n, 'invalid cumulative count');
      bins.push({ start, end: edge, size: hits - observed });
      observed = hits;
      start = edge + 1;
    }
    // A single finite representative is enough for the open-ended tail.
    bins.push({ start, end: Math.max(start, data.cutoffMs + 1), size: n - observed });
    return { population, n, ok, bins };
  });
}

// Place each interval's mass at its right or left end. Then fill the slowest
// or fastest bins with successes. No request-level allocation or approximation.
function endpoint(rows, cutoff, maximize) {
  let good = 0n;
  const witnesses = rows.map(({population, ok, bins}) => {
    let left = ok;
    const samples = [];
    const ordered = maximize ? bins : [...bins].reverse();
    for (const bin of ordered) {
      if (!bin.size) continue;
      const ms = maximize ? bin.start : bin.end;
      const successes = left < bin.size ? left : bin.size;
      if (ms <= cutoff) good += successes;
      left -= successes;
      samples.push({ ms, ok: String(successes), error: String(bin.size - successes) });
    }
    if (!maximize) samples.reverse();
    return { population, samples };
  });
  return { good, witnesses };
}

export function decide(data) {
  try {
    const rows = populations(data);
    const total = sum(rows.map(row => row.n));
    requireThat(total > 0n, 'empty observation window');
    const a = count(data.goal?.numerator);
    const b = count(data.goal?.denominator);
    requireThat(a > 0n && a <= b, 'expected 0 < goal <= 1');
    const required = (a * total + b - 1n) / b;
    const low = endpoint(rows, data.cutoffMs, false);
    const high = endpoint(rows, data.cutoffMs, true);
    return {
      verdict: low.good >= required ? 'PASS' : high.good < required ? 'FAIL' : 'UNKNOWN',
      total: String(total), required: String(required),
      lower: String(low.good), upper: String(high.good),
      witnesses: { lower: low.witnesses, upper: high.witnesses }
    };
  } catch (err) {
    if (!(err instanceof InputError)) throw err;
    return { verdict: 'INVALID', reason: err.message };
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [file, ...flags] = process.argv.slice(2);
  if (!file || flags.some(x => !['--json', '--require-pass'].includes(x))) {
    throw new Error('Usage: node gate.mjs FILE [--json] [--require-pass]');
  }
  const input = JSON.parse(readFileSync(file, 'utf8'));
  const data = input?.format === 'joint-slo-witness/v1' ? input.cases : input;
  const batch = Array.isArray(data) ? data : [data];
  requireThat(batch.length > 0, 'empty batch');
  const reports = batch.map((data, i) => ({ id: data?.id ?? String(i), ...decide(data) }));
  if (flags.includes('--json')) console.log(JSON.stringify(reports, null, 2));
  else for (const r of reports) {
    const summary = r.reason ?? ('[' + r.lower + ', ' + r.upper + '] need ' + r.required + ' of ' + r.total);
    console.log(String(r.id).padEnd(14), r.verdict.padEnd(8), summary);
  }
  if (flags.includes('--require-pass') && reports.some(r => r.verdict !== 'PASS')) process.exitCode = 1;
}
