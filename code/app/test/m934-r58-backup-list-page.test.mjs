#!/usr/bin/env node
/**
 * 0.9.34 R58：备份列表分页（不再写死 20 条）
 *
 * 口径（`product/0.9.34-批次口径.md` §二·R58）：
 *   - `GET /api/v1/backup/list` 接受 `limit`（默认 50、上限 200）与 `offset`，
 *     响应带 `total` 与 `hasMore`。
 *   - 造 23 个备份：`limit=50` 一次拿 23 条且 `total=23`、`hasMore=false`；
 *     `limit=20` 必须 `hasMore=true`，带 `offset=20` 能取到剩余 3 条。
 *
 * 跑法（cwd 必须是 `code` 目录）：
 *   node app/test/m934-r58-backup-list-page.test.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';

const TMP = path.join(process.cwd(), 'build-tmp', `tmp-0934-r58-${process.pid}`);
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

let pass = 0;
let fail = 0;
function check(name, expected, actual, detail = '') {
  const okv = expected === actual;
  if (okv) pass += 1;
  else fail += 1;
  console.log(`[${okv ? 'PASS' : 'FAIL'}] ${name} | expected=${expected} actual=${actual}${detail ? ` | ${detail}` : ''}`);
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
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  return { status: res.status, text, body: parsed };
}

async function login() {
  const res = await fetch(`${BASE}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'admin-pass-123' }),
  });
  const body = await res.json();
  const cookie = (res.headers.getSetCookie ? res.headers.getSetCookie() : []).map((item) => item.split(';')[0]).join('; ');
  return { body, cookie, csrf: body.csrf || '' };
}

async function waitRun(cookie, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const st = await raw('/api/v1/backup/status', { cookie });
    const status = (st.body && st.body.status) || {};
    if (!status.running && status.lastRunAt) return status;
    await new Promise((r) => setTimeout(r, 120));
  }
  return null;
}

/** 在 TMP 下找本机备份目录（`<userDir>/backups`）。 */
function findBackupDir(root) {
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const full = path.join(dir, entry.name);
      if (entry.name === 'backups') return full;
      stack.push(full);
    }
  }
  return '';
}

try {
  const admin = await login();
  // 保留数量调大，避免轮换把造出来的文件删掉。
  await raw('/api/v1/backup/settings', {
    method: 'PUT', cookie: admin.cookie, csrf: admin.csrf,
    body: JSON.stringify({ scope: { settings: true, calendars: false, attachments: false }, retention: 100 }),
  });
  const run = await raw('/api/v1/backup/run', { method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: '{}' });
  check('R58-A1 run 202', 202, run.status);
  const status = await waitRun(admin.cookie);
  check('R58-A2 备份完成', true, Boolean(status && status.lastRunAt));

  const firstList = await raw('/api/v1/backup/list', { cookie: admin.cookie });
  check('R58-A3 首次列表 200', 200, firstList.status);
  const realItems = (firstList.body && firstList.body.items) || [];
  check('R58-A4 首次列表 1 条', 1, realItems.length, JSON.stringify(realItems.map((it) => it.name)));
  check('R58-A5 回 total', 1, firstList.body && firstList.body.total);
  check('R58-A6 回 hasMore=false', false, firstList.body && firstList.body.hasMore);
  check('R58-A7 回 limit 默认 50', 50, firstList.body && firstList.body.limit);

  // 造够 23 个：真实备份 1 个 + 复制 22 个（文件名符合 NEW_NAME_RE，列表只按后缀与文件收）。
  const dir = findBackupDir(TMP);
  check('R58-A8 找到备份目录', true, Boolean(dir), dir);
  const src = path.join(dir, realItems[0].name);
  const parts = realItems[0].name.split('-');
  const owner = parts[2];
  for (let i = 0; i < 22; i += 1) {
    const stamp = `20261126-10${String(i).padStart(2, '0')}00`;
    fs.copyFileSync(src, path.join(dir, `FnCal-backup-${owner}-${stamp}-manual.tar.gz`));
  }

  const p50 = await raw('/api/v1/backup/list?limit=50', { cookie: admin.cookie });
  check('R58-B1 limit=50 一次 23 条', 23, (p50.body.items || []).length);
  check('R58-B2 limit=50 total=23', 23, p50.body.total);
  check('R58-B3 limit=50 hasMore=false', false, p50.body.hasMore);

  const pDefault = await raw('/api/v1/backup/list', { cookie: admin.cookie });
  check('R58-B4 不带参数仍 23 条（不再截 20）', 23, (pDefault.body.items || []).length);
  check('R58-B5 不带参数 limit=50', 50, pDefault.body.limit);

  const p20 = await raw('/api/v1/backup/list?limit=20', { cookie: admin.cookie });
  check('R58-C1 limit=20 回 20 条', 20, (p20.body.items || []).length);
  check('R58-C2 limit=20 total=23', 23, p20.body.total);
  check('R58-C3 limit=20 hasMore=true', true, p20.body.hasMore);
  check('R58-C4 limit=20 offset=0', 0, p20.body.offset);

  const pRest = await raw('/api/v1/backup/list?limit=20&offset=20', { cookie: admin.cookie });
  check('R58-C5 offset=20 取到剩余 3 条', 3, (pRest.body.items || []).length);
  check('R58-C6 offset=20 hasMore=false', false, pRest.body.hasMore);
  const firstPage = (p20.body.items || []).map((it) => it.name);
  const secondPage = (pRest.body.items || []).map((it) => it.name);
  check('R58-C7 两页不重复', 0, secondPage.filter((name) => firstPage.includes(name)).length);
  check('R58-C8 两页合计 23 条', 23, new Set([...firstPage, ...secondPage]).size);

  const pMax = await raw('/api/v1/backup/list?limit=999', { cookie: admin.cookie });
  check('R58-D1 limit 夹到上限 200', 200, pMax.body.limit);
  check('R58-D2 上限请求仍 23 条', 23, (pMax.body.items || []).length);

  const pBad = await raw('/api/v1/backup/list?limit=abc', { cookie: admin.cookie });
  check('R58-D3 非法 limit 回落 50', 50, pBad.body.limit);

  const pZero = await raw('/api/v1/backup/list?limit=0', { cookie: admin.cookie });
  check('R58-D4 limit=0 夹到 1', 1, pZero.body.limit);
  check('R58-D5 limit=0 仍 hasMore=true', true, pZero.body.hasMore);

  const pBeyond = await raw('/api/v1/backup/list?limit=50&offset=100', { cookie: admin.cookie });
  check('R58-D6 offset 越界回空列表', 0, (pBeyond.body.items || []).length);
  check('R58-D7 offset 越界 hasMore=false', false, pBeyond.body.hasMore);
  check('R58-D8 offset 越界 total 不变', 23, pBeyond.body.total);

  const pNeg = await raw('/api/v1/backup/list?offset=-5&limit=3', { cookie: admin.cookie });
  check('R58-D9 负 offset 夹到 0', 0, pNeg.body.offset);
  check('R58-D10 负 offset 回第一页 3 条', 3, (pNeg.body.items || []).length);

  // 未登录仍 401（分页不放开权限）
  const anon = await raw('/api/v1/backup/list?limit=50');
  check('R58-E1 未登录 401', 401, anon.status);
} finally {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`SUMMARY checks=${pass + fail} failed=${fail}`);
process.exit(fail ? 1 : 0);
