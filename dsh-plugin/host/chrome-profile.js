// Only the dedicated browser's data moves. The binding store and durable
// location record stay outside both directories.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants, promises as fs, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { resolveDedicatedChromeProfileDir, withIdleChromeLauncher } from '../cdp/transport.js';
import { atomicWriteJsonFile } from '../sync/binding-store.js';

const run = promisify(execFile);
const windows = process.platform === 'win32';
const system32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const same = (a, b) => path.relative(a, b) === '';
const inside = (root, file) => {
  const rel = path.relative(root, file);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`);
};
const optionalStat = file => fs.lstat(file).catch(error => {
  if (error.code !== 'ENOENT') throw error;
  return null;
});

// Never treat site storage, service workers or installed extension versions
// as cache. Match only exact Chrome-owned paths relative to the data root.
const rootCaches = new Set(['GrShaderCache', 'ShaderCache', 'GPUPersistentCache', 'GraphiteDawnCache',
  'component_crx_cache', 'extensions_crx_cache']);
const profileCaches = new Set(['Cache', 'Code Cache', 'GPUCache', 'DawnGraphiteCache', 'DawnWebGPUCache']);
function cacheDir(relative) {
  const parts = relative.split(path.sep);
  return parts.length === 1 ? rootCaches.has(relative) : parts.length === 2
    && /^(Default|Profile \d+)$/.test(parts[0]) && profileCaches.has(parts[1]);
}

function localPath(value) {
  if (!path.isAbsolute(value) || /[\x00-\x1f]/.test(value) || /^[/\\]{2}/.test(value)
      || (windows && (!/^[a-z]:[\\/]/i.test(value) || /[:*?"<>|]/.test(value.slice(2))
        || value.slice(3).split(/[\\/]/).some(part => /[. ]$/.test(part))))) {
    throw new Error('请填写本机独立文件夹的绝对路径。');
  }
  const dir = path.resolve(value);
  if (dir === path.parse(dir).root || same(dir, os.homedir()) || same(dir, os.tmpdir())
      || /[\\/](?:Google[\\/]Chrome[^\\/]*|Microsoft[\\/]Edge[^\\/]*|Chromium)[\\/]User Data(?:[\\/]|$)/i.test(dir)
      || /[\\/](?:\.config[\\/](?:google-chrome|chromium|microsoft-edge)|Library[\\/]Application Support[\\/](?:Google[\\/]Chrome|Chromium|Microsoft Edge))(?:[\\/]|$)/i.test(dir)) {
    throw new Error('请选择专用浏览器的独立文件夹，避免使用系统或日常浏览器目录。');
  }
  return dir;
}

async function checkDirectory(dir) {
  // Resolve the nearest existing ancestor too, so a missing child under a
  // junction cannot alias the source or escape the requested volume.
  let ancestor = dir, info = await optionalStat(dir);
  while (!info && ancestor !== path.dirname(ancestor)) {
    ancestor = path.dirname(ancestor);
    info = await optionalStat(ancestor);
  }
  if (!info?.isDirectory() || info.isSymbolicLink() || !same(await fs.realpath(ancestor), ancestor)) {
    throw new Error('浏览器目录不可用，或路径包含链接。请选择本机普通文件夹。');
  }
  return same(dir, ancestor) ? info : null;
}

async function checkPaths({ from, to, sourceId }, settingsFile) {
  localPath(from);
  localPath(to);
  if (inside(from, to) || inside(to, from) || (settingsFile && (inside(from, settingsFile) || inside(to, settingsFile)))) {
    throw new Error('新旧浏览器目录不能互相包含，也不能包含插件的绑定文件。');
  }
  const dest = await checkDirectory(to);
  if (dest && (await fs.readdir(to)).length) throw new Error('目标文件夹不为空。请选择空文件夹或尚未创建的目录。');
  const source = await checkDirectory(from);
  if (sourceId && (!source || identity(source) !== sourceId || !(await fs.readdir(from)).length)) {
    throw new Error('等待期间原配置目录已被移除或替换，请核对后重新保存。');
  }
  if (!source || !(await fs.readdir(from)).length) return null;
  if (!(await optionalStat(path.join(from, 'Default')))?.isDirectory()
      || !(await optionalStat(path.join(from, 'Local State')))?.isFile()
      || !(await optionalStat(path.join(from, 'Default', 'Preferences')))?.isFile()) {
    throw new Error('原文件夹不是可识别的专用 Chrome 配置目录，已保留原文件。');
  }
  return source;
}

// Chromium on Windows does not hold its lockfile exclusively. Check the exact
// user-data-dir even when another debug port is configured or CDP has stopped.
export async function chromeProfileInUse(dir) {
  if (!windows) return Boolean(await optionalStat(path.join(dir, 'SingletonLock')));
  const script = [
    "$ErrorActionPreference='Stop'",
    '$target = [IO.Path]::GetFullPath($env:LOCALMCP_CHECK_DIR).TrimEnd([char]92)',
    `Get-CimInstance Win32_Process -Filter "Name='chrome.exe' OR Name='msedge.exe' OR Name='chromium.exe' OR Name='brave.exe' OR Name='vivaldi.exe' OR Name='opera.exe'" | ForEach-Object {`,
    `  if ($_.CommandLine -match '(?:^|\\s)(?:"--user-data-dir=([^"]+)"|--user-data-dir(?:=|\\s+)(?:"([^"]+)"|([^\\s"]+)))') {`,
    `    $dir = [string]$Matches[1] + [string]$Matches[2] + [string]$Matches[3]`,
    `    if ([IO.Path]::GetFullPath($dir).TrimEnd([char]92) -eq $target) { Write-Output 'busy' }`,
    '  }',
    '}',
  ].join('\n');
  const { stdout } = await run(path.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, LOCALMCP_CHECK_DIR: dir }, timeout: 12000, windowsHide: true,
    }).catch(() => { throw new Error('无法核实浏览器是否已退出，已停止迁移。'); });
  return stdout.includes('busy');
}

async function privateDirectory(dir) {
  if (!windows) return fs.chmod(dir, 0o700);
  // A drive root may grant read or write access to all local users. Only set
  // the ACL on a newly created empty staging folder, before copying anything.
  const owner = [process.env.USERDOMAIN, os.userInfo().username].filter(Boolean).join('\\');
  await run(path.join(system32, 'icacls.exe'), [dir, '/inheritance:r', '/grant:r',
    `${owner}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F'], { windowsHide: true, timeout: 10000 })
    .catch(() => { throw new Error('无法设置新目录的访问权限，请确认目标磁盘支持 Windows 文件权限。'); });
}

const identity = stat => `${stat.dev}:${stat.ino}`;
async function inventory(root) {
  const files = new Map();
  let skippedBytes = 0, copiedBytes = 0;
  async function walk(relative, skip) {
    const dir = path.join(root, relative);
    for (const name of await fs.readdir(dir)) {
      const key = path.join(relative, name);
      const stat = await fs.lstat(path.join(root, key));
      if (stat.isSymbolicLink() || !(stat.isDirectory() || stat.isFile())) {
        throw new Error('原配置内存在链接或特殊文件，已停止迁移。');
      }
      const directory = stat.isDirectory();
      const omit = skip || (directory && cacheDir(key));
      files.set(key, { directory, omit, size: stat.size, stamp: `${identity(stat)}:${stat.mtimeMs}:${stat.size}` });
      if (directory) await walk(key, omit);
      else if (omit) skippedBytes += stat.size;
      else copiedBytes += stat.size;
    }
  }
  await walk('', false);
  return { files, skippedBytes, copiedBytes };
}

async function assertUnchanged(dir, original, snapshot) {
  const info = await fs.lstat(dir);
  if (!info.isDirectory() || identity(info) !== identity(original)) throw new Error('原目录已被替换。');
  const current = await inventory(dir);
  if (current.files.size !== snapshot.files.size || [...snapshot.files].some(([key, value]) =>
    current.files.get(key)?.stamp !== value.stamp)) throw new Error('原配置在复制期间发生变化，请关闭独立浏览器后重试。');
}

// Copy opaque files into a private sibling on the destination volume. No
// source rename or removal occurs until the new location is durable.
export async function moveChromeProfile(plan, { settingsFile, inUse = chromeProfileInUse, commit, signal }) {
  const { from, to } = plan;
  const source = await checkPaths(plan, settingsFile);
  if (await inUse(from)) return false;
  signal?.throwIfAborted();
  const parent = path.dirname(to);
  await fs.mkdir(parent, { recursive: true, mode: 0o700 });
  await checkDirectory(parent);
  const stage = await fs.mkdtemp(path.join(parent, '.localmcp-profile-'));
  const owned = identity(await fs.lstat(stage));
  let published = false, saved = false, hadEmptyTarget = false;
  try {
    await privateDirectory(stage);
    const snapshot = source ? await inventory(from) : { files: new Map(), skippedBytes: 0, copiedBytes: 0 };
    const space = await fs.statfs(stage);
    if (space.bavail * space.bsize < snapshot.copiedBytes) throw new Error('目标磁盘可用空间不足。');
    let count = 0;
    for (const [key, file] of snapshot.files) {
      signal?.throwIfAborted();
      if (file.omit) continue;
      count++;
      const target = path.join(stage, key);
      if (file.directory) await fs.mkdir(target, { mode: 0o700 });
      else {
        await fs.copyFile(path.join(from, key), target, constants.COPYFILE_EXCL);
      }
    }
    const copied = await inventory(stage);
    if (copied.files.size !== count || [...copied.files].some(([key, file]) => {
      const expected = snapshot.files.get(key);
      return !expected || expected.omit || file.directory !== expected.directory || (!file.directory && file.size !== expected.size);
    })) throw new Error('浏览器数据复制校验失败。');
    if (await inUse(from)) return false;
    if (source) await assertUnchanged(from, source, snapshot);
    else if (await checkPaths(plan, settingsFile)) throw new Error('原目录在迁移期间出现了新数据。');
    signal?.throwIfAborted();
    if (identity(await checkDirectory(stage)) !== owned) throw new Error('临时目录在迁移期间发生了变化。');
    if (await checkDirectory(to)) {
      await fs.rmdir(to); // Fails closed if another writer populated it.
      hadEmptyTarget = true;
    }
    await fs.rename(stage, to);
    published = true;
    signal?.throwIfAborted();
    const result = { from, to, requested: plan.requested, status: 'moved', skippedBytes: snapshot.skippedBytes, copiedBytes: snapshot.copiedBytes };
    commit(result);
    saved = true;
    if (source) {
      // Retire the verified tree first. Never recursively remove a path that a
      // new browser process might have recreated after the settings switch.
      const retired = path.join(path.dirname(from), `.localmcp-retired-${randomUUID()}`);
      let remaining = from;
      try {
        await fs.rename(from, retired);
        remaining = retired;
        await assertUnchanged(retired, source, snapshot);
        await fs.rm(retired, { recursive: true, maxRetries: 2 });
      } catch (error) {
        return { ...result, status: 'cleanup_pending', remaining, error: error.message };
      }
    }
    return result;
  } finally {
    if (!saved) {
      const temp = published ? to : stage;
      const info = await optionalStat(temp);
      if (info?.isDirectory() && identity(info) === owned) await fs.rm(temp, { recursive: true, maxRetries: 2 });
      if (hadEmptyTarget && !await optionalStat(to)) await fs.mkdir(to, { mode: 0o700 });
    }
  }
}

// Commit the active path and the pending request together. A binding update in
// another instance (including an older plugin) must not overwrite this record.
function readLocation(file) {
  if (!file) return null;
  let record;
  try { record = JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error('无法读取专用浏览器的位置记录，已保留原文件。');
  }
  if (record?.version !== 1 || typeof record.active !== 'string' || typeof record.revision !== 'string') {
    throw new Error('专用浏览器的位置记录格式无效，已保留原文件。');
  }
  return record;
}

export function createChromeProfileManager({ store, defaultProfile = '', isBusy = () => false,
  inUse = chromeProfileInUse, onChange, logger, delayMs = 12000 }) {
  const file = store.file && `${store.file}.chrome-profile.json`;
  const fallback = String(defaultProfile || process.env.LOCALMCP_CHROME_PROFILE_DIR || '').trim();
  const legacy = store.getMeta('runtimeSettings')?.chromeProfileDir;
  let state = readLocation(file) || { active: typeof legacy === 'string' ? legacy.trim() : '', migration: null };
  const setting = () => state.active || fallback;
  const activePath = () => resolveDedicatedChromeProfileDir(setting());
  const target = requested => requested ? localPath(requested) : resolveDedicatedChromeProfileDir(fallback);
  let timer, running, moving = false, validating = false;
  const controller = new AbortController();
  const { signal } = controller;
  function status() {
    if (!state.migration) return null;
    return moving && state.migration.status === 'pending'
      ? { ...state.migration, status: 'moving' } : { ...state.migration };
  }
  function persist(active, migration) {
    const next = { version: 1, revision: randomUUID(), active, migration };
    if (file) {
      if (readLocation(file)?.revision !== state.revision) throw new Error('其他实例已更新浏览器目录，请重新加载插件。');
      atomicWriteJsonFile(file, JSON.stringify(next, null, 2));
    }
    state = next;
  }
  function schedule() {
    clearTimeout(timer);
    if (!signal.aborted && state.migration?.status === 'pending') {
      timer = setTimeout(start, delayMs);
      timer.unref?.();
    }
  }
  async function attempt(plan) {
    try {
      if (typeof plan.requested !== 'string' || !same(activePath(), plan.from) || !same(target(plan.requested), plan.to)) {
        throw new Error('等待期间浏览器目录已发生变化，请核对后重新保存。');
      }
      if (isBusy() || await inUse(plan.from) || plan !== state.migration || signal.aborted || validating) return;
      await withIdleChromeLauncher(async () => {
        if (isBusy()) return;
        moving = true;
        const result = await moveChromeProfile(plan, {
          settingsFile: store.file, signal, inUse: async dir => isBusy() || await inUse(dir),
          commit: moved => {
            signal.throwIfAborted();
            if (isBusy() || state.migration !== plan) throw new Error('浏览器状态已改变，请稍后重试。');
            persist(plan.requested, moved);
          },
        });
        if (!result) return;
        if (result.status === 'cleanup_pending') persist(plan.requested, result);
        if (!signal.aborted) onChange?.();
      });
    } catch (error) {
      if (signal.aborted) return;
      if (state.migration === plan) {
        const failed = { ...plan, status: 'failed', error: error.message };
        try { persist(state.active, failed); }
        catch { state = { ...state, migration: failed }; }
      }
      logger?.warn?.(`[localmcp] ${error.message}`);
    } finally { moving = false; }
  }
  function start() {
    if (running) return running;
    if (signal.aborted || state.migration?.status !== 'pending') return Promise.resolve(status());
    clearTimeout(timer);
    running = attempt(state.migration).then(status).finally(() => { running = null; schedule(); });
    return running;
  }
  async function save(value, { background = false, expectedTarget } = {}) {
    signal.throwIfAborted();
    if (expectedTarget !== undefined && (state.migration?.to !== expectedTarget
        || !['pending', 'failed'].includes(state.migration?.status) || moving)) {
      throw new Error('迁移状态已变化，请刷新后再试。');
    }
    const requested = String(value ?? '').trim();
    if (moving && state.migration?.requested === requested) return status();
    if (validating || moving) throw new Error('正在迁移独立浏览器配置，请稍后再修改目录。');
    const from = activePath(), to = target(requested);
    if (same(from, to)) {
      if (state.migration?.status === 'pending' || state.migration?.status === 'failed' || requested !== setting()) {
        persist(requested, null);
        clearTimeout(timer);
      }
      return null;
    }
    const plan = { status: 'pending', from, to, requested };
    validating = true;
    try {
      const source = await checkPaths(plan, store.file);
      if (source) plan.sourceId = identity(source);
      signal.throwIfAborted();
      persist(state.active, plan);
    } finally { validating = false; }
    if (running) await running;
    const attemptResult = start();
    return background ? status() : attemptResult;
  }
  return { activePath, setting, status, save, start,
    dispose() { clearTimeout(timer); controller.abort(); } };
}
