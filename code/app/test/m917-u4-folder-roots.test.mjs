#!/usr/bin/env node
/**
 * 0.9.17 U4：多个授权根全部列出（口径 `product/0.9.17-批次口径.md` §U4）。
 *
 * 现状核实：`lib/folders.mjs` 的 `folderRootsOf` 返回数组、`resolveRoots` 逐根解析，
 * 根层（GET /api/v1/folders/list 不带 path）逐个标 `root:true`。本文件把「多根」
 * 固定成用例：两个授权根都出现、计数与实际根数一致、收窄后只列剩余根、
 * 第二个根下的子目录可正常列出（绑定后可预览的前提）。
 *
 * 跑法（cwd 必须是 `code` 目录）：node app/test/m917-u4-folder-roots.test.mjs
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const TMP = path.join(process.cwd(), 'build-tmp', `tmp-0917-u4-roots-${process.pid}`);
if (!/code[\\/]build-tmp$/.test(path.dirname(TMP))) {
  throw new Error(`临时目录必须在 code/build-tmp 下，实际=${TMP}｜请从 code 目录运行本测试`);
}
const A = path.join(TMP, 'vol-a');
const B = path.join(TMP, 'vol-b');
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(path.join(B, 'sub'), { recursive: true });
fs.mkdirSync(A, { recursive: true });

process.env.TRIM_PKGVAR = TMP;
process.env.CALDAV_ADMIN_PASSWORD = 'admin-pass-123';
process.env.CALDAV_USER = 'admin';
process.env.CALDAV_AUTH = 'on';
process.env.FNCAL_BCRYPT_ROUNDS = '10';
process.env.TRIM_DATA_ACCESSIBLE_PATHS = `${A};${B}`;

const { createApp, resolveConfig } = await import('../server.mjs');
const { folderRootsOf, normalizeRoots } = await import('../lib/folders.mjs');

let checks = 0;
let failed = 0;
function ok(name, cond, detail = '') {
  checks += 1;
  if (!cond) failed += 1;
  console.log(`[${cond ? 'PASS' : 'FAIL'}] ${name}${detail ? ` | ${detail}` : ''}`);
}
const eq = (name, expected, actual) => ok(name, JSON.stringify(expected) === JSON.stringify(actual), `expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`);

const app = await createApp(resolveConfig(process.env));
const server = app.server || http.createServer((req, res) => app.handleRequest(req, res, { gateway: false }));
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const BASE = `http://127.0.0.1:${server.address().port}`;

async function raw(p, { method = 'GET', body, cookie, csrf } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (cookie) headers.Cookie = cookie;
  if (csrf) headers['x-csrf-token'] = csrf;
  const res = await fetch(BASE + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status, text, json, headers: res.headers };
}

const first = await raw('/api/v1/auth/login', { method: 'POST', body: { username: 'admin', password: 'admin-pass-123' } });
const login = first.json;
ok('登录成功', first.status === 200 && login && login.ok === true, `status=${first.status}`);
const sessionCookie = String(first.headers.get('set-cookie') || '').split(';')[0];
const csrfToken = login && login.csrf;

// 1. 授权两个根、settings 未配置 → folderRootsOf 两根齐全（顺序与授权一致）。
const roots = folderRootsOf(null);
eq('1a folderRootsOf 返回两个授权根', 2, roots.length);
eq('1b 根目录与授权一致', [fs.realpathSync(A), fs.realpathSync(B)], roots.map((p) => fs.realpathSync(p)));

// 2. 根层列全部根：两项、都 root:true、计数一致。
const list = await raw('/api/v1/folders/list', { cookie: sessionCookie });
ok('2a 根层 200', list.status === 200 && list.json && list.json.ok === true, `status=${list.status}`);
const entries = (list.json && list.json.entries) || [];
eq('2b 根层列出两项', 2, entries.length);
ok('2c 两项都标 root:true', entries.every((e) => e.type === 'dir' && e.root === true), JSON.stringify(entries.map((e) => e.root)));
ok('2d 两项路径互不相同', new Set(entries.map((e) => e.path)).size === 2);
eq('2e effectiveCount 与根数一致', 2, list.json && list.json.authorisation && list.json.authorisation.effectiveCount);
eq('2f 根层 path 为空', '', list.json && list.json.path);

// 3. 收窄到第二个根 → 只列它，计数随之变 1。
const sel = await raw('/api/v1/kv/cal%3Asettings', { method: 'PUT', cookie: sessionCookie, csrf: csrfToken, body: { folderRoots: [fs.realpathSync(B)] } });
ok('3a 收窄设置保存成功', sel.status === 200 && sel.json && sel.json.ok === true, `status=${sel.status} text=${String(sel.text).slice(0, 120)}`);
const list2 = await raw('/api/v1/folders/list', { cookie: sessionCookie });
const entries2 = (list2.json && list2.json.entries) || [];
eq('3b 收窄后只列一个根', 1, entries2.length);
eq('3c 列出的是第二个根', fs.realpathSync(B), entries2[0] && fs.realpathSync(entries2[0].path));
eq('3d effectiveCount 跟随收窄', 1, list2.json && list2.json.authorisation && list2.json.authorisation.effectiveCount);
eq('3e authorisedCount 仍是授权总数', 2, list2.json && list2.json.authorisation && list2.json.authorisation.authorisedCount);

// 4. 第二个根下的子目录可列（绑定后可浏览/预览的前提）。
const sub = await raw(`/api/v1/folders/list?path=${encodeURIComponent(path.join(fs.realpathSync(B), 'sub'))}`, { cookie: sessionCookie });
ok('4a 第二个根的子目录可列', sub.status === 200 && sub.json && sub.json.ok === true, `status=${sub.status} text=${String(sub.text).slice(0, 120)}`);
eq('4b 列出的 path 是子目录', fs.realpathSync(path.join(B, 'sub')), sub.json && fs.realpathSync(sub.json.path));

// 5. 多根上限与去重口径不变。
eq('5a normalizeRoots 去重', 1, normalizeRoots([A, A]).length);
let tooMany = false;
try { normalizeRoots(['/a', '/b', '/c', '/d']); } catch { tooMany = true; }
ok('5b 超过 maxRoots 抛错', tooMany);

console.log(`SUMMARY checks=${checks} failed=${failed}`);
server.close();
process.exit(failed ? 1 : 0);
