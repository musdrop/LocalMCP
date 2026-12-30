import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';

// Only opt-in test files. Other scripts in test/ may open a public tunnel or require DSH.
const root = new URL('../', import.meta.url);
const tests = readdirSync(new URL('test/', root))
  .filter((name) => name.endsWith('.test.mjs'))
  .sort()
  .map((name) => `test/${name}`);
if (!tests.length) throw new Error('No test suites found');
const result = spawnSync(process.execPath, ['--test', ...process.argv.slice(2), ...tests], {
  cwd: root, stdio: 'inherit',
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
