#!/usr/bin/env node
/**
 * 0.9.26 R38（口径 `product/0.9.26-批次口径.md` §R38）：其他用户的文件夹访问权限。
 *
 * 用户 2026-11-26 04:31 定的口径：
 *   - 管理员在「安全设置 → 其他用户 → 文件夹访问权限」里给某个用户勾选可访问的 NAS 文件夹；
 *   - 其他用户在编辑器里「从 NAS 文件夹选择文件」与「绑定文件夹」两条路径，都只能用授予目录；
 *   - 授予集为空时列表为空并给空态，不回退到全部允许根；
 *   - 管理员自己不受该限制。
 *
 * 覆盖（每条一行 PASS/FAIL）：
 *   G1 管理员 GET /api/v1/folders/grants → 200，列出用户与其授予项。
 *   G2 非管理员 GET/PUT grants → 403 `folder_grant_forbidden`。
 *   G3 授予项不在允许根内 → 400 `folder_grant_outside_root`；相对路径 → 400 `folder_grant_path_invalid`；不存在的用户 → 400 `folder_grant_user_unknown`。
 *   R1 其他用户 /folders/roots 只回授予根，`restricted:true`。
 *   R2 其他用户 /folders/list 只列授予根；列未授予目录 → 403 `folder_not_granted`。
 *   B1 其他用户绑定未授予目录 → 403 `folder_not_granted`；绑定授予目录 → 2xx。
 *   B2 管理员绑定未授予目录（在允许根内）→ 2xx（不受该限制）。
 *   F1 其他用户从 NAS 挂接未授予目录里的文件 → 403 `folder_not_granted`；挂接授予目录里的文件 → 201。
 *   N1 未授予任何目录的用户：roots 为空、列表为空、from-folder 403 且文案为「管理员还没有给你开放文件夹」。
 *
 * 跑法（cwd 必须是 `code` 目录）：
 *   node app/test/m926-r38-folder-grants.test.mjs
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const TMP = path.join(process.cwd(), 'build-tmp', `tmp-0926-r38-grants-${process.pid}`);
if (!/code[\\/]build-tmp$/.test(path.dirname(TMP))) {
  throw new Error(`临时目录必须在 code/build-tmp 下，实际=${TMP}｜请从 code 目录运行本测试`);
}
const ROOT_A = path.join(TMP, 'vol-a');
const ROOT_B = path.join(TMP, 'vol-b');
const ROOT_C = path.join(TMP, 'vol-c');
fs.rmSync(TMP, { recursive: true, force: true });
for (const dir of [ROOT_A, ROOT_B, ROOT_C]) fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(ROOT_A, 'a.txt'), 'from A\n');
fs.writeFileSync(path.join(ROOT_C, 'c.txt'), 'from C\n');

process.env.TRIM_PKGVAR = TMP;
process.env.CALDAV_ADMIN_PASSWORD = 'admin-pass-123';
process.env.CALDAV_USER = 'admin';
process.env.CALDAV_AUTH = 'on';
process.env.FNCAL_BCRYPT_ROUNDS = '10';
// 三个目录都是 fnOS 授权根：允许根 = A/B/C；管理员只把 A、B 授予其他用户。
process.env.TRIM_DATA_ACCESSIBLE_PATHS = `${ROOT_A};${ROOT_B};${ROOT_C}`;

const { createApp, resolveConfig } = await import('../server.mjs');

const results = [];
let failures = 0;
function record(name, expected, actual, pass, detail = '') {
  results.push({ name, pass });
  if (!pass) failures += 1;
  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${name} | expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}${detail ? ` | ${detail}` : ''}`);
}
const eq = (name, expected, actual, detail = '') => record(name, expected, actual, JSON.stringify(expected) === JSON.stringify(actual), detail);
const ok = (name, actual, detail = '') => record(name, 'true', String(actual), Boolean(actual), detail);

const app = await createApp(resolveConfig(process.env));
const server = app.server || http.createServer((req, res) => app.handleRequest(req, res, { gateway: false }));
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const BASE = `http://127.0.0.1:${server.address().port}`;

async function raw(p, { method = 'GET', body = undefined, cookie = '', csrf = '' } = {}) {
  const init = { method, redirect: 'manual', headers: {} };
  if (cookie) init.headers.cookie = cookie;
  if (csrf) init.headers['x-csrf-token'] = csrf;
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers['content-type'] = 'application/json';
  }
  const res = await fetch(`${BASE}${p}`, init);
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  return { status: res.status, text, body: parsed };
}

async function login(username, password) {
  const res = await fetch(`${BASE}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const body = await res.json();
  const cookie = (res.headers.getSetCookie ? res.headers.getSetCookie() : []).map((item) => item.split(';')[0]).join('; ');
  return { cookie, csrf: body.csrf || '', body };
}

const realA = fs.realpathSync(ROOT_A);
const realB = fs.realpathSync(ROOT_B);
const realC = fs.realpathSync(ROOT_C);

const admin = await login('admin', 'admin-pass-123');
ok('0a 管理员登录拿到 csrf', Boolean(admin.csrf), admin.text ? '' : '');

async function createUser(username) {
  const res = await raw('/api/v1/admin/users', {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
    body: { username, password: 'user-pass-123', role: 'user' },
  });
  if (res.status !== 201 && res.status !== 200) throw new Error(`建用户失败 ${res.status} ${res.text}`);
  return res.body.user;
}
const userU = await createUser('u-granted');
const userV = await createUser('v-empty');
ok('0b 建两个普通用户', Boolean(userU && userU.id && userV && userV.id));

const uAuth = await login('u-granted', 'user-pass-123');
const vAuth = await login('v-empty', 'user-pass-123');

// ── G1/G2/G3 管理端授予集 ────────────────────────────────────────────
{
  const put = await raw('/api/v1/folders/grants', {
    method: 'PUT', cookie: admin.cookie, csrf: admin.csrf,
    body: { userId: userU.id, paths: [realA, realB] },
  });
  eq('G1a 管理员授予 A、B → 200', 200, put.status, put.text.slice(0, 160));
  eq('G1b 回执带两条授予项', 2, put.body && put.body.paths ? put.body.paths.length : -1);

  const got = await raw('/api/v1/folders/grants', { cookie: admin.cookie, csrf: admin.csrf });
  eq('G1c GET grants → 200', 200, got.status);
  const row = got.body && Array.isArray(got.body.users)
    ? got.body.users.find((item) => item.id === userU.id)
    : null;
  eq('G1d 授予集按用户读回 2 条', 2, row && Array.isArray(row.paths) ? row.paths.length : -1);

  const deniedGet = await raw('/api/v1/folders/grants', { cookie: uAuth.cookie, csrf: uAuth.csrf });
  eq('G2a 普通用户 GET grants → 403', 403, deniedGet.status);
  eq('G2b 错误码 folder_grant_forbidden', 'folder_grant_forbidden', deniedGet.body && deniedGet.body.code);
  const deniedPut = await raw('/api/v1/folders/grants', {
    method: 'PUT', cookie: uAuth.cookie, csrf: uAuth.csrf,
    body: { userId: userU.id, paths: [realC] },
  });
  eq('G2c 普通用户 PUT grants → 403', 403, deniedPut.status);

  const outside = await raw('/api/v1/folders/grants', {
    method: 'PUT', cookie: admin.cookie, csrf: admin.csrf,
    body: { userId: userU.id, paths: [TMP] },
  });
  eq('G3a 授予允许根之外的目录 → 400 folder_grant_outside_root', 'folder_grant_outside_root', outside.body && outside.body.code, String(outside.status));

  const relative = await raw('/api/v1/folders/grants', {
    method: 'PUT', cookie: admin.cookie, csrf: admin.csrf,
    body: { userId: userU.id, paths: ['relative/path'] },
  });
  eq('G3b 相对路径 → 400 folder_grant_path_invalid', 'folder_grant_path_invalid', relative.body && relative.body.code);

  const ghost = await raw('/api/v1/folders/grants', {
    method: 'PUT', cookie: admin.cookie, csrf: admin.csrf,
    body: { userId: 'no-such-user', paths: [realA] },
  });
  eq('G3c 不存在的用户 → 400 folder_grant_user_unknown', 'folder_grant_user_unknown', ghost.body && ghost.body.code);

  // 越权尝试不应改动已存授予集。
  const after = await raw('/api/v1/folders/grants', { cookie: admin.cookie, csrf: admin.csrf });
  const row2 = after.body && Array.isArray(after.body.users)
    ? after.body.users.find((item) => item.id === userU.id)
    : null;
  eq('G3d 失败的授予不污染已有授予集', 2, row2 && Array.isArray(row2.paths) ? row2.paths.length : -1);
}

// ── R1/R2 其他用户只看授予根 ─────────────────────────────────────────
{
  const roots = await raw('/api/v1/folders/roots', { cookie: uAuth.cookie, csrf: uAuth.csrf });
  eq('R1a 其他用户 roots → 200', 200, roots.status);
  const paths = roots.body && Array.isArray(roots.body.roots) ? roots.body.roots.map((item) => item.path) : [];
  eq('R1b 只回授予的两个根', 2, paths.length, JSON.stringify(paths));
  eq('R1c 不含未授予的 C', false, paths.includes(realC));
  eq('R1d 标记 restricted', true, roots.body && roots.body.restricted === true);

  const list = await raw('/api/v1/folders/list', { cookie: uAuth.cookie, csrf: uAuth.csrf });
  eq('R2a 无 path 列授予根 → 200', 200, list.status);
  const entries = list.body && Array.isArray(list.body.entries) ? list.body.entries.map((item) => item.path) : [];
  eq('R2b 第一层只列授予的两个根', 2, entries.length, JSON.stringify(entries));
  eq('R2c 列表不含 C', false, entries.includes(realC));

  const denied = await raw(`/api/v1/folders/list?path=${encodeURIComponent(realC)}`, { cookie: uAuth.cookie, csrf: uAuth.csrf });
  eq('R2d 列未授予目录 → 403', 403, denied.status);
  eq('R2e 错误码 folder_not_granted', 'folder_not_granted', denied.body && denied.body.code);

  const inside = await raw(`/api/v1/folders/list?path=${encodeURIComponent(realA)}`, { cookie: uAuth.cookie, csrf: uAuth.csrf });
  eq('R2f 列授予目录 → 200', 200, inside.status);
  const names = inside.body && Array.isArray(inside.body.entries) ? inside.body.entries.map((item) => item.name) : [];
  eq('R2g 授予目录内容可见（a.txt）', true, names.includes('a.txt'), JSON.stringify(names));
}

const NOW = Date.now();

async function createEvent(auth, uid) {
  const res = await raw(`/api/v1/kv/cal:default:evt:${uid}`, {
    method: 'PUT', cookie: auth.cookie, csrf: auth.csrf,
    body: { title: uid, start: NOW + 3600000, end: NOW + 7200000 },
  });
  ok(`准备事件 ${uid} → 2xx`, res.status === 200 || res.status === 201, `${res.status} ${res.text.slice(0, 120)}`);
}

// ── B1/B2 绑定文件夹 ────────────────────────────────────────────────
{
  const denied = await raw('/api/v1/kv/cal:default:evt:r38-u-deny', {
    method: 'PUT', cookie: uAuth.cookie, csrf: uAuth.csrf,
    body: { title: 'U 绑 C', start: NOW + 3600000, end: NOW + 7200000, folder: realC },
  });
  eq('B1a 其他用户绑定未授予目录 → 403', 403, denied.status, denied.text.slice(0, 160));
  eq('B1b 错误码 folder_not_granted', 'folder_not_granted', denied.body && denied.body.code);

  const allowed = await raw('/api/v1/kv/cal:default:evt:r38-u-ok', {
    method: 'PUT', cookie: uAuth.cookie, csrf: uAuth.csrf,
    body: { title: 'U 绑 A', start: NOW + 3600000, end: NOW + 7200000, folder: realA },
  });
  eq('B1c 其他用户绑定授予目录 → 2xx', true, allowed.status === 200 || allowed.status === 201, String(allowed.status));

  const adminOk = await raw('/api/v1/kv/cal:default:evt:r38-admin-c', {
    method: 'PUT', cookie: admin.cookie, csrf: admin.csrf,
    body: { title: '管理员绑 C', start: NOW + 3600000, end: NOW + 7200000, folder: realC },
  });
  eq('B2a 管理员绑定未授予目录（在允许根内）→ 2xx', true, adminOk.status === 200 || adminOk.status === 201, String(adminOk.status));
}

// ── F1 从 NAS 文件夹挂接文件 ─────────────────────────────────────────
{
  await createEvent(uAuth, 'r38-from-c');
  await createEvent(uAuth, 'r38-from-a');
  const denied = await raw('/api/v1/calendars/default/events/r38-from-c/attachments/from-folder', {
    method: 'POST', cookie: uAuth.cookie, csrf: uAuth.csrf,
    body: { paths: [path.join(realC, 'c.txt')] },
  });
  eq('F1a 挂接未授予目录里的文件 → 403', 403, denied.status, denied.text.slice(0, 200));
  eq('F1b 错误码 folder_not_granted', 'folder_not_granted', denied.body && denied.body.code);

  const allowed = await raw('/api/v1/calendars/default/events/r38-from-a/attachments/from-folder', {
    method: 'POST', cookie: uAuth.cookie, csrf: uAuth.csrf,
    body: { paths: [path.join(realA, 'a.txt')] },
  });
  eq('F1c 挂接授予目录里的文件 → 201', 201, allowed.status, allowed.text.slice(0, 200));
}

// ── N1 未授予任何目录 ───────────────────────────────────────────────
{
  await createEvent(vAuth, 'r38-v-from');
  const roots = await raw('/api/v1/folders/roots', { cookie: vAuth.cookie, csrf: vAuth.csrf });
  eq('N1a 未授予用户 roots → 200', 200, roots.status);
  eq('N1b 根为空', 0, roots.body && Array.isArray(roots.body.roots) ? roots.body.roots.length : -1);
  eq('N1c 标记 restricted', true, roots.body && roots.body.restricted === true);

  const list = await raw('/api/v1/folders/list', { cookie: vAuth.cookie, csrf: vAuth.csrf });
  eq('N1d 未授予用户列表为空', 200, list.status);
  eq('N1e entries 为空数组', 0, list.body && Array.isArray(list.body.entries) ? list.body.entries.length : -1);
  eq('N1f 不回退到全部允许根', true, list.body && list.body.grant && list.body.grant.restricted === true);

  const bind = await raw('/api/v1/kv/cal:default:evt:r38-v-bind', {
    method: 'PUT', cookie: vAuth.cookie, csrf: vAuth.csrf,
    body: { title: 'V 绑 A', start: NOW + 3600000, end: NOW + 7200000, folder: realA },
  });
  eq('N1g 未授予用户绑定 → 403', 403, bind.status);

  const from = await raw('/api/v1/calendars/default/events/r38-v-from/attachments/from-folder', {
    method: 'POST', cookie: vAuth.cookie, csrf: vAuth.csrf,
    body: { paths: [path.join(realA, 'a.txt')] },
  });
  eq('N1h 未授予用户挂接 → 403', 403, from.status);
  eq('N1i 中文文案', '管理员还没有给你开放文件夹', from.body && from.body.message, from.text.slice(0, 120));
}

server.close();

console.log(`\nSUMMARY: pass=${results.filter((item) => item.pass).length} fail=${failures}`);
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
process.exit(failures ? 1 : 0);
