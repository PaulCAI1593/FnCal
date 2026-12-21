#!/usr/bin/env node
/**
 * 0.9.6 S2-b（任务书 §一·5）：错过后补跑 + 运行历史。
 *
 * 覆盖：
 *   H0 调度入口：`tick` 与 `settingsStore` 由 createApp 暴露。
 *   H1 停机跨两轮只补一次：lastSuccessAt 落后 3 天（daily），两次 tick 只产生 1 次 backup，触发原因 `catchup`。
 *   H2 并发不重叠：两个 tick 同时触发同一用户只跑一轮；跑动中手动触发回 400 `backup_running`。
 *   H3 历史最多 10 条：12 次手动备份后只留最近 10 条，字段固定且不含口令/派生键。
 *   H4 失败也进历史：空范围失败一条，`ok=false` + 错误码。
 *   H5 开机延迟起跑：源码断言 startupTimer 用 setTimeout + 2 分钟默认延迟 + unref。
 *
 * 跑法（cwd 必须是 `仓库根`）：
 *   node app/test/m85-backup-resume-history.test.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { testTmp } from './_tmp.mjs';

const TMP = testTmp('tmp-0906-resume');
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });
process.env.TRIM_PKGVAR = TMP;
process.env.CALDAV_ADMIN_PASSWORD = 'admin-pass-123';
process.env.CALDAV_USER = 'admin';
process.env.CALDAV_AUTH = 'on';
process.env.FNCAL_BCRYPT_ROUNDS = '10';

const { createApp, resolveConfig } = await import('../server.mjs');

const results = [];
let failures = 0;
function record(name, expected, actual, pass, detail = '') {
  results.push({ name, pass });
  if (!pass) failures += 1;
  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${name} | expected=${expected} actual=${actual}${detail ? ` | ${detail}` : ''}`);
}
const eq = (name, expected, actual, detail = '') => record(name, expected, actual, expected === actual, detail);
const ok = (name, actual, detail = '') => record(name, 'true', String(actual), Boolean(actual), detail);

let server = null;
async function main() {
  const app = await createApp(resolveConfig(process.env));
  if (!app.server) {
    server = http.createServer((req, res) => app.handleRequest(req, res, { gateway: false }));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  } else {
    server = app.server;
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  }
  const BASE = `http://127.0.0.1:${server.address().port}`;
  const service = app.backupService;

  async function raw(p, { method = 'GET', body = undefined, cookie = '', csrf = '' } = {}) {
    const init = { method, redirect: 'manual', headers: {} };
    if (cookie) init.headers.cookie = cookie;
    if (csrf) init.headers['x-csrf-token'] = csrf;
    if (body !== undefined) init.body = body;
    const res = await fetch(`${BASE}${p}`, init);
    const text = await res.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { parsed = null; }
    return { status: res.status, text, body: parsed };
  }

  async function login(username = 'admin', password = 'admin-pass-123') {
    const res = await fetch(`${BASE}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    const body = await res.json();
    const cookie = (res.headers.getSetCookie ? res.headers.getSetCookie() : []).map((item) => item.split(';')[0]).join('; ');
    return { body, cookie, csrf: body.csrf || '' };
  }

  const admin = await login();
  ok('H0a 登录成功', admin.cookie);

  // ---- H0 调度入口暴露 ----
  ok('H0b createApp 暴露 backupService.tick', service && typeof service.tick === 'function');
  ok('H0c createApp 暴露 backupService.settingsStore', service && service.settingsStore);

  // 找到 admin 的 userId（用户目录里带 .data）
  const calendarsRoot = path.join(TMP, 'calendars');
  const userId = fs
    .readdirSync(calendarsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .find((name) => fs.existsSync(path.join(calendarsRoot, name, '.data')));
  ok('H0d 找到 admin 用户目录', Boolean(userId), userId);

  const userDir = path.join(calendarsRoot, userId);
  const statusPath = path.join(userDir, '.data', 'backup-status.json');

  function countBackups() {
    const dir = path.join(userDir, 'backups');
    if (!fs.existsSync(dir)) return 0;
    // 0.9.16 B12（派单 m01933）：新名 `FnCal-backup-*`，旧名 `FnCal-备份-*` 仍算。
    return fs.readdirSync(dir).filter((name) => /^FnCal-(?:backup-|备份-)/.test(name) && !/-safety\.tar\.gz/.test(name)).length;
  }

  async function putSettings(patch) {
    const res = await raw('/api/v1/backup/settings', {
      method: 'PUT',
      cookie: admin.cookie,
      csrf: admin.csrf,
      body: JSON.stringify(patch),
    });
    return res;
  }

  async function waitIdle(timeoutMs = 20000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const status = await service.settingsStore.readStatus(userId);
      if (!service.readStatus) break;
      const view = await service.readStatus(userId);
      if (!view.running && !view.queued) return view;
      await new Promise((resolve) => setTimeout(resolve, 60));
      void status;
    }
    return null;
  }

  function isoAgo(ms) {
    return new Date(Date.now() - ms).toISOString();
  }

  // 先测目标，再开自动备份
  const tested = await raw('/api/v1/backup/test', {
    method: 'POST',
    cookie: admin.cookie,
    csrf: admin.csrf,
    body: JSON.stringify({ destination: { kind: 'local' } }),
  });
  eq('H0e 目标可写', 200, tested.status);
  const opened = await putSettings({
    enabled: true,
    schedule: { kind: 'daily', time: '03:30' },
    destination: { kind: 'local' },
    scope: { settings: true, calendars: false, attachments: false },
  });
  eq('H0f 开启自动备份', 200, opened.status, opened.text.slice(0, 120));

  // ---- H1 停机跨两轮 → 只补一次 ----
  const before1 = countBackups();
  await service.settingsStore.writeStatus(userId, {
    lastSuccessAt: isoAgo(3 * 24 * 60 * 60 * 1000),
    lastRunAt: isoAgo(3 * 24 * 60 * 60 * 1000),
    lastResult: 'ok',
    runs: [],
  });
  const fired1 = await service.tick();
  eq('H1a 第一次 tick 触发 1 次', 1, fired1.length);
  eq('H1b 触发原因 catchup', 'catchup', fired1[0] && fired1[0].trigger);
  await waitIdle();
  let status = await service.settingsStore.readStatus(userId);
  eq('H1c 只补了 1 轮', 1, status.runs.length);
  eq('H1d 补跑成功', true, status.runs[0] && status.runs[0].ok);
  eq('H1e 备份文件只 +1', before1 + 1, countBackups());
  const fired2 = await service.tick();
  eq('H1f 立刻再 tick 不再触发', 0, fired2.length);
  eq('H1g 历史仍 1 条', 1, (await service.settingsStore.readStatus(userId)).runs.length);

  // 1.0.21：按 0.9.6 计划钟点口径，nextRunAt = 上次成功之后的下一个 03:30，不再是固定 +24h。
  const lastSuccess = Date.parse(status.lastSuccessAt);
  const nextRun = Date.parse(status.nextRunAt);
  const nextClock = (() => {
    const d = new Date(lastSuccess);
    d.setHours(3, 30, 0, 0);
    if (d.getTime() <= lastSuccess) d.setDate(d.getDate() + 1);
    return d.getTime();
  })();
  eq('H1h nextRunAt = 上次成功后的下一个 03:30', nextClock, nextRun);
  const view = await service.readStatus(userId);
  eq('H1i status 视图 nextRunAt 按上次成功后的钟点算', nextClock, Date.parse(view.nextRunAt));

  // ---- H2 并发不重叠 ----
  // 备份文件名精确到秒：先跨过一秒，避免同名覆盖让计数失真。
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const before2 = countBackups();
  await service.settingsStore.writeStatus(userId, {
    lastSuccessAt: isoAgo(3 * 24 * 60 * 60 * 1000),
    runs: [],
  });
  const [firedA, firedB] = await Promise.all([service.tick(), service.tick()]);
  eq('H2a 两个 tick 合计只触发 1 次', 1, firedA.length + firedB.length);
  const manual = await raw('/api/v1/backup/run', { method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: '{}' });
  eq('H2b 补跑进行中手动触发被拒', 409, manual.status);
  eq('H2c 错误码 backup_running', 'backup_running', manual.body && manual.body.code);
  await waitIdle();
  eq('H2d 并发后备份文件只 +1', before2 + 1, countBackups());
  eq('H2e 历史仍只 1 条', 1, (await service.settingsStore.readStatus(userId)).runs.length);

  // ---- H3 历史最多 10 条 ----
  await putSettings({ enabled: false });
  await putSettings({ enabled: false, scope: { settings: true, calendars: false, attachments: false } });
  for (let i = 0; i < 12; i += 1) {
    const res = await raw('/api/v1/backup/run', { method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: '{}' });
    if (res.status !== 202) throw new Error(`第 ${i + 1} 次手动备份失败 ${res.status} ${res.text}`);
    await waitIdle();
  }
  status = await service.settingsStore.readStatus(userId);
  eq('H3a 历史上限 10 条', 10, status.runs.length);
  ok('H3b 最新在最前', Date.parse(status.runs[0].at) >= Date.parse(status.runs[9].at));
  eq('H3c 触发原因 manual', 'manual', status.runs[0].trigger);
  ok('H3d 记录字节', status.runs[0].bytes > 0, String(status.runs[0].bytes));
  eq('H3e 记录加密标记', false, status.runs[0].encrypted);
  ok('H3f 字段只有固定几个', Object.keys(status.runs[0]).every((key) => ['at', 'trigger', 'ok', 'bytes', 'encrypted', 'code', 'error'].includes(key)), Object.keys(status.runs[0]).join(','));
  const statusText = fs.readFileSync(statusPath, 'utf8');
  record('H3g 状态文件不含口令与派生键', 'no passphrase/key', String(/passphrase|"key"|"salt"/i.test(statusText)), !/passphrase|"key"|"salt"/i.test(statusText));

  // ---- H4 失败也进历史（跑起来再失败，不是接口前置校验） ----
  const badDest = await putSettings({ destination: { kind: 'nas', root: path.join(TMP, 'no-such-share-xyz') } });
  eq('H4a0 不可用 NAS 目标设置生效', 200, badDest.status, badDest.text.slice(0, 120));
  const failedRun = await raw('/api/v1/backup/run', { method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: '{}' });
  eq('H4a 不可写目标也接受启动', 202, failedRun.status);
  await waitIdle();
  status = await service.settingsStore.readStatus(userId);
  eq('H4b 失败写进历史', false, status.runs[0].ok);
  ok('H4c 失败带错误码', typeof status.runs[0].code === 'string' && status.runs[0].code.length > 0, status.runs[0].code);
  ok('H4d 失败记录无口令', !/passphrase|"key"/i.test(JSON.stringify(status.runs[0])));
  await putSettings({ destination: { kind: 'local' } });

  // ---- H5 开机延迟起跑（源码断言）----
  const serviceSource = fs.readFileSync(path.join(process.cwd(), 'app', 'lib', 'backup-service.mjs'), 'utf8');
  ok('H5a 起跑用 setTimeout', serviceSource.includes('scheduler.startupTimer = setTimeout('));
  ok('H5b 默认延迟 2 分钟', serviceSource.includes('SCHEDULER_STARTUP_DELAY_MS = 2 * 60 * 1000'));
  ok('H5c 延迟定时器 unref', /scheduler\.startupTimer\.unref/.test(serviceSource));
  ok('H5d stopScheduler 清延迟定时器', /if \(scheduler\.startupTimer\) clearTimeout\(scheduler\.startupTimer\)/.test(serviceSource));
  ok('H5e 首轮 tick 走同一入口', /scheduler\.startupTimer = null;\s*\n\s*runTick\(\);/.test(serviceSource));

  console.log(`\nSUMMARY ${results.filter((item) => item.pass).length}/${results.length} checks passed, ${failures} failed`);
  if (failures > 0) process.exitCode = 1;
}

try {
  await main();
} catch (err) {
  console.error('[FATAL]', err && err.stack ? err.stack : err);
  process.exitCode = 1;
} finally {
  if (server) {
    await new Promise((resolve) => {
      try {
        server.close(resolve);
      } catch {
        resolve();
      }
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
}
