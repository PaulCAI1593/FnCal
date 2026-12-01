/**
 * M79 · 0.9.4（S1 基线红）：启动接线回归。
 *
 * 背景：0.9.2 给 createApp 加了 backupService，但没放进 return，main() 的解构也没有它；
 * `server.listen` 回调里 `backupService.startScheduler()` 于是抛
 * `ReferenceError: backupService is not defined`，进程 listen 即崩。
 * 同型事故：0.8.46 的 subscriptionScheduler。
 *
 * 本测试四段：
 *  T1 createApp 的 return 带 backupService；
 *  T2 main() 的解构带 backupService；
 *  T3 listen 回调调用 backupService.startScheduler()；
 *  T4 静态扫描：createApp 里声明的 const，若在 main() 里以 `x.` 或 `x(` 使用，
 *     必须是解构来的或 main 内声明的——防下一次同型漏项；
 *  T5 真启动 2.5s 不退出、stderr 无 ReferenceError（沙箱 spawn EPERM 时打 [SKIP]）。
 *
 * 用法：node app/test/m79-startup-wiring.test.mjs
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.join(here, '..', 'server.mjs'), 'utf8');

let pass = 0; let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`[PASS] ${name}`); }
  catch (err) { fail += 1; console.log(`[FAIL] ${name} | ${err.message}`); }
};

// ---- 源码切片 -------------------------------------------------------------
const createAppStart = source.indexOf('export async function createApp(');
const createAppEnd = source.indexOf('export function createHttpsServer(');
const createAppBody = source.slice(createAppStart, createAppEnd);
const mainStart = source.indexOf('function main(');
const mainBody = source.slice(mainStart);
const returnBlock = createAppBody.slice(createAppBody.lastIndexOf('  return {'));

const destructureMatch = mainBody.match(/const \{([^}]+)\} = await createApp/);
const destructured = new Set(
  (destructureMatch ? destructureMatch[1] : '').split(',').map((s) => s.trim()).filter(Boolean),
);

check('T1 createApp 的 return 带 backupService', () => {
  assert.ok(/\n\s+backupService,\n/.test(returnBlock), 'return 块里没有 backupService');
});

check('T2 main() 解构带 backupService', () => {
  assert.ok(destructured.has('backupService'), '解构里没有 backupService');
});

check('T3 listen 回调调用 backupService.startScheduler()', () => {
  // 0.9.4：listen 回调里先 `subscriptionScheduler.start();` 再
  // `backupService.startScheduler();`，中间有分号，不能用 `[^;]*?`。
  assert.match(source, /server\.listen\([\s\S]*?backupService\.startScheduler\(\)/);
});

check('T4 无其它「createApp 里声明、main 里使用、但没解构」的名字', () => {
  const consts = [...createAppBody.matchAll(/^  const (\w+)\s*=/gm)].map((m) => m[1]);
  const locals = new Set([...mainBody.matchAll(/\b(?:const|let|var)\s+(\w+)/g)].map((m) => m[1]));
  const missing = [];
  for (const name of consts) {
    if (destructured.has(name) || locals.has(name)) continue;
    // 只认成员访问和调用；排除对象字面量的键（`name:`）
    const used = new RegExp(`(?<![\\w.$'"\`])${name}\\s*[.(]`).test(mainBody);
    if (used) missing.push(name);
  }
  assert.deepEqual(missing, [], `main() 使用了未解构的名字：${missing.join(', ')}`);
});

// ---- T5 真启动 ------------------------------------------------------------
async function realStart() {
  const varDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fncal-0857-wire-'));
  const port = 5300 + Math.floor(Math.random() * 500);
  let child;
  try {
    child = spawn(process.execPath, [path.join(here, '..', 'server.mjs')], {
      env: {
        ...process.env,
        TRIM_PKGVAR: varDir,
        CALDAV_PORT: String(port),
        CALDAV_HOST: '127.0.0.1',
        CALDAV_ADMIN_PASSWORD: 'wire-test-pass',
        CALDAV_STDIN_EXIT: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    // 本沙箱会同步抛 spawn EPERM；按任务书打 [SKIP]，不判失败。
    if (/EPERM/.test(String(err && (err.code || err.message)))) {
      try { fs.rmSync(varDir, { recursive: true, force: true }); } catch { /* ignore */ }
      return { skipped: true };
    }
    throw err;
  }
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += String(chunk); });
  const spawnError = await new Promise((resolve) => {
    child.once('error', resolve);
    setTimeout(() => resolve(null), 800);
  });
  if (spawnError && /EPERM/.test(String(spawnError.code || spawnError.message))) {
    child.kill();
    try { fs.rmSync(varDir, { recursive: true, force: true }); } catch { /* ignore */ }
    return { skipped: true };
  }
  // 2.5s 内退出即判失败；退出码/崩溃日志一起带出来。
  const exit = await new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
    setTimeout(() => resolve(null), 2500);
  });
  child.kill();
  await new Promise((r) => setTimeout(r, 150));
  try { fs.rmSync(varDir, { recursive: true, force: true }); } catch { /* ignore */ }
  return { exit, stderr };
}

try {
  const result = await realStart();
  if (result.skipped) {
    console.log('[SKIP] T5 真启动 2.5s：沙箱禁止 spawn（EPERM）');
  } else if (result.exit) {
    fail += 1;
    const first = result.stderr.split('\n').find((l) => /crash|Error/.test(l)) || result.stderr.split('\n')[0] || '';
    console.log(`[FAIL] T5 真启动 2.5s 内退出 | exit=${result.exit.code} signal=${result.exit.signal} | ${first.slice(0, 160)}`);
  } else {
    assert.ok(!/backupService is not defined/.test(result.stderr), 'stderr 出现 backupService is not defined');
    pass += 1;
    console.log('[PASS] T5 真启动 2.5s 未退出、stderr 无 ReferenceError');
  }
} catch (err) {
  fail += 1;
  console.log(`[FAIL] T5 真启动 | ${err.message}`);
}

console.log(`\nTOTAL ${pass + fail} · PASS ${pass} · FAIL ${fail}`);
process.exit(fail ? 1 : 0);
