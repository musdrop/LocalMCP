import assert from 'node:assert/strict';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createChromeProfileManager, moveChromeProfile } from '../dsh-plugin/host/chrome-profile.js';
import { launchDedicatedChrome, withIdleChromeLauncher } from '../dsh-plugin/cdp/transport.js';
import { createGeminiBindingStore } from '../dsh-plugin/sync/binding-store.js';

const idle = async () => false;
async function fixture(t) {
  const temp = await fs.realpath(os.tmpdir());
  const root = await fs.mkdtemp(path.join(temp, 'lmcp-profile-test-'));
  const managers = [];
  t.after(async () => {
    for (const manager of managers) manager.dispose();
    await Promise.all(managers.map(manager => manager.start()));
    assert.equal(path.dirname(await fs.realpath(root)), temp);
    assert.match(path.basename(root), /^lmcp-profile-test-/);
    await fs.rm(root, { recursive: true, maxRetries: 3 });
  });
  const from = path.join(root, 'original'), to = path.join(root, '新 路径', 'Chrome');
  const second = path.join(root, 'second');
  const put = async (dir, key, content = key) => {
    const name = path.join(dir, key);
    await fs.mkdir(path.dirname(name), { recursive: true });
    await fs.writeFile(name, content);
  };
  const keep = ['Local State', 'Default/Preferences', 'Default/Secure Preferences',
    'Default/Extensions/addon/1/manifest.json', 'Default/Extensions/addon/2/manifest.json',
    'Default/Local Extension Settings/addon/Cache/marker', 'Default/Storage/site/Cache/data',
    'Default/Service Worker/ScriptCache/index', 'Default/Sessions/marker', 'Profile 2/Preferences'];
  for (const file of keep) await put(from, file);
  const omit = ['Default/Code Cache/js/asset', 'Default/Cache/data', 'Default/GPUCache/data', 'Profile 2/DawnWebGPUCache/cache',
    'GrShaderCache/index', 'extensions_crx_cache/download', 'component_crx_cache/asset'];
  for (const file of omit) await put(from, file);
  const store = createGeminiBindingStore({ stateFile: path.join(root, 'settings', 'test-bindings.json') });
  store.setMeta('runtimeSettings', { replyTimeoutMinutes: 7 });
  const make = (options = {}) => {
    const manager = createChromeProfileManager({ store, defaultProfile: from, inUse: idle, ...options });
    managers.push(manager);
    return manager;
  };
  const verify = async dir => {
    for (const file of keep) assert.equal(await fs.readFile(path.join(dir, file), 'utf8'), file);
    for (const file of omit) assert.ok(!existsSync(path.join(dir, file)));
  };
  return { root, from, to, second, put, store, keep, omit, make, verify };
}

test('dedicated Chrome retains site data and extensions across two moves, reload and restore default', async t => {
  const { from, to, second, store, make, verify, keep, omit } = await fixture(t);
  let changes = 0;
  const manager = make({ onChange: () => { changes++; } });
  assert.equal(await manager.save(from), null);
  await fs.mkdir(to, { recursive: true });
  const result = await manager.save(to);
  assert.equal(result.status, 'moved', result.error);
  assert.equal(result.skippedBytes, Buffer.byteLength(omit.join('')));
  assert.equal(result.copiedBytes, Buffer.byteLength(keep.join('')));
  assert.equal(manager.activePath(), to);
  assert.equal(changes, 1);
  await verify(to);
  assert.equal(existsSync(from), false);
  assert.equal((await manager.save(second)).status, 'moved');
  await verify(second);
  assert.equal(changes, 2);
  assert.equal(existsSync(to), false);
  manager.dispose();
  store.setMeta('runtimeSettings', { replyTimeoutMinutes: 17, chromeProfileDir: 'obsolete' });
  const restored = make();
  assert.equal(restored.activePath(), second);
  assert.equal((await restored.save('')).status, 'moved');
  assert.equal(restored.activePath(), from);
  assert.equal(make().activePath(), from);
  await verify(from);
  assert.equal(existsSync(second), false);
  assert.equal(store.getMeta('runtimeSettings').replyTimeoutMinutes, 17);
});

test('busy browser and active turn defer a durable request until idle after reload', async t => {
  const { from, to, make, verify, store } = await fixture(t);
  store.setMeta('runtimeSettings', { chromeProfileDir: from });
  const first = make({ defaultProfile: to, inUse: async () => true });
  assert.equal((await first.save('')).status, 'pending');
  assert.equal(first.activePath(), from);
  assert.equal(existsSync(to), false);
  first.dispose();
  let busy = true;
  const next = make({ defaultProfile: to, isBusy: () => busy, delayMs: 15 });
  assert.equal((await next.start()).status, 'pending');
  assert.equal(next.status().requested, '');
  busy = false;
  const deadline = Date.now() + 15000;
  while (['pending', 'moving'].includes(next.status().status) && Date.now() < deadline) await delay(25);
  assert.equal(next.status().status, 'moved', next.status().error);
  assert.equal(next.activePath(), to);
  await verify(to);
  assert.equal(existsSync(from), false);
});

test('replace or cancel a queued target, reject stale actions, do not restart a cancelled request', async t => {
  const { from, to, second, make } = await fixture(t);
  const manager = make({ isBusy: () => true });
  assert.equal((await manager.save(to)).status, 'pending');
  assert.equal((await manager.save(second)).to, second);
  await assert.rejects(manager.save(from, { expectedTarget: to }), /迁移状态/);
  assert.equal(await manager.save('', { expectedTarget: second }), null);
  assert.equal(await make().start(), null);
  assert.ok(existsSync(from) && !existsSync(to) && !existsSync(second));
});

test('refuse nonempty, nested, nonlocal, system, linked and non-Chrome folders without overwriting anything', async t => {
  const { root, from, to, second, make, put, store } = await fixture(t);
  const manager = make();
  await put(to, 'private', 'untouched');
  for (const target of ['relative', '//unc/share/data', os.homedir(), path.parse(from).root,
    path.join(root, 'Google/Chrome/User Data/Default'), root, path.join(from, 'nested'), path.dirname(store.file), to]) {
    await assert.rejects(manager.save(target));
  }
  assert.equal(await fs.readFile(path.join(to, 'private'), 'utf8'), 'untouched');
  await fs.symlink(from, second, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(manager.save(path.join(second, 'child')), /链接/);
  await fs.symlink(to, path.join(from, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  const failed = await manager.save(path.join(root, 'out'));
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /链接/);
  assert.equal(manager.activePath(), from);
  const unknown = make({ defaultProfile: to });
  await assert.rejects(unknown.save(path.join(root, 'other')), /可识别/);
  assert.equal(existsSync(path.join(root, 'out')), false);
});

test('settings write failure rolls back a published copy and leaves both original and empty target intact', async t => {
  const { from, to, omit } = await fixture(t);
  await fs.mkdir(to, { recursive: true });
  await assert.rejects(moveChromeProfile({ from, to, requested: to }, { inUse: idle, commit: () => {
    assert.ok(existsSync(path.join(to, 'Local State')));
    throw new Error('write failed');
  } }), /write failed/);
  assert.deepEqual(await fs.readdir(to), []);
  assert.ok(existsSync(path.join(from, omit[0])));
  assert.deepEqual(await fs.readdir(path.dirname(to)), [path.basename(to)]);
});

test('source changes or a newly opened browser interrupt copying before commit', async t => {
  const { from, to, put } = await fixture(t);
  for (const busy of [true, false]) {
    let checks = 0;
    const result = moveChromeProfile({ from, to }, { commit: () => assert.fail('must not switch'), inUse: async () => {
      if (++checks === 1) return false;
      if (!busy) await put(from, 'Default/added');
      return busy;
    } });
    if (busy) assert.equal(await result, false);
    else await assert.rejects(result, /发生变化/);
    assert.ok(existsSync(from) && !existsSync(to));
  }
});

test('failed move keeps original active, survives a reload, and can be retried explicitly', async t => {
  const { from, to, second, put, make, verify } = await fixture(t);
  const first = make({ isBusy: () => true });
  await first.save(to);
  first.dispose();
  await put(to, 'unrelated');
  const secondManager = make();
  const failed = await secondManager.start();
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /不为空/);
  assert.equal(make().activePath(), from);
  assert.equal((await secondManager.save(second, { expectedTarget: to })).status, 'moved');
  await verify(second);
  assert.equal(await fs.readFile(path.join(to, 'unrelated'), 'utf8'), 'unrelated');
  await assert.rejects(secondManager.save(from, { expectedTarget: to }), /迁移状态/);
});

test('move guard blocks browser launches and path changes, disposal keeps a restartable request', async t => {
  const { from, to, second, make } = await fixture(t);
  let checks = 0;
  const manager = make({ inUse: async () => {
    if (++checks === 2) {
      assert.equal(manager.status().status, 'moving');
      await assert.rejects(manager.save(second), /迁移/);
      assert.equal((await manager.save(to)).status, 'moving');
      assert.equal(await withIdleChromeLauncher(async () => true), false);
      await assert.rejects(launchDedicatedChrome({ profileDir: from, spawnImpl: () => assert.fail('must not launch') }), /迁移/);
      manager.dispose();
    }
    return false;
  } });
  await manager.save(to);
  assert.equal(checks, 2);
  assert.ok(existsSync(from) && !existsSync(to));
  const resumed = make();
  assert.equal(resumed.status().status, 'pending');
  assert.equal((await resumed.start()).status, 'moved');
});

test('new installations create a private empty target and reject stale writers', async t => {
  const { root, second, to, make } = await fixture(t);
  const first = make({ defaultProfile: path.join(root, 'absent') });
  const stale = make();
  assert.equal((await first.save(to)).status, 'moved');
  assert.deepEqual(await fs.readdir(to), []);
  if (process.platform !== 'win32') assert.equal((await fs.stat(to)).mode & 0o777, 0o700);
  await assert.rejects(stale.save(second), /其他实例/);
  assert.equal(make().activePath(), to);
});
