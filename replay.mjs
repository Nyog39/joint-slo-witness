// No package fetches or remote calls. All child tools use the locked local install.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { buildBox, exportBox, mcpBinPath } from '@knolo/box';
import { decide } from './gate.mjs';
import { checkWitnesses } from './check.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const mode = process.argv[2];
const capture = mode === '--capture';
const single = mode === '--receipt';
const packFile = join(root, 'pack.json');
const receiptFile = join(root, 'receipts.json');

const tmp = mkdtempSync(join(root, '.replay-'));
const env = { HOME: tmp, USERPROFILE: tmp, GROK_HOME: tmp, TMPDIR: tmp,
  TEMP: tmp, TMP: tmp, LANG: 'en_US.UTF-8', SystemRoot: process.env.SystemRoot };
const digest = data => createHash('sha256').update(data).digest('hex');
const text = path => readFileSync(path, 'utf8');
const json = path => JSON.parse(text(path));
const pretty = value => JSON.stringify(value, null, 2) + '\n';
const image = join(tmp, 'export', 'files.v5');
const config = join(tmp, 'mount.json');
const cli = join(root, 'node_modules', '@knolo', 'cli', 'bin', 'knolo.mjs');
const receipt = (...args) => JSON.parse(execFileSync(process.execPath, [cli, 'receipt', ...args],
  {cwd: tmp, env, encoding: 'utf8', timeout: 15000}));
const pack = json(packFile);
const history = capture ? {} : json(receiptFile);
const { cases } = pack;
assert.equal(pack.format, 'joint-slo-witness/v1');

// The V5 image is the only binary data. Restrict its transport to canonical,
// wrapped Base64 and verify the digest before handing bytes to any tool.
function imageBytes() {
  const base64 = pack.imageBase64.join('');
  const bytes = Buffer.from(base64, 'base64');
  assert.equal(bytes.toString('base64'), base64, 'invalid V5 encoding');
  assert.equal(digest(bytes), pack.pin.sha256, 'V5 checksum mismatch');
  return bytes;
}

function savedReceipt(id) {
  assert.match(id, /^[a-z]+$/);
  assert.ok(Object.hasOwn(history, id), 'unknown receipt');
  const file = join(tmp, 'receipt-' + id + '.json');
  // Preserve the exact CLI export bytes, including two-space indentation and LF.
  writeFileSync(file, pretty(history[id]));
  return file;
}


// Keep the source allowlist explicit even if someone puts private files nearby.
function sources() {
  const docs = ['identity', 'bounds', 'decision'].map((id, i) => ({
    id, query: ['population contract', 'sharp overlap bounds', 'deployment decision'][i],
    body: pack.notes[id].map(paragraph => paragraph.join(' ')).join('\n\n')
  }));
  for (const data of cases) {
    assert.match(data.id, /^[a-z]+$/);
    docs.push({id: data.id, query: data.query, isCase: true,
      body: '# ' + data.query + '\n\n' + JSON.stringify(data)});
  }
  assert.equal(new Set(docs.map(d => d.id)).size, docs.length);
  return docs;
}

async function build(docs) {
  const notes = join(tmp, 'notes');
  mkdirSync(notes);
  for (const d of docs) writeFileSync(join(notes, d.id + '.md'), d.body + '\n');
  const box = {
    grokHome: tmp, output: join(tmp, 'box'), agents: ['release'], agentId: 'release',
    autoRebuild: false, scopes: { files: { roots: [notes] }, skills: { roots: [] },
      memory: { roots: [] }, transcripts: { roots: [] } }
  };
  const built = await buildBox(box);
  assert.deepEqual(built.skipped, []);
  assert.deepEqual(Object.keys(built.scopes), ['files']);
  const report = await exportBox({config: box, scopes: ['files'],
    license: 'Apache-2.0', out: join(tmp, 'export')});
  assert.deepEqual(report.findings, []);
  assert.deepEqual(report.overrides, []);
  assert.ok(report.ok);
  const {sha256, stateRoot, chunks} = report.images[0];
  assert.equal(chunks, docs.length);
  assert.equal(sha256, digest(readFileSync(image)));
  const pin = {sha256, stateRoot};
  writeFileSync(config, pretty({
    agentId: 'release', sessionId: 'joint-slo', auditDir: join(tmp, 'audit'),
    mounts: [{id: 'joint', path: image, ...pin, agents: ['release'],
      principal: 'box:reader', policyPath: join(tmp, 'box', 'policy.json')}]
  }));
  return pin;
}

// One outstanding call at a time. Ignore notifications, reject malformed replies.
async function mounted(callback) {
  const child = spawn(process.execPath, [mcpBinPath(), '--config', config],
    {cwd: tmp, env, stdio: ['pipe', 'pipe', 'inherit']});
  const onExit = once(child, 'exit');
  const lines = createInterface({input: child.stdout})[Symbol.asyncIterator]();
  let id = 0;
  const send = fields => child.stdin.write(JSON.stringify({jsonrpc:'2.0', ...fields}) + '\n');
  async function request(method, params) {
    const timeout = setTimeout(() => child.kill(), 15000);
    try {
      send({id: ++id, method, params});
      for (;;) {
        const line = await lines.next();
        assert.ok(!line.done, 'MCP closed before replying');
        const reply = JSON.parse(line.value);
        if (!Object.hasOwn(reply, 'id')) continue;
        assert.equal(reply.id, id);
        assert.ok(!reply.error, JSON.stringify(reply.error));
        return reply.result;
      }
    } finally { clearTimeout(timeout); }
  }
  try {
    await request('initialize', {protocolVersion:'2025-11-25', capabilities:{},
      clientInfo:{name:'joint-slo',version:'1.0.0'}});
    send({method: 'notifications/initialized'});
    await callback(async (name, args) => {
      const result = await request('tools/call', {name, arguments:args});
      assert.ok(!result.isError, JSON.stringify(result.content));
      return result.structuredContent;
    });
  } finally {
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 3000);
    try { await onExit; } finally { clearTimeout(timer); }
  }
}

// A valid receipt for a different query on the very same image can pass
// generic verification. The application must also bind the intended question.
function checkBinding(bundle, query, hit, pin) {
  assert.equal(bundle.pack.byteSha256, pin.sha256);
  assert.equal(bundle.pack.stateRoot, pin.stateRoot);
  assert.equal(bundle.receipt.query, query, 'wrong question');
  assert.equal(bundle.receipt.match, 'all');
  assert.equal(bundle.receipt.hitCount, 1);
  assert.deepEqual(bundle.receipt.returned,
    [{objectId: hit.objectId, start: hit.start, end: hit.end}]);
}

function outputs(file) {
  const verify = receipt('verify', file, '--pack', image);
  assert.equal(verify.ok, true);
  assert.equal(verify.integrity, 'record-and-replay');
  assert.equal(verify.decision, 'allow');
  const cite = receipt('cite', file, '--pack', image);
  assert.equal(cite.bundleSha256, 'sha256-' + digest(readFileSync(file)));
  assert.deepEqual(cite.pack, json(file).pack);
  return {verify,cite};
}

async function run() {
  const docs = sources();
  const pin = await build(docs);
  const receipts = {};
  const results = {}, reports = {}, checked = new Map();
  if (!capture) {
    assert.deepEqual(pack.pin, pin, 'sources differ from pin');
    assert.deepEqual(readFileSync(image), imageBytes(), 'V5 rebuild differs');
    assert.deepEqual(Object.keys(history).sort(), docs.map(d => d.id).sort());
  }
  await mounted(async call => {
    const verified = await call('knolo_verify', {imageId:'joint'});
    assert.equal(verified.results[0].valid, true);
    assert.equal(verified.results[0].byteSha256, pin.sha256);
    assert.equal(verified.results[0].stateRoot, pin.stateRoot);
    for (const d of docs) {
      const query = '"' + d.query + '"';
      const {hits} = await call('knolo_search', {query, imageIds:['joint'], limit:20});
      assert.equal(hits.length, 1, 'expected one hit for ' + query);
      const hit = hits[0];
      const {imageId,objectId,stateRoot} = hit;
      assert.equal(stateRoot, pin.stateRoot);
      const got = await call('knolo_get', {imageId,objectId,stateRoot});
      assert.equal(got.content, hit.excerpt, 'require an untruncated cited object');
      assert.ok(got.content.startsWith('source: notes/' + d.id + '.md\n'));
      const body = got.content.split('\n\n').slice(1).join('\n\n');
      assert.equal(body, d.body);
      const live = join(tmp, d.id + '.json');
      receipt('export', hit.receiptId, '--config', config, '--out', live);
      checkBinding(json(live), query, hit, pin);
      const liveOutput = outputs(live);
      const saved = capture ? live : savedReceipt(d.id);
      const bundle = json(saved);
      checkBinding(bundle, query, hit, pin);
      receipts[d.id] = bundle;
      checked.set(d.id, {bundle, query, hit});
      results[d.id] = capture ? liveOutput : outputs(saved);
      if (d.isCase) {
        // Use the bytes returned by MCP, rather than computing on a separate log.
        const data = JSON.parse(body.split('\n\n')[1]);
        const result = decide(data);
        if (result.verdict !== 'INVALID') checkWitnesses(data, result);
        reports[d.id] = {bundleSha256: results[d.id].cite.bundleSha256, ...result};
      }
      console.log(d.id.padEnd(12), bundle.receipt.receiptId, reports[d.id]?.verdict ?? 'rule');
    }
  });
  // Both citations have valid CLI outputs. Reusing the all-clear case as
  // evidence for the pooled window must still fail before issuing a decision.
  const pooled = checked.get('pooled');
  const other = checked.get('overlap');
  assert.throws(() => checkBinding(other.bundle, pooled.query, pooled.hit, pin), /wrong question/);
  assert.equal(reports.pooled.verdict, 'UNKNOWN');
  assert.equal(reports.overlap.verdict, 'PASS');
  console.log('Rejected a valid PASS receipt offered for the pooled question.');
  if (capture) {
    const imageBase64 = readFileSync(image).toString('base64').match(/.{1,76}/g);
    writeFileSync(packFile, pretty({ ...pack, pin, outputs: results, reports, imageBase64 }));
    writeFileSync(receiptFile, pretty(receipts));
  } else {
    assert.deepEqual(results, pack.outputs, 'saved CLI output mismatch');
    assert.deepEqual(reports, pack.reports, 'saved witness mismatch');
  }
  console.log('Verified', docs.length, 'receipts and', cases.length, 'cases.', pin);
}

function verifyOne(id) {
  mkdirSync(dirname(image));
  writeFileSync(image, imageBytes());
  const result = outputs(savedReceipt(id));
  assert.equal(result.verify.stateRoot, pack.pin.stateRoot);
  assert.deepEqual(result, pack.outputs[id]);
  process.stdout.write(pretty(result));
}

try {
  if (single) verifyOne(process.argv[3] ?? 'pooled');
  else await run();
}
finally { rmSync(tmp, {recursive:true, force:true}); }
