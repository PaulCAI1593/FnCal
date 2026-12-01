import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const dir = path.join(process.cwd(), 'test');
const files = readdirSync(dir).filter((f) => f.endsWith('.test.mjs')).sort();
const failed = [];
let pass = 0;
const t0 = Date.now();
for (const f of files) {
  const r = spawnSync(process.execPath, [path.join('test', f)], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status === 0) pass += 1;
  else failed.push({ f, status: r.status, tail: (r.stdout || '').split('\n').filter(Boolean).slice(-3).join(' | ') });
}
console.log(`app suite: ${pass}/${files.length} files passed, ${failed.length} failed, ${((Date.now() - t0) / 1000).toFixed(1)}s`);
for (const x of failed) console.log(`FAIL ${x.f} (status ${x.status}) ${x.tail}`);
process.exit(failed.length === 0 ? 0 : 1);
