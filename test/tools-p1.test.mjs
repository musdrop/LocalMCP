import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createWorkspaceTools } from '../src/tools.mjs';

let base;
let ws;
let stateDir;

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const bufOf = (s) => Buffer.from(s, 'utf8');

before(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'localmcp-tools-p1-'));
  ws = path.join(base, 'workspace');
  stateDir = path.join(base, 'state');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
});

after(() => {
  try { fs.rmSync(base, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});

function makeTools(mode = 'full') {
  return createWorkspaceTools({ workspaceDir: ws, mode, stateDir });
}

test('P1-01: non-UTF-8 files are refused by edit_file/apply_patch/write_file and never corrupted', async () => {
  const tools = makeTools();

  // Latin-1 "café\n" = 63 61 66 e9 0a (no NUL byte, so the old binary heuristic missed it)
  const latin1 = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]);
  fs.writeFileSync(path.join(ws, 'latin1.txt'), latin1);
  await assert.rejects(
    () => tools.execute('edit_file', { path: 'latin1.txt', target: 'caf', replacement: 'CAF' }),
    (e) => e.code === 'NOT_VALID_UTF8'
  );
  assert.deepEqual(fs.readFileSync(path.join(ws, 'latin1.txt')), latin1);

  await assert.rejects(
    () => tools.execute('apply_patch', { changes: [{ type: 'replace', path: 'latin1.txt', oldText: 'caf', newText: 'CAF' }] }),
    (e) => e.code === 'NOT_VALID_UTF8'
  );
  assert.deepEqual(fs.readFileSync(path.join(ws, 'latin1.txt')), latin1);

  // GBK bytes for "中文" (D6 D0 CE C4) and a UTF-16LE BOM file are also refused.
  const gbk = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x0a]);
  fs.writeFileSync(path.join(ws, 'gbk.txt'), gbk);
  await assert.rejects(() => tools.execute('edit_file', { path: 'gbk.txt', target: 'x', replacement: 'y' }), (e) => e.code === 'NOT_VALID_UTF8');
  assert.deepEqual(fs.readFileSync(path.join(ws, 'gbk.txt')), gbk);

  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('hello\n', 'utf16le')]);
  fs.writeFileSync(path.join(ws, 'utf16.txt'), utf16);
  await assert.rejects(() => tools.execute('edit_file', { path: 'utf16.txt', target: 'hello', replacement: 'bye' }), (e) => e.code === 'NOT_VALID_UTF8');
  assert.deepEqual(fs.readFileSync(path.join(ws, 'utf16.txt')), utf16);

  // read_file stays lenient but marks the encoding problem + returns raw-byte SHA.
  const read = await tools.execute('read_file', { path: 'latin1.txt' });
  assert.equal(read.result.ok, true);
  assert.equal(read.result.validUtf8, false);
  assert.match(read.result.encodingWarning, /not valid UTF-8/);
  assert.equal(read.result.sha256, sha256(latin1));

  const info = await tools.execute('get_file_info', { path: 'latin1.txt' });
  assert.equal(info.result.validUtf8, false);
  assert.equal(info.result.sha256, sha256(latin1));
});

test('P1-01/P1-02: overwriting non-UTF-8 requires the explicit raw-byte expectedSha256', async () => {
  const tools = makeTools('write');
  const latin1 = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]);
  fs.writeFileSync(path.join(ws, 'overwrite-latin1.txt'), latin1);

  await assert.rejects(
    () => tools.execute('write_file', { path: 'overwrite-latin1.txt', content: 'cafe\n' }),
    (e) => e.code === 'NOT_VALID_UTF8'
  );
  assert.deepEqual(fs.readFileSync(path.join(ws, 'overwrite-latin1.txt')), latin1);

  await assert.rejects(
    () => tools.execute('write_file', { path: 'overwrite-latin1.txt', content: 'cafe\n', expectedSha256: '0'.repeat(64) }),
    (e) => e.code === 'SHA256_MISMATCH'
  );
  assert.deepEqual(fs.readFileSync(path.join(ws, 'overwrite-latin1.txt')), latin1);

  const w = await tools.execute('write_file', { path: 'overwrite-latin1.txt', content: 'cafe\n', expectedSha256: sha256(latin1) });
  assert.equal(w.result.ok, true);
  assert.equal(w.result.beforeSha256, sha256(latin1));
  assert.equal(fs.readFileSync(path.join(ws, 'overwrite-latin1.txt'), 'utf8'), 'cafe\n');
});

test('P1-01: valid UTF-8 with BOM, Chinese and emoji is edited byte-safely and keeps the BOM', async () => {
  const tools = makeTools('write');
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  const original = Buffer.concat([bom, bufOf('caf\u00e9 \ud83d\udc4b\r\nsecond line\r\n')]);
  fs.writeFileSync(path.join(ws, 'bom-utf8.txt'), original);

  const read = await tools.execute('read_file', { path: 'bom-utf8.txt' });
  assert.equal(read.result.validUtf8, true);
  assert.equal(read.result.sha256, sha256(original));

  const edit = await tools.execute('edit_file', {
    path: 'bom-utf8.txt',
    target: 'caf\u00e9 \ud83d\udc4b',
    replacement: 'caf\u00e9 \ud83d\ude80',
    expectedSha256: read.result.sha256,
  });
  assert.equal(edit.result.ok, true);
  const updated = fs.readFileSync(path.join(ws, 'bom-utf8.txt'));
  assert.deepEqual(updated.subarray(0, 3), bom, 'UTF-8 BOM must be preserved');
  assert.equal(updated.toString('utf8'), '\ufeffcaf\u00e9 \ud83d\ude80\r\nsecond line\r\n');
  assert.equal(edit.result.afterSha256, sha256(updated));
});

test('P1-02/P1-08: raw-byte SHA is consistent across read/get_file_info/write/edit/apply_patch and works above 1MB', async () => {
  const tools = makeTools('write');
  const big = bufOf('a'.repeat(1024 * 1024 + 30) + '\n');
  fs.writeFileSync(path.join(ws, 'big.txt'), big);
  const read = await tools.execute('read_file', { path: 'big.txt' });
  const info = await tools.execute('get_file_info', { path: 'big.txt' });
  assert.equal(read.result.sha256, sha256(big));
  assert.equal(info.result.sha256, sha256(big));
  assert.equal(read.result.byteSize, big.length);

  const replacement = 'new big content\n';
  const w = await tools.execute('write_file', { path: 'big.txt', content: replacement, expectedSha256: read.result.sha256 });
  assert.equal(w.result.ok, true);
  assert.equal(w.result.beforeSha256, sha256(big));
  assert.equal(w.result.afterSha256, sha256(bufOf(replacement)));
  assert.equal(fs.readFileSync(path.join(ws, 'big.txt'), 'utf8'), replacement);

  // stale baseline after an external modification must fail without touching the file
  fs.writeFileSync(path.join(ws, 'medium.txt'), 'line1\nline2\n');
  const r1 = await tools.execute('read_file', { path: 'medium.txt' });
  fs.writeFileSync(path.join(ws, 'medium.txt'), 'line1\nCHANGED\n');
  await assert.rejects(
    () => tools.execute('edit_file', { path: 'medium.txt', target: 'CHANGED', replacement: 'line2', expectedSha256: r1.result.sha256 }),
    (e) => e.code === 'SHA256_MISMATCH'
  );
  assert.equal(fs.readFileSync(path.join(ws, 'medium.txt'), 'utf8'), 'line1\nCHANGED\n');

  const r2 = await tools.execute('read_file', { path: 'medium.txt' });
  const e = await tools.execute('edit_file', { path: 'medium.txt', target: 'CHANGED', replacement: 'line2', expectedSha256: r2.result.sha256 });
  assert.equal(e.result.ok, true);
  assert.equal(e.result.beforeSha256, r2.result.sha256);
  assert.equal(e.result.afterSha256, sha256(fs.readFileSync(path.join(ws, 'medium.txt'))));

  const r3 = await tools.execute('read_file', { path: 'medium.txt' });
  const p = await tools.execute('apply_patch', {
    changes: [{ type: 'replace', path: 'medium.txt', oldText: 'line2', newText: 'line2-updated', expectedSha256: r3.result.sha256 }],
  });
  assert.equal(p.result.ok, true);
  assert.equal(p.result.applied[0].beforeSha256, r3.result.sha256);
  assert.equal(p.result.applied[0].afterSha256, sha256(bufOf('line1\nline2-updated\n')));
});

test('P1-02: empty files hash consistently and >20MB files report a dedicated SHA limit error', async () => {
  const tools = makeTools('write');
  const emptySha = sha256(Buffer.alloc(0));
  const w = await tools.execute('write_file', { path: 'empty.txt', content: '' });
  assert.equal(w.result.afterSha256, emptySha);
  const read = await tools.execute('read_file', { path: 'empty.txt' });
  assert.equal(read.result.sha256, emptySha);
  assert.equal(read.result.totalLines, 0);
  assert.equal(read.result.validUtf8, true);
  const w2 = await tools.execute('write_file', { path: 'empty.txt', content: 'filled\n', expectedSha256: emptySha });
  assert.equal(w2.result.ok, true);

  const hugePath = path.join(ws, 'huge.txt');
  fs.writeFileSync(hugePath, Buffer.alloc(20 * 1024 * 1024 + 1, 0x61));
  const info = await tools.execute('get_file_info', { path: 'huge.txt' });
  assert.equal(info.result.sha256, undefined);
  assert.equal(info.result.sha256OmittedCode, 'FILE_TOO_LARGE_FOR_SHA256');
  await assert.rejects(
    () => tools.execute('write_file', { path: 'huge.txt', content: 'small\n', expectedSha256: 'a'.repeat(64) }),
    (e) => e.code === 'FILE_TOO_LARGE_FOR_SHA256'
  );
  fs.unlinkSync(hugePath);
});

test('P1-03: edit_file and apply_patch share EOL-preserving matching across CRLF/LF/mixed files', async () => {
  const tools = makeTools('write');
  const cases = [
    { name: 'eol-crlf', content: 'one\r\ntwo\r\nthree\r\n', expected: 'ONE\r\nTWO\r\nEXTRA\r\nthree\r\n' },
    { name: 'eol-lf', content: 'one\ntwo\nthree\n', expected: 'ONE\nTWO\nEXTRA\nthree\n' },
    { name: 'eol-mixed', content: 'one\r\ntwo\nthree\r\n', expected: 'ONE\r\nTWO\r\nEXTRA\nthree\r\n' },
  ];
  for (const c of cases) {
    const a = `${c.name}-via-edit.txt`;
    const b = `${c.name}-via-patch.txt`;
    fs.writeFileSync(path.join(ws, a), c.content, 'utf8');
    fs.writeFileSync(path.join(ws, b), c.content, 'utf8');
    const e = await tools.execute('edit_file', { path: a, target: 'one\ntwo', replacement: 'ONE\nTWO\nEXTRA' });
    assert.equal(e.result.ok, true, c.name);
    assert.equal(e.result.eolNormalized, c.name !== 'eol-lf', c.name);
    const p = await tools.execute('apply_patch', {
      changes: [{ type: 'replace', path: b, oldText: 'one\ntwo', newText: 'ONE\nTWO\nEXTRA' }],
    });
    assert.equal(p.result.ok, true, c.name);
    assert.equal(p.result.applied[0].eolNormalized, c.name !== 'eol-lf', c.name);
    const bytesA = fs.readFileSync(path.join(ws, a));
    const bytesB = fs.readFileSync(path.join(ws, b));
    assert.deepEqual(bytesA, bytesB, `${c.name}: edit_file and apply_patch must produce identical bytes`);
    assert.equal(bytesA.toString('utf8'), c.expected, c.name);
  }
});

test('P1-03: identical replacement returns noChange and does not rewrite the file', async () => {
  const tools = makeTools('write');
  fs.writeFileSync(path.join(ws, 'nochange.txt'), 'alpha\nbeta\n', 'utf8');
  const e = await tools.execute('edit_file', { path: 'nochange.txt', target: 'alpha', replacement: 'alpha' });
  assert.equal(e.result.ok, true);
  assert.equal(e.result.noChange, true);
  assert.equal(e.result.beforeSha256, e.result.afterSha256);
  assert.equal(fs.readFileSync(path.join(ws, 'nochange.txt'), 'utf8'), 'alpha\nbeta\n');

  const p = await tools.execute('apply_patch', {
    changes: [{ type: 'replace', path: 'nochange.txt', oldText: 'beta', newText: 'beta' }],
  });
  assert.equal(p.result.ok, true);
  assert.equal(p.result.applied[0].noChange, true);
  assert.equal(fs.readFileSync(path.join(ws, 'nochange.txt'), 'utf8'), 'alpha\nbeta\n');
});

test('P1-03/P2-02: apply_patch ambiguity/not-found errors include context; dryRun writes nothing', async () => {
  const tools = makeTools('write');
  fs.writeFileSync(path.join(ws, 'dup.txt'), 'aaa\nbbb\naaa\n', 'utf8');
  await assert.rejects(
    () => tools.execute('apply_patch', { changes: [{ type: 'replace', path: 'dup.txt', oldText: 'aaa', newText: 'x' }] }),
    (e) => e.code === 'PATCH_TARGET_AMBIGUOUS' && /occurs 2 times/.test(e.message) && /match at line 1/.test(e.message) && /match at line 3/.test(e.message)
  );
  await assert.rejects(
    () => tools.execute('apply_patch', { changes: [{ type: 'replace', path: 'dup.txt', oldText: 'aaa\nccc', newText: 'x' }] }),
    (e) => e.code === 'PATCH_TARGET_NOT_FOUND' && /Closest lines/.test(e.message)
  );

  fs.writeFileSync(path.join(ws, 'dry.txt'), 'old\n', 'utf8');
  const dry = await tools.execute('apply_patch', {
    dryRun: true,
    changes: [
      { type: 'replace', path: 'dry.txt', oldText: 'old', newText: 'new' },
      { type: 'create', path: 'dry-created.txt', content: 'created\n' },
    ],
  });
  assert.equal(dry.result.ok, true);
  assert.equal(dry.result.dryRun, true);
  assert.deepEqual(dry.result.applied, []);
  assert.equal(dry.result.planned.length, 2);
  assert.equal(dry.result.planned[0].afterSha256, sha256(bufOf('new\n')));
  assert.equal(fs.readFileSync(path.join(ws, 'dry.txt'), 'utf8'), 'old\n');
  assert.equal(fs.existsSync(path.join(ws, 'dry-created.txt')), false);

  // dryRun for edit_file as well
  const dryEdit = await tools.execute('edit_file', { path: 'dry.txt', target: 'old', replacement: 'new', dryRun: true });
  assert.equal(dryEdit.result.dryRun, true);
  assert.equal(dryEdit.result.afterSha256, sha256(bufOf('new\n')));
  assert.equal(fs.readFileSync(path.join(ws, 'dry.txt'), 'utf8'), 'old\n');
});

test('P2-02: apply_patch rejects expectedSha256 on create, cleans newly created dirs on rollback, and restores file modes on POSIX', async () => {
  const tools = makeTools('write');
  await assert.rejects(
    () => tools.execute('apply_patch', { changes: [{ type: 'create', path: 'x.txt', content: 'x', expectedSha256: 'a'.repeat(64) }] }),
    (e) => e.code === 'INVALID_ARGS'
  );

  // First create succeeds, second create fails during rename -> first file and all created dirs are rolled back.
  const realRename = fs.renameSync;
  let calls = 0;
  fs.renameSync = (...args) => {
    calls += 1;
    if (calls === 2) throw new Error('simulated failure');
    return realRename(...args);
  };
  try {
    await assert.rejects(
      () => tools.execute('apply_patch', {
        changes: [
          { type: 'create', path: 'rbdir1/a/one.txt', content: 'one\n' },
          { type: 'create', path: 'rbdir2/b/two.txt', content: 'two\n' },
        ],
      }),
      (e) => e.code === 'PATCH_APPLY_FAILED'
    );
  } finally {
    fs.renameSync = realRename;
  }
  assert.equal(fs.existsSync(path.join(ws, 'rbdir1')), false);
  assert.equal(fs.existsSync(path.join(ws, 'rbdir2')), false);

  if (process.platform !== 'win32') {
    const script = path.join(ws, 'exec-rollback.sh');
    fs.writeFileSync(script, '#!/bin/sh\necho hi\n', { mode: 0o755 });
    fs.chmodSync(script, 0o755);
    const sha = sha256(fs.readFileSync(script));
    calls = 0;
    let renameCount = 0;
    fs.renameSync = (...args) => {
      renameCount += 1;
      if (renameCount === 1) throw new Error('simulated failure after delete');
      return realRename(...args);
    };
    try {
      await assert.rejects(
        () => tools.execute('apply_patch', {
          changes: [
            { type: 'delete', path: 'exec-rollback.sh', expectedSha256: sha },
            { type: 'create', path: 'exec-rollback-new.txt', content: 'x' },
          ],
        }),
        (e) => e.code === 'PATCH_APPLY_FAILED'
      );
    } finally {
      fs.renameSync = realRename;
    }
    // renameSync fails only for the second create; the deleted script is restored with its mode via atomicWriteFile.
    assert.equal(fs.existsSync(script), true);
    assert.equal(fs.statSync(script).mode & 0o777, 0o755);
  }
});

test('P1-04: read_file reports line/range/byte truncation reasons and get_file_info returns metadata', async () => {
  const tools = makeTools('readonly');
  fs.writeFileSync(path.join(ws, 'longline-2.txt'), 'short\n' + 'y'.repeat(3000) + '\nend\n', 'utf8');
  let r = await tools.execute('read_file', { path: 'longline-2.txt' });
  assert.equal(r.result.truncated, true);
  assert.equal(r.result.lineTruncated, true);
  assert.equal(r.result.truncatedLines, 1);
  assert.match(r.result.truncatedReason, /line_chars/);
  assert.match(r.result.content, /line truncated, 3000 chars total/);

  const lines = Array.from({ length: 820 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
  fs.writeFileSync(path.join(ws, 'many-lines.txt'), lines, 'utf8');
  r = await tools.execute('read_file', { path: 'many-lines.txt' });
  assert.equal(r.result.truncated, true);
  assert.equal(r.result.lineTruncated, false);
  assert.match(r.result.truncatedReason, /line_limit/);
  assert.equal(r.result.totalLines, 821);
  assert.equal(r.result.endLine, 800);

  const info = await tools.execute('get_file_info', { path: 'longline-2.txt' });
  assert.equal(typeof info.result.modeOctal, 'string');
  assert.equal(typeof info.result.mode, 'number');
  assert.ok(info.result.hardLinks >= 1);
  assert.ok(info.result.birthtimeMs > 0);
  assert.equal(info.result.validUtf8, true);
});

test('P1-06: run_command keeps output head+tail and spills full output to the state directory', async () => {
  const tools = makeTools('full');
  fs.writeFileSync(path.join(ws, 'emit-big.js'), [
    "process.stdout.write('HEAD_MARK\\n' + 'x'.repeat(100000) + '\\nTAIL_MARK\\n');",
    "process.stderr.write('E'.repeat(80000) + '\\nERR_TAIL\\n');",
  ].join('\n'));
  const r = await tools.execute('run_command', { command: 'node emit-big.js', timeoutMs: 15000 });
  assert.equal(r.result.ok, true, r.result.stderr);
  assert.equal(r.result.stdoutTruncated, true);
  assert.ok(r.result.stdoutBytes > 100000);
  assert.match(r.result.stdout, /HEAD_MARK/);
  assert.match(r.result.stdout, /TAIL_MARK/);
  assert.match(r.result.stdout, /middle omitted/);
  assert.equal(typeof r.result.stdoutPath, 'string');
  assert.ok(r.result.stdoutPath.startsWith(path.join(stateDir, 'tool-output')));
  const full = fs.readFileSync(r.result.stdoutPath, 'utf8');
  assert.ok(full.length > 100000);
  assert.match(full, /HEAD_MARK/);
  assert.match(full, /TAIL_MARK/);
  assert.equal(r.result.stderrTruncated, true);
  assert.match(r.result.stderr, /ERR_TAIL/);
  assert.equal(fs.existsSync(r.result.stderrPath), true);
  assert.equal(r.result.outputSpillTruncated, false);
});

test('P1-05: run_command enforces timeout and returns a bounded result', async () => {
  const tools = makeTools('full');
  fs.writeFileSync(path.join(ws, 'hang.js'), 'setTimeout(() => {}, 15000);\n');
  const started = Date.now();
  const r = await tools.execute('run_command', { command: 'node hang.js', timeoutMs: 1000 });
  const elapsed = Date.now() - started;
  assert.equal(r.result.ok, false);
  assert.equal(r.result.timedOut, true);
  assert.ok(elapsed >= 900 && elapsed < 9000, `timeout took ${elapsed}ms`);
});

test('P1-05: POSIX timeout kills the whole process group (background child too)', { skip: process.platform === 'win32' }, async () => {
  const tools = makeTools('full');
  const r = await tools.execute('run_command', {
    command: "sh -c 'sleep 30 & echo $! > child-pid.txt; wait'",
    timeoutMs: 1000,
  });
  assert.equal(r.result.timedOut, true);
  await new Promise((res) => setTimeout(res, 300));
  const pidFile = path.join(ws, 'child-pid.txt');
  assert.equal(fs.existsSync(pidFile), true);
  const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
  assert.ok(pid > 0);
  let alive = true;
  try { process.kill(pid, 0); } catch (_) { alive = false; }
  assert.equal(alive, false, `background child pid ${pid} should have been killed with the process group`);
});

test('P1-07: find_files matches basenames at any depth and supports exclude/maxDepth in a worker', async () => {
  const tools = makeTools('readonly');
  const root = path.join(ws, 'find-root');
  fs.mkdirSync(path.join(root, 'a', 'deep'), { recursive: true });
  fs.mkdirSync(path.join(root, 'b'), { recursive: true });
  fs.writeFileSync(path.join(root, 'top.md'), '# top\n');
  fs.writeFileSync(path.join(root, 'a', 'guide.md'), '# a guide\n');
  fs.writeFileSync(path.join(root, 'a', 'deep', 'guide.md'), '# deep guide\n');
  fs.writeFileSync(path.join(root, 'b', 'notes.txt'), 'notes\n');

  let r = await tools.execute('find_files', { pattern: '*.md', path: 'find-root' });
  assert.deepEqual([...r.result.matches].sort(), ['find-root/a/deep/guide.md', 'find-root/a/guide.md', 'find-root/top.md'].sort());

  r = await tools.execute('find_files', { pattern: '*.md', path: 'find-root', exclude: ['**/deep/**'] });
  assert.deepEqual([...r.result.matches].sort(), ['find-root/a/guide.md', 'find-root/top.md'].sort());

  r = await tools.execute('find_files', { pattern: '*.md', path: 'find-root', maxDepth: 1 });
  assert.deepEqual(r.result.matches, ['find-root/top.md']);

  r = await tools.execute('find_files', { pattern: 'guide.md', path: 'find-root', maxResults: 1 });
  assert.equal(r.result.matches.length, 1);
  assert.equal(r.result.truncated, true);
  assert.equal(r.result.truncatedReason, 'result_limit');

  await assert.rejects(() => tools.execute('find_files', { pattern: '*.md', path: 'find-root-missing' }), (e) => e.code === 'NOT_FOUND');

  // search include with basename-only glob now also matches nested files
  const s = await tools.execute('search_files', { pattern: 'guide', path: 'find-root', include: ['*.md'], filesOnly: true });
  assert.deepEqual([...s.result.files].sort(), ['find-root/a/deep/guide.md', 'find-root/a/guide.md'].sort());
});
