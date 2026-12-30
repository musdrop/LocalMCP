import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { BRIDGE_VERSION } from '../dsh-plugin/mcp-server.js';

const root = new URL('../', import.meta.url);
const read = (name) => readFileSync(new URL(name, root), 'utf8');
const node = (...args) => execFileSync(process.execPath, args, { cwd: root, encoding: 'utf8' }).trim();

function* sources(dir) {
  for (const item of readdirSync(new URL(dir, root), { withFileTypes: true })) {
    if (item.name.startsWith('.') || item.name === 'node_modules') continue;
    const file = `${dir}/${item.name}`;
    if (item.isDirectory()) yield* sources(file);
    else if (item.isFile() && /\.m?js$/.test(file)) yield file;
  }
}

const code = ['src', 'dsh-plugin', 'scripts', 'test'].flatMap((dir) => [...sources(dir)]);
for (const file of code) node('--check', file);
console.log(`Syntax checked in ${code.length} files`);

function packList(dir) {
  // npm_execpath points at the npm CLI on Windows as well as on Unix.
  const [pack] = JSON.parse(node(process.env.npm_execpath, 'pack', dir, '--dry-run', '--ignore-scripts', '--json'));
  const files = new Set(pack.files.map((file) => file.path.replaceAll('\\', '/')));
  for (const file of files) {
    assert.doesNotMatch(file, /(?:^|\/)(?:\.|AUDIT-|test\/|scripts\/|node_modules\/)|\.(?:log|tgz|jsonl|tmp)$/i);
    if (file.endsWith('.json')) assert.match(file, /^(?:dsh-plugin\/)?(?:package|locale\/[\w-]+)\.json$/);
  }
  const manifest = JSON.parse(read(`${dir}/package.json`));
  assert.equal(pack.name, manifest.name);
  assert.equal(pack.version, manifest.version);
  const required = ['package.json', 'README.md', 'LICENSE'];
  if (manifest.dsh) {
    required.push(manifest.main, manifest.icon, manifest.dsh.bundle.patch, 'docs/SYNC-V2.md');
    required.push(...Object.values(manifest.exports).filter((value) => !value.includes('*')));
    for (const language of ['zh', 'en']) {
      const locale = `locale/${language}.json`;
      required.push(locale, JSON.parse(read(`${dir}/${locale}`)).meta.detail);
    }
  } else {
    required.push(manifest.bin.localmcp, 'src/ui/index.html', 'src/ui/styles.css', 'README.en.md', 'NOTICE');
  }
  for (const file of required) assert.ok(files.has(posix.normalize(file)), `${pack.name} is missing ${file}`);
  console.log(`${pack.name}@${pack.version} contains ${files.size} files`);
  return { files, manifest };
}

const main = packList('.');
const plugin = packList('./dsh-plugin');
assert.deepEqual(new Set([...main.files].filter((file) => file.startsWith('dsh-plugin/'))),
  new Set([...plugin.files].map((file) => `dsh-plugin/${file}`)), 'Bundled and standalone plugin contents differ');
for (const file of code.filter((f) => /^(src|dsh-plugin)\//.test(f))) {
  assert.ok(main.files.has(file), `Missing runtime module ${file}`);
}
for (const file of main.files) {
  if (!file.endsWith('.md')) continue;
  for (const [, target] of read(file).matchAll(/\]\(([^\s)#]+)(?:#[^)]*)?\)/g)) {
    if (/^[a-z]+:/i.test(target)) continue;
    assert.ok(main.files.has(posix.join(posix.dirname(file), target)), `Broken link from ${file} to ${target}`);
  }
}
assert.equal(node(main.manifest.bin.localmcp, 'version'), main.manifest.version);
assert.match(node(main.manifest.bin.localmcp, '--help'), /localmcp import/);
assert.equal(BRIDGE_VERSION, plugin.manifest.version);
assert.equal(read('dsh-plugin/LICENSE').trim(), read('LICENSE').trim());
console.log('Package entries, documentation links, versions and licenses verified');
