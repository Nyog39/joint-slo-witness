// A second implementation for validated input. It knows no allocation order.
// Check each proposed table, then prove no compatible table can do better.
import assert from 'node:assert/strict';

function readCount(x) {
  assert.equal(typeof x, 'string');
  assert.match(x, /^(0|[1-9]\d{0,39})$/);
  return BigInt(x);
}

function recount(samples, include) {
  let result = 0n;
  for (const sample of samples) {
    if (include(sample.ms)) result += readCount(sample.ok) + readCount(sample.error);
  }
  return result;
}

export function checkWitnesses(input, result) {
  const { status, latency, cutoffMs, populations } = input;
  let lower = 0n, upper = 0n, total = 0n;
  for (const end of ['lower', 'upper']) {
    const tables = result.witnesses[end];
    assert.deepEqual(tables.map(row => row.population), populations);
    let observed = 0n;
    for (const { population, samples } of tables) {
      const s = status.find(r => r.population === population);
      const h = latency.find(r => r.population === population);
      const n = BigInt(s.total), ok = BigInt(s.ok);
      assert.equal(n, BigInt(h.total));
      let successes = 0n;
      for (const {ms, ok: count} of samples) {
        assert.ok(Number.isSafeInteger(ms) && ms >= 0);
        successes += readCount(count);
        if (ms <= cutoffMs) observed += readCount(count);
      }
      assert.equal(successes, ok, 'success margin changed');
      assert.equal(recount(samples, () => true), n, 'request total changed');
      for (const [edge, count] of h.le) {
        assert.equal(recount(samples, ms => ms <= edge), BigInt(count), 'histogram changed');
      }
      if (end === 'lower') {
        // The last included bucket is certainly fast. The first encompassing
        // bucket is the most that could be fast, counting all unobserved mass.
        const fMin = BigInt(h.le.findLast(([e]) => e <= cutoffMs)?.[1] ?? '0');
        const fMax = BigInt(h.le.find(([e]) => e >= cutoffMs)?.[1] ?? h.total);
        total += n;
        lower += fMin + ok > n ? fMin + ok - n : 0n;
        upper += fMax < ok ? fMax : ok;
      }
    }
    assert.equal(String(observed), result[end], 'table does not attain stated endpoint');
  }
  assert.equal(String(total), result.total);
  assert.equal(String(lower), result.lower);
  assert.equal(String(upper), result.upper);
  const a = BigInt(input.goal.numerator), b = BigInt(input.goal.denominator);
  const required = BigInt(result.required);
  assert.ok((required - 1n) * b < total * a && total * a <= required * b);
  const verdict = upper * b < total * a ? 'FAIL' : lower * b >= total * a ? 'PASS' : 'UNKNOWN';
  assert.equal(result.verdict, verdict, 'decision does not follow from the bounds');
}
