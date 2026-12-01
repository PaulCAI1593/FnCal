#!/usr/bin/env node
/**
 * 0.9.6 S2-c（任务书 §一·6）：恢复期写锁。
 *
 * 覆盖：
 *   G0 createApp 暴露 restoreLock（server 注入同一实例）。
 *   L1–L7 锁本身：按用户、可重入拒绝、释放、心跳保活、空窗自愈、绝对上限、进程重启（新实例为空）。
 *   R1–R4 REST：恢复中写入 503 `restore_in_progress` + 中文；读 200；备份接口自身豁免；释放后可写。
 *   P1–P2 只锁本人：另一个用户在同一时刻写入不被挡。
 *   D1–D3 DAV：PUT 恢复中 503 + 中文；PROPFIND 照常 207；释放后 PUT 成功。
 *   F1–F3 备份运行中手动触发：后端 409 且 message 是中文；前端把 message 透传成 ApiError 并 toast。
 *   S1–S2 真实恢复：结束后锁一定释放（源码断言 finally 释放 + 运行结果 200 且随后可写）。
 *
 * 跑法（cwd 必须是 `仓库根`）：
 *   node app/test/m86-backup-restore-lock.test.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';

const TMP = path.join(process.cwd(), 'build-tmp', `tmp-0906-restorelock-${process.pid}`);
if (!/code[\\/]build-tmp$/.test(path.dirname(TMP))) {
  throw new Error(`临时目录必须在 code/build-tmp 下，实际=${TMP}｜请从 code 目录运行本测试`);
}
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });
process.env.TRIM_PKGVAR = TMP;
process.env.CALDAV_ADMIN_PASSWORD = 'admin-pass-123';
process.env.CALDAV_USER = 'admin';
process.env.CALDAV_AUTH = 'on';
process.env.FNCAL_BCRYPT_ROUNDS = '10';

const { createApp, resolveConfig } = await import('../server.mjs');
const { createRestoreLock, RESTORE_LOCK_STALE_MS, RESTORE_LOCK_MAX_MS } = await import('../lib/restore-lock.mjs');

const results = [];
let failures = 0;
function record(name, expected, actual, pass, detail = '') {
  results.push({ name, pass });
  if (!pass) failures += 1;
  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${name} | expected=${expected} actual=${actual}${detail ? ` | ${detail}` : ''}`);
}
const eq = (name, expected, actual, detail = '') => record(name, expected, actual, expected === actual, detail);
const ok = (name, actual, detail = '') => record(name, 'true', String(actual), Boolean(actual), detail);
const includes = (name, needle, haystack, detail = '') =>
  record(name, `包含 ${needle}`, String(haystack).slice(0, 160), String(haystack).includes(needle), detail);

const BASIC = `Basic ${Buffer.from('admin:admin-pass-123').toString('base64')}`;
const VEVENT = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//FnCal//test//CN',
  'BEGIN:VEVENT',
  'UID:lock-test-1@fncal',
  'DTSTAMP:20260101T000000Z',
  'DTSTART:20260102T010000Z',
  'DTEND:20260102T020000Z',
  'SUMMARY:锁测试事件',
  'END:VEVENT',
  'END:VCALENDAR',
  '',
].join('\r\n');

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
  const DAV = `${BASE}${app.config.davPrefix || ''}`;
  const lock = app.restoreLock;
  const service = app.backupService;

  async function raw(p, { method = 'GET', body = undefined, cookie = '', csrf = '', headers = {} } = {}) {
    const init = { method, redirect: 'manual', headers: { ...headers } };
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

  const ADMIN_USER_ID_HOLDER = { id: '' };

  const waitIdle = async (timeoutMs = 30000) => {
    if (!service || typeof service.readStatus !== 'function') return null;
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const view = await service.readStatus(ADMIN_USER_ID_HOLDER.id);
      if (!view.running) return view;
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    return null;
  };

  const admin = await login();
  ok('G0a 登录成功', admin.cookie);

  // 第二个用户要在拿锁之前建好：建号本身也是写请求，会被恢复期写锁挡住。
  const created = await raw('/api/v1/admin/users', {
    method: 'POST',
    cookie: admin.cookie,
    csrf: admin.csrf,
    body: JSON.stringify({ username: 'bob', displayName: 'Bob', password: 'M86-Bob-Pass-1', role: 'user' }),
  });
  eq('P0 建第二个用户', 201, created.status, created.text.slice(0, 160));
  const bob = await login('bob', 'M86-Bob-Pass-1');
  ok('P0b bob 登录成功', bob.cookie);

  // ---- G0：同一实例注入三处入口 ----
  ok('G0b createApp 暴露 restoreLock', lock && typeof lock.blocked === 'function');
  const serverSource = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  ok('G0c server 把同一个 restoreLock 交给 DAV', /createDavHandler\(\{[^}]*restoreLock/.test(serverSource));
  ok('G0d server 把同一个 restoreLock 交给 REST', /createApiHandler\(\{[\s\S]{0,200}?restoreLock/.test(serverSource));
  ok('G0e server 把同一个 restoreLock 交给备份服务', /createBackupService\(\{[\s\S]{0,300}?restoreLock/.test(serverSource));

  // 找到 admin / bob 的 userId
  const calendarsRoot = path.join(TMP, 'calendars');
  // 账号名单只有一份事实源：<varDir>/accounts.json。不能靠「第一个带 .data 的目录」猜，
  // 建了第二个用户之后目录顺序不稳定（run2 就因此把锁挂到了 bob 名下）。
  const userIdOf = (name) => {
    const file = path.join(TMP, 'accounts.json');
    if (!fs.existsSync(file)) return '';
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const hit = (parsed.accounts || []).find((item) => item.username === name);
    return hit ? hit.id : '';
  };
  const adminUserId = userIdOf('admin');
  ADMIN_USER_ID_HOLDER.id = adminUserId;
  ok('G0f 找到 admin 用户目录', Boolean(adminUserId), adminUserId);

  // ---- L：锁本身的行为（用独立实例 + 假时钟，不碰服务端那把） ----
  {
    let fakeNow = 1_000_000;
    const free = createRestoreLock({ now: () => fakeNow });
    const got = free.acquire('u1', { reason: 'restore' });
    ok('L1 acquire 返回带 token 的锁', got && typeof got.token === 'string' && got.token.length > 0);
    eq('L2 blocked 认出同一个 token', got.token, (free.blocked('u1') || {}).token);
    eq('L3 同一用户二次 acquire 被拒', null, free.acquire('u1'));
    eq('L4 释放返回 true', true, free.release('u1', got.token));
    eq('L4b 释放后 blocked 为 null', null, free.blocked('u1'));
    eq('L5 重复释放返回 false', false, free.release('u1', got.token));

    const stale = createRestoreLock({ now: () => fakeNow });
    const held = stale.acquire('u2');
    fakeNow += RESTORE_LOCK_STALE_MS - 1;
    eq('L6a 空窗未到：仍持锁', held.token, (stale.blocked('u2') || {}).token);
    fakeNow += 2;
    eq('L6b 空窗超过 5 分钟：自动释放（自愈）', null, stale.blocked('u2'));
    eq('L7 自愈后 state 为空', 0, stale.state().length);

    let beatNow = 2_000_000;
    const beat = createRestoreLock({ now: () => beatNow });
    const beating = beat.acquire('u3');
    for (let i = 0; i < 3; i += 1) {
      beatNow += RESTORE_LOCK_STALE_MS - 1000;
      beat.heartbeat('u3', beating.token);
    }
    ok('L8 心跳保活：连续心跳跨过 3 个空窗仍在恢复', Boolean(beat.blocked('u3')));

    let ageNow = 3_000_000;
    const aged = createRestoreLock({ now: () => ageNow });
    const agedLock = aged.acquire('u4');
    ageNow += RESTORE_LOCK_MAX_MS + 1;
    aged.heartbeat('u4', agedLock.token);
    eq('L9 绝对上限：超过 4 小时强制放锁', null, aged.blocked('u4'));

    const revived = createRestoreLock({ now: () => 4_000_000 });
    eq('L10 进程重启（新实例）没有任何锁', 0, revived.state().length);
  }

  // ---- R：REST 写入 503 / 读不受影响 / 备份接口豁免 ----
  const adminLock = lock.acquire(adminUserId, { reason: 'restore' });
  ok('R0 服务端锁拿到', Boolean(adminLock));
  const blockedWrite = await raw('/api/v1/calendars', {
    method: 'POST',
    cookie: admin.cookie,
    csrf: admin.csrf,
    body: JSON.stringify({ displayName: '恢复期写入应被拒' }),
  });
  eq('R1 恢复中写日历 → 503', 503, blockedWrite.status, blockedWrite.text.slice(0, 160));
  eq('R1b 错误码 restore_in_progress', 'restore_in_progress', blockedWrite.body && blockedWrite.body.code);
  includes('R1c 中文提示', '正在恢复备份，请稍后再试', blockedWrite.text);

  const readOk = await raw('/api/v1/calendars', { cookie: admin.cookie });
  eq('R2 恢复中读日历 → 200', 200, readOk.status, readOk.text.slice(0, 120));

  const exemptRun = await raw('/api/v1/backup/run', {
    method: 'POST',
    cookie: admin.cookie,
    csrf: admin.csrf,
    body: '{}',
  });
  ok('R3 备份接口自身不被锁挡（豁免）', exemptRun.status !== 503, `status=${exemptRun.status}`);
  await waitIdle();

  // 另一个用户：只锁本人
  const bobWrite = await raw('/api/v1/calendars', {
    method: 'POST',
    cookie: bob.cookie,
    csrf: bob.csrf,
    body: JSON.stringify({ displayName: 'bob 的日历' }),
  });
  ok('P1 恢复中别的用户仍可写（不是全局锁）', [200, 201].includes(bobWrite.status), `status=${bobWrite.status} ${bobWrite.text.slice(0, 120)}`);
  const bobRead = await raw('/api/v1/calendars', { cookie: bob.cookie });
  eq('P2 别的用户读也正常', 200, bobRead.status);

  // ---- D：DAV ----
  const davPut = await fetch(`${DAV}/calendars/admin/default/lock-test-1.ics`, {
    method: 'PUT',
    headers: { Authorization: BASIC, 'Content-Type': 'text/calendar; charset=utf-8' },
    body: VEVENT,
  });
  const davPutText = await davPut.text();
  eq('D1 恢复中 DAV PUT → 503', 503, davPut.status, davPutText.slice(0, 160));
  includes('D1b DAV 中文提示', '正在恢复备份', davPutText);
  const davRead = await fetch(`${DAV}/calendars/admin/default/`, {
    method: 'PROPFIND',
    headers: { Authorization: BASIC, Depth: '0' },
  });
  eq('D2 恢复中 DAV PROPFIND → 207', 207, davRead.status);
  await davRead.text();

  eq('R4a 放锁', true, lock.release(adminUserId, adminLock.token));
  eq('R4b 释放后 blocked 为 null', null, lock.blocked(adminUserId));
  const afterWrite = await raw('/api/v1/calendars', {
    method: 'POST',
    cookie: admin.cookie,
    csrf: admin.csrf,
    body: JSON.stringify({ displayName: '恢复后写入' }),
  });
  ok('R4c 释放后写日历成功', [200, 201].includes(afterWrite.status), `status=${afterWrite.status} ${afterWrite.text.slice(0, 120)}`);
  const davAfter = await fetch(`${DAV}/calendars/admin/default/lock-test-1.ics`, {
    method: 'PUT',
    headers: { Authorization: BASIC, 'Content-Type': 'text/calendar; charset=utf-8' },
    body: VEVENT,
  });
  await davAfter.text();
  ok('D3 释放后 DAV PUT 成功', [201, 204].includes(davAfter.status), `status=${davAfter.status}`);

  // ---- F：备份运行中手动触发 409 + 前端透传中文 ----
  await waitIdle();
  let first = false;
  let secondError = null;
  try {
    first = service.startManual(adminUserId);
    service.startManual(adminUserId);
  } catch (err) {
    secondError = err;
  }
  eq('F1a 第一次手动触发被接受', true, first);
  eq('F1b 第二次手动触发回 backup_running', 'backup_running', secondError && secondError.code);
  includes('F1c 后端 409 文案是中文', '正在备份，请稍后再试', String(secondError && secondError.message));
  const apiClientSource = fs.readFileSync(new URL('../../web/src/js/api-client.js', import.meta.url), 'utf8');
  includes('F2 api-client 用后端 message 构造错误', "typeof payload.message === 'string'", apiClientSource);
  includes('F2b 错误对象带 status/code', 'this.status = status;', apiClientSource);
  const backupUiSource = fs.readFileSync(new URL('../../web/src/js/backup-settings.js', import.meta.url), 'utf8');
  includes('F3 备份界面 toast 直接显示服务端 message', "toast(err && err.message ? err.message : t('settings.advanced.backup.failed'), { variant: 'danger' })", backupUiSource);

  // 等这轮跑完，进入真实恢复
  await waitIdle();

  // ---- S：真实恢复结束后锁一定释放 ----
  const backupServiceSource = fs.readFileSync(new URL('../lib/backup-service.mjs', import.meta.url), 'utf8');
  ok('S1a restore 在 runExclusive 里（与备份共用名额层）', /runExclusive\(userId, async \(\) => \{[\s\S]{0,200}?locks\.acquire/.test(backupServiceSource));
  ok('S1b finally 一定释放锁', /finally \{\s*locks\.release\(userId, lock\.token, 'done'\);/.test(backupServiceSource));

  const settingsPut = await raw('/api/v1/backup/settings', {
    method: 'PUT',
    cookie: admin.cookie,
    csrf: admin.csrf,
    body: JSON.stringify({
      enabled: false,
      destination: { kind: 'local' },
      scope: { settings: true, calendars: false, attachments: false },
    }),
  });
  eq('S2a 设置本地目标', 200, settingsPut.status, settingsPut.text.slice(0, 160));
  const tested = await raw('/api/v1/backup/test', {
    method: 'POST',
    cookie: admin.cookie,
    csrf: admin.csrf,
    body: JSON.stringify({ destination: { kind: 'local' } }),
  });
  eq('S2b 目标可写', 200, tested.status, tested.text.slice(0, 160));
  const made = await raw('/api/v1/backup/run', { method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: '{}' });
  ok('S2c 触发一次备份', [200, 202].includes(made.status), `status=${made.status}`);
  await waitIdle();
  const userDir = path.join(calendarsRoot, adminUserId);
  const files = fs.existsSync(path.join(userDir, 'backups'))
    ? fs.readdirSync(path.join(userDir, 'backups')).filter((name) => /^FnCal-(?:backup-.+-(?:manual|auto)|备份-).*\.tar\.gz$/.test(name))
    : [];
  ok('S2d 生成了备份包', files.length > 0, files.join(','));
  const name = files.sort().pop();
  const restored = await raw(`/api/v1/backup/restore?file=${encodeURIComponent(name)}&mode=merge`, {
    method: 'POST',
    cookie: admin.cookie,
    csrf: admin.csrf,
    body: '{}',
  });
  eq('S2e 真实恢复 200', 200, restored.status, restored.text.slice(0, 200));
  eq('S2f 恢复结束后锁已释放', null, lock.blocked(adminUserId));
  const postRestore = await raw('/api/v1/calendars', {
    method: 'POST',
    cookie: admin.cookie,
    csrf: admin.csrf,
    body: JSON.stringify({ displayName: '恢复后再写一次' }),
  });
  ok('S2g 恢复结束后写入恢复正常', [200, 201].includes(postRestore.status), `status=${postRestore.status}`);
}

main()
  .catch((err) => {
    failures += 1;
    console.log(`[FAIL] 未捕获异常 | ${err && err.stack ? err.stack : err}`);
  })
  .finally(async () => {
    console.log(`\nSUMMARY ${results.filter((item) => item.pass).length}/${results.length} checks passed, ${failures} failed`);
    if (server) await new Promise((resolve) => setTimeout(resolve, 30));
    if (server && typeof server.close === 'function') await new Promise((resolve) => server.close(resolve));
    process.exit(failures === 0 ? 0 : 1);
  });
