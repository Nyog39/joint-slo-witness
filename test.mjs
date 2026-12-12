import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { decide } from './gate.mjs';
import { checkWitnesses } from './check.mjs';

const { cases } = JSON.parse(readFileSync(new URL('./pack.json', import.meta.url)));
const byId = Object.fromEntries(cases.map(c => [c.id, c]));

const expected = {
  pooled:    ['UNKNOWN', '988', '994', '990'],
  disjoint:  ['FAIL',    '988', '988', '990'],
  overlap:   ['PASS',    '994', '994', '990'],
  gap:       ['UNKNOWN', '985', '999', '990'],
  exact:     ['PASS',    '991', '996', '991'],
  precision: ['FAIL', '891712726219358306', '891712726219358306', '891712726219358307'],
  mismatch:  ['INVALID', undefined, undefined, undefined]
};
for (const [id, answer] of Object.entries(expected)) {
  test(id, () => {
    const result = decide(byId[id]);
    assert.deepEqual([result.verdict, result.lower, result.upper, result.required], answer);
    if (result.verdict !== 'INVALID') checkWitnesses(byId[id], result);
  });
}

test('identical pooled counters admit opposite deployment decisions', () => {
  for (const id of ['pooled', 'disjoint', 'overlap']) {
    const {status, latency} = byId[id];
    const sum = input => input.reduce((n,x) => n + Number(x), 0);
    assert.deepEqual([sum(status.map(s => s.total)), sum(status.map(s => s.ok)),
      sum(latency.map(h => h.le[0][1]))], [1000, 994, 994]);
  }
});

test('invalid input cannot yield a decision or a spurious witness', () => {
  for (const mutation of [
    c => c.populations.push('lost'),
    c => c.populations.push('all'),
    c => c.status.push(c.status[0]),
    c => c.latency.pop(),
    c => c.status[0].ok = '1001',
    c => c.status[0].total = '1001',
    c => c.latency[0].le.push([210, '993']),
    c => c.latency[0].le.push([200, '995']),
    c => c.latency[0].le[0][1] = '1001',
    c => c.status[0].total = '9e2',
    c => c.status[0].ok = 994,
    c => c.cutoffMs = 1.25,
    c => c.cutoffMs = -1,
    c => c.goal.denominator = '0',
    c => c.goal.numerator = '101',
    c => c.goal.numerator = '0',
    c => {
      c.status[0].total = c.latency[0].total = c.status[0].ok = '0';
      c.latency[0].le = [];
    }
  ]) {
    const c = structuredClone(byId.pooled);
    mutation(c);
    const result = decide(c);
    assert.equal(result.verdict, 'INVALID', String(mutation));
    assert.ok(result.reason && !result.witnesses);
  }
});

test('a forged verdict or a changed witness fails even with the same observation', () => {
  const data = byId.pooled;
  const r = decide(data);
  assert.throws(() => checkWitnesses(data, { ...r, verdict: 'PASS' }));
  r.witnesses.lower[0].samples[0].ms = 201;
  assert.throws(() => checkWitnesses(data, r), /histogram changed/);
});

test('zero-count partition, no observed edges, and a long tail', () => {
  const c = structuredClone(byId.overlap);
  c.latency[0].total = c.status[1].total = '0';
  c.latency[1].le = [];
  const r = decide(c);
  checkWitnesses(c, r);
  assert.deepEqual([r.lower, r.upper], ['0', '994']);
});

test('input order has no effect on name-based joins', () => {
  const c = structuredClone(byId.disjoint);
  c.status.reverse();
  assert.deepEqual(decide(c), decide(byId.disjoint));
});

test('strict batch exit refuses a batch containing a non-PASS', () => {
  const result = spawnSync(process.execPath, ['gate.mjs', 'pack.json', '--require-pass'],
    { cwd: new URL('.', import.meta.url), encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /UNKNOWN/);
  assert.match(result.stdout, /INVALID/);
});

// Independent finite oracle. Enumerate multisets of requests, in contrast
// to the solver which only operates on aggregated counts and bucket edges.
test('all small request multisets agree with both endpoints', t => {
  const observations = new Map();
  let worlds = 0;
  function visit(requests, next) {
    if (requests.length) {
      worlds++;
      const n = requests.length;
      const ok = requests.filter(r => r.success).length;
      const count = edge => requests.filter(r => r.ms <= edge).length;
      for (const edges of [[], [0,2,4], [2,4], [0,2]]) {
        const le = edges.map(e => [e, String(count(e))]);
        for (let cutoff = 0; cutoff <= 4; cutoff++) {
          const key = JSON.stringify([n, ok, le, cutoff]);
          const good = requests.filter(r => r.success && r.ms <= cutoff).length;
          const range = observations.get(key) ?? [Infinity, -Infinity];
          observations.set(key, [Math.min(range[0], good), Math.max(range[1], good)]);
        }
      }
    }
    if (requests.length === 6) return;
    for (let k = next; k < 12; k++) {
      visit([...requests, {success:k % 2 === 1, ms:Math.floor(k / 2)}], k);
    }
  }
  visit([], 0);
  assert.equal(worlds, 18563);
  for (const [key, [low, high]] of observations) {
    const [n, ok, le, cutoffMs] = JSON.parse(key);
    const population = 'p', total = String(n);
    const input = {populations:[population], cutoffMs, goal:{numerator:'2',denominator:'3'},
      latency:[{population,total,le}], status:[{population,total,ok:String(ok)}]};
    const r = decide(input);
    assert.deepEqual([r.lower, r.upper], [String(low), String(high)], key);
    checkWitnesses(input, r);
  }
  t.diagnostic(worlds + ' multisets, ' + observations.size + ' distinct observations');
});

test('every integer cutoff including the first edge and the open tail', () => {
  const c = structuredClone(byId.pooled);
  c.latency[0].le = [[0,'10'], [5,'975'], [10,'994']];
  for (const [cutoff, low, high] of [[0,4,10],[4,4,975],[5,969,975],[10,988,994],[11,988,994]]) {
    c.cutoffMs = cutoff;
    const report = decide(c);
    assert.equal(report.lower, String(low));
    assert.equal(report.upper, String(high));
    checkWitnesses(c, report);
  }
});

test('tighter counters can prove the result even without a cutoff bucket', () => {
  const c = structuredClone(byId.gap);
  c.latency[0].le = [[100,'990'], [250,'999']];
  assert.equal(decide(c).verdict, 'PASS');
  c.latency[0].le = [[100,'985'], [250,'989']];
  assert.equal(decide(c).verdict, 'FAIL');
});
