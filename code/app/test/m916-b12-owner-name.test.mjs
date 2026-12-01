#!/usr/bin/env node
/**
 * 0.9.16 B12 修（B12-1）：备份名里的用户名必须是真实账号名。
 *
 * 裁定原文要点：
 *   `accountOf` 返回空是缺陷本身，不是可接受回落；须核实根因（调用点传参、返回值形态、
 *   是否需要不同 API 或先 await 账号表），修调用点，并用例断言：备份名含真实账号名、
 *   不含 uuid、不含字面量 `user`。
 *
 * 做法：真启动 `createApp`（两个账号：admin + paul/显示名 Paul），各跑一次手动备份，读
 * `/api/v1/backup/list` 的包名与包内 manifest.owner.name。
 *
 * 跑法（cwd 必须是 `code`）：`node app/test/m916-b12-owner-name.test.mjs`
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { gunzipSync } from 'node:zlib';

const TMP = path.join(process.cwd(), 'build-tmp', `tmp-0916-b12-owner-${process.pid}`);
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

let checks = 0;
let failed = 0;
function ok(label, cond, detail) {
  checks += 1;
  if (!cond) {
    failed += 1;
    console.log(`[FAIL] ${label}${detail === undefined ? '' : ` | ${detail}`}`);
  }
}

const app = await createApp(resolveConfig(process.env));
const server = app.server || http.createServer((req, res) => app.handleRequest(req, res, { gateway: false }));
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const BASE = `http://127.0.0.1:${server.address().port}`;

async function raw(p, { method = 'GET', body = undefined, cookie = '', csrf = '' } = {}) {
  const init = { method, redirect: 'manual', headers: {} };
  if (cookie) init.headers.cookie = cookie;
  if (csrf) init.headers['x-csrf-token'] = csrf;
  if (body !== undefined) init.body = body;
  const res = await fetch(`${BASE}${p}`, init);
  const buf = Buffer.from(await res.arrayBuffer());
  const text = buf.toString('utf8');
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  return { status: res.status, text, body: parsed, buf };
}

async function login(username, password) {
  const res = await fetch(`${BASE}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const body = await res.json();
  const cookie = (res.headers.getSetCookie ? res.headers.getSetCookie() : []).map((item) => item.split(';')[0]).join('; ');
  return { body, cookie, csrf: body.csrf || '', username, displayName: (body.user && (body.user.displayName || body.user.username)) || username };
}

async function createUser(admin, username, password, displayName = username.toUpperCase()) {
  const res = await raw('/api/v1/admin/users', {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
    body: JSON.stringify({ username, displayName, password, role: 'user' }),
  });
  if (res.status !== 201 && res.status !== 200) throw new Error(`建用户失败 ${res.status} ${res.text}`);
  return res.body && res.body.user;
}

async function waitRun(cookie, timeoutMs = 30000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const st = await raw('/api/v1/backup/status', { cookie });
    const status = (st.body && st.body.status) || {};
    if (!status.running && status.lastRunAt) return status;
    await new Promise((r) => setTimeout(r, 120));
  }
  return null;
}

async function manualBackup(user) {
  const set = await raw('/api/v1/backup/settings', {
    method: 'PUT', cookie: user.cookie, csrf: user.csrf,
    body: JSON.stringify({ scope: { settings: true, calendars: true, attachments: false }, retention: 1 }),
  });
  ok(`[${user.username}] 备份设置写入 200`, set.status === 200, `${set.status} ${set.text.slice(0, 120)}`);
  const run = await raw('/api/v1/backup/run', { method: 'POST', cookie: user.cookie, csrf: user.csrf, body: '{}' });
  ok(`[${user.username}] 触发 202`, run.status === 202, `${run.status} ${run.text.slice(0, 120)}`);
  const status = await waitRun(user.cookie);
  ok(`[${user.username}] 备份跑完`, Boolean(status && status.lastRunAt), JSON.stringify(status));
  const list = await raw('/api/v1/backup/list', { cookie: user.cookie });
  const items = (list.body && list.body.items) || [];
  const manual = items.filter((it) => /-manual\.tar\.gz$/.test(String(it.name)));
  ok(`[${user.username}] 列表里有 manual 包`, manual.length >= 1, JSON.stringify(items.map((i) => i.name)));
  return manual[0] || null;
}

function manifestOwner(buf) {
  const tar = gunzipSync(buf);
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const size = parseInt(header.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim(), 8) || 0;
    if (name === 'manifest.json') {
      const parsed = JSON.parse(tar.subarray(offset + 512, offset + 512 + size).toString('utf8'));
      return parsed && parsed.owner;
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return null;
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const STAMP = '\\d{8}-\\d{6}';

try {
  const admin = await login('admin', 'admin-pass-123');
  ok('admin 登录成功', admin.body && admin.body.user, JSON.stringify(admin.body));

  const bobUser = await createUser(admin, 'paul', 'paul-pass-123', 'Paul');
  const bob = await login('paul', 'paul-pass-123');
  ok('paul 登录成功', bob.body && bob.body.user, JSON.stringify(bob.body));

  for (const user of [admin, bob]) {
    const item = await manualBackup(user);
    if (!item) continue;
    const name = String(item.name);
    const esc = user.displayName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const exact = new RegExp(`^FnCal-backup-${esc}-${STAMP}-manual\\.tar\\.gz$`);
    // 0.9.16 B12（B12 口径）：显示名优先，取不到才用登录名。
    ok(`[${user.username}] 包名含账号显示名`, exact.test(name), `${name} expected=${user.displayName}`);
    ok(`[${user.username}] 包名不含 uuid`, !UUID_RE.test(name), name);
    ok(`[${user.username}] 包名不含字面量 user`, !name.includes('-user-'), name);
    ok(`[${user.username}] 包名不含 unknown`, !name.includes('-unknown-'), name);

    const dl = await raw(`/api/v1/backup/download?file=${encodeURIComponent(name)}`, { cookie: user.cookie });
    ok(`[${user.username}] 下载 200`, dl.status === 200, String(dl.status));
    const owner = manifestOwner(dl.buf);
    ok(`[${user.username}] manifest.owner.name 是账号显示名`, owner && owner.name === user.displayName, JSON.stringify(owner));
  }

  const accountId = bobUser && (bobUser.id || bobUser.uuid);
  ok('paul 确有 uuid 形态的 id（证明回落会出现在包名里）', Boolean(accountId && UUID_RE.test(String(accountId))), String(accountId));
} finally {
  await new Promise((resolve) => server.close(resolve));
  try { app.close && await app.close(); } catch { /* 忽略 */ }
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`SUMMARY checks=${checks} failed=${failed}`);
process.exit(failed ? 1 : 0);
