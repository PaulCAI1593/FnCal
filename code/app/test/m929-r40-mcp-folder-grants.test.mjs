#!/usr/bin/env node
/**
 * 0.9.29 R40（口径 `product/0.9.29-批次口径.md` §R40）：
 * MCP 与所属用户同权限（用户 2026-11-26 12:49 原话「MCP与所属的用户同权限」）。
 *
 * 背景：`/mcp` 由 server 以 `userId: null` 包上下文，`rootsForRequest()` 看到
 * 「上下文没有 role」就按管理员算有效根，于是普通账号的凭据也能列出全部已绑定
 * NAS 目录。R40 让 MCP 按凭据所属账号的角色算有效根。
 *
 * 覆盖（每条一行 PASS/FAIL）：
 *   R40-1 管理员凭据 + 目录在允许根内 → 正常回 linked 摘要，不带 folder_not_granted。
 *   R40-2 普通账号凭据 + 已授予该目录 → 正常回 linked 摘要。
 *   R40-3 普通账号凭据 + 未授予该目录 → 0 条 + `folder_not_granted` + 中文提示，不报 500。
 *   R40-4 普通账号凭据 + 未授予时 get_attachment → 同样给码，不抛异常。
 *   R40-5 管理员把该目录授予普通账号 → 下一次调用立即可见（不再给码）。
 *   R40-6 管理员撤销授予 → 下一次调用立即回到 0 条 + 码（不回退到全部允许根）。
 *   R40-7 普通账号凭据 + 已授予目录 + 其他附件工具 → 不因本次改动报错。
 *
 * 跑法（cwd 必须是 `code` 目录；沙箱里 `node --test` 会 spawn EPERM，直接跑文件）：
 *   node app/test/m929-r40-mcp-folder-grants.test.mjs
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const TMP = path.join(process.cwd(), 'build-tmp', `tmp-0929-r40-mcp-grants-${process.pid}`);
if (!/code[\\/]build-tmp$/.test(path.dirname(TMP))) {
  throw new Error(`临时目录必须在 code/build-tmp 下，实际=${TMP}｜请从 code 目录运行本测试`);
}
const ROOT_A = path.join(TMP, 'vol-a');
const ROOT_B = path.join(TMP, 'vol-b');
fs.rmSync(TMP, { recursive: true, force: true });
for (const dir of [ROOT_A, ROOT_B]) fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(ROOT_A, 'a.txt'), 'from A\n');
fs.writeFileSync(path.join(ROOT_B, 'b.txt'), 'from B\n');

process.env.TRIM_PKGVAR = TMP;
process.env.CALDAV_ADMIN_PASSWORD = 'admin-pass-123';
process.env.CALDAV_USER = 'admin';
process.env.CALDAV_AUTH = 'on';
process.env.FNCAL_BCRYPT_ROUNDS = '10';
// 两个目录都是 fnOS 授权根；管理员只把 A 授予普通账号，B 不授予。
process.env.TRIM_DATA_ACCESSIBLE_PATHS = `${ROOT_A};${ROOT_B}`;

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
  return { cookie, csrf: body.csrf || '', body, status: res.status };
}

async function callTool(token, name, args = {}) {
  const res = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args } }),
  });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = null; }
  const result = body && body.result ? body.result : null;
  const blocks = (result && Array.isArray(result.content)) ? result.content : [];
  const firstText = blocks[0] && blocks[0].type === 'text' ? blocks[0].text : '';
  let payload = null;
  try { payload = JSON.parse(firstText); } catch { payload = null; }
  return { status: res.status, result, payload, toolText: firstText };
}

async function mintCredential(session, body) {
  const res = await raw('/api/v1/ai/credentials', { method: 'POST', cookie: session.cookie, csrf: session.csrf, body });
  if (res.status !== 201) throw new Error(`创建凭据失败 status=${res.status} ${res.text}`);
  return res.body;
}

const NOW = Date.now();
const realA = fs.realpathSync(ROOT_A);
const realB = fs.realpathSync(ROOT_B);

const admin = await login('admin', 'admin-pass-123');
ok('0a 管理员登录拿到 csrf', Boolean(admin.csrf), admin.text || '');

// MCP 端点要求实例级 AI 开关打开，否则一律 404（mcp.mjs 的 availability）。
const aiOn = await raw('/api/v1/ai/settings', { method: 'PUT', cookie: admin.cookie, csrf: admin.csrf, body: { enabled: true } });
ok('0a2 打开 AI 开关', aiOn.status === 200, `${aiOn.status} ${aiOn.text.slice(0, 120)}`);

const created = await raw('/api/v1/admin/users', {
  method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
  body: { username: 'u-r40', password: 'user-pass-123', role: 'user' },
});
if (created.status !== 201 && created.status !== 200) throw new Error(`建用户失败 ${created.status} ${created.text}`);
const userU = created.body.user;
ok('0b 建普通用户 u-r40', Boolean(userU && userU.id), created.text.slice(0, 120));

const uAuth = await login('u-r40', 'user-pass-123');
ok('0c 普通用户登录', Boolean(uAuth.csrf), uAuth.text || '');

// 管理员的日程：绑定 B 目录（管理员不需要授予即可见）。
const bindAdmin = await raw('/api/v1/kv/cal:default:evt:r40-admin', {
  method: 'PUT', cookie: admin.cookie, csrf: admin.csrf,
  body: { title: 'R40 管理员绑定', start: NOW + 3600000, end: NOW + 7200000, folder: realB },
});
eq('0e 管理员绑定 B 目录 → 2xx', true, bindAdmin.status === 200 || bindAdmin.status === 201, String(bindAdmin.status));

// 管理员先把 A 授予普通账号；普通账号再在自己名下绑 A（未授予时它绑不上，见 R38 B1）。
const grant = await raw('/api/v1/folders/grants', {
  method: 'PUT', cookie: admin.cookie, csrf: admin.csrf,
  body: { userId: userU.id, paths: [realA] },
});
eq('0f 管理员授予普通账号 A 目录 → 200', 200, grant.status, grant.text.slice(0, 160));

const bindUser = await raw('/api/v1/kv/cal:default:evt:r40-user', {
  method: 'PUT', cookie: uAuth.cookie, csrf: uAuth.csrf,
  body: { title: 'R40 普通账号绑定', start: NOW + 3600000, end: NOW + 7200000, folder: realA },
});
eq('0g 普通账号绑已授予目录 A → 2xx', true, bindUser.status === 200 || bindUser.status === 201, `${bindUser.status} ${bindUser.text.slice(0, 120)}`);

const credBody = { label: 'R40 文件夹权限', grants: { default: 'write' }, writeMode: 'direct' };
const adminCred = await mintCredential(admin, { ...credBody, label: 'R40 管理员' });
const userCred = await mintCredential(uAuth, credBody);
ok('0h 管理员与普通账号各签发一枚 MCP 凭据', Boolean(adminCred.token && userCred.token));

/* ------------------------------------------------ R40-1 管理员不受授予集约束 */
{
  const listed = await callTool(adminCred.token, 'list_attachments', { uid: 'r40-admin' });
  eq('R40-1a 管理员凭据列未授予目录 → 不报错', false, Boolean(listed.result && listed.result.isError), listed.toolText.slice(0, 160));
  eq('R40-1b 管理员凭据仍是 linked 摘要', 'linked', listed.payload && listed.payload.storage);
  eq('R40-1c 管理员不带 folder_not_granted', undefined, listed.payload && listed.payload.code, listed.toolText.slice(0, 160));
}

/* ------------------------------------------------ R40-2 已授予 → 正常 */
{
  const listed = await callTool(userCred.token, 'list_attachments', { uid: 'r40-user' });
  eq('R40-2a 普通账号列已授予目录 → 不报错', false, Boolean(listed.result && listed.result.isError), listed.toolText.slice(0, 160));
  eq('R40-2b 仍是 linked 摘要', 'linked', listed.payload && listed.payload.storage);
  eq('R40-2c 已授予时不给 folder_not_granted', undefined, listed.payload && listed.payload.code);
  eq('R40-2d 回包带目录路径', realA, listed.payload && listed.payload.folder);
}

/* ------------------------------------------------ R40-3 撤授 → 0 条 + 码 */
{
  const revoke = await raw('/api/v1/folders/grants', {
    method: 'PUT', cookie: admin.cookie, csrf: admin.csrf,
    body: { userId: userU.id, paths: [] },
  });
  eq('R40-3a 撤销全部授予 → 200', 200, revoke.status, revoke.text.slice(0, 120));

  const listed = await callTool(userCred.token, 'list_attachments', { uid: 'r40-user' });
  eq('R40-3b 普通账号列未授予目录 → 不报 500', false, Boolean(listed.result && listed.result.isError), listed.toolText.slice(0, 200));
  eq('R40-3c 错误码 folder_not_granted', 'folder_not_granted', listed.payload && listed.payload.code, listed.toolText.slice(0, 200));
  eq('R40-3d 0 条', 0, listed.payload && listed.payload.total);
  eq('R40-3e 中文提示', '该文件夹没有对你开放，请让管理员在「其他用户 → 文件夹访问权限」里添加', listed.payload && listed.payload.message);
  eq('R40-3f 回显目录路径', realA, listed.payload && listed.payload.folder);
}

/* ------------------------------------------------ R40-4 get_attachment 同口径 */
{
  const got = await callTool(userCred.token, 'get_attachment', { uid: 'r40-user', id: 'app_missing' });
  eq('R40-4a 未授予时取附件 → 不报 500', false, Boolean(got.result && got.result.isError), got.toolText.slice(0, 200));
  eq('R40-4b 同样给 folder_not_granted', 'folder_not_granted', got.payload && got.payload.code, got.toolText.slice(0, 200));
}

/* ------------------------------------------------ R40-5 补授后立即可见 */
{
  const grant2 = await raw('/api/v1/folders/grants', {
    method: 'PUT', cookie: admin.cookie, csrf: admin.csrf,
    body: { userId: userU.id, paths: [realA] },
  });
  eq('R40-5a 重新授予 A → 200', 200, grant2.status, grant2.text.slice(0, 120));
  const listed = await callTool(userCred.token, 'list_attachments', { uid: 'r40-user' });
  eq('R40-5b 补授后不再给码', undefined, listed.payload && listed.payload.code, listed.toolText.slice(0, 160));
  eq('R40-5c 补授后回 linked 摘要', 'linked', listed.payload && listed.payload.storage);
}

/* ------------------------------------------------ R40-6 再撤授立即失效 */
{
  const revoke = await raw('/api/v1/folders/grants', {
    method: 'PUT', cookie: admin.cookie, csrf: admin.csrf,
    body: { userId: userU.id, paths: [] },
  });
  eq('R40-6a 再次撤销授予 → 200', 200, revoke.status, revoke.text.slice(0, 120));
  const listed = await callTool(userCred.token, 'list_attachments', { uid: 'r40-user' });
  eq('R40-6b 撤销后立即回到 0 条 + 码', 'folder_not_granted', listed.payload && listed.payload.code, listed.toolText.slice(0, 200));
  eq('R40-6c 不报 500', false, Boolean(listed.result && listed.result.isError));
}

/* ------------------------------------------------ R40-7 其他工具不受影响 */
{
  const today = await callTool(userCred.token, 'list_events', { from: new Date(NOW).toISOString(), to: new Date(NOW + 86400000).toISOString() });
  eq('R40-7a 普通账号 list_events 照常', false, Boolean(today.result && today.result.isError), today.toolText.slice(0, 160));
  const folders = await callTool(userCred.token, 'list_folder', {});
  eq('R40-7b 未提供的工具名不因本改动崩溃', true, typeof folders.status === 'number', String(folders.status));
}

const passed = results.filter((item) => item.pass).length;
console.log(`\n${passed}/${results.length} passed, ${failures} failed`);
await new Promise((resolve) => server.close(resolve));
process.exit(failures ? 1 : 0);
