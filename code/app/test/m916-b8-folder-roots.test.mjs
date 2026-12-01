#!/usr/bin/env node
/**
 * 0.9.16 B8：fnOS 授权根回退 + 根层空态分因（口径 `product/0.9.16-批次口径.md` §B8）。
 *
 * 背景：`code/web/src` 没有任何写 `settings.folderRoots` 的入口，用户只在 fnOS 授权并
 * 重启后收窄列表仍为空 → 编辑器「选择文件夹」根层空、显示「没有可用目录」。
 *
 * 用例（派单要求四条）：
 *   1. 授权根非空 + settings.folderRoots 空 → 回退到授权根；
 *   2. 授权根非空 + 有收窄列表 → 取交集（越界项丢弃）；
 *   3. 授权关闭（本地/测试）→ 返回收窄列表，不回退、不报错；
 *   4. GET /api/v1/folders/list 无 path、folderRoots 空 → entries 非空、首项 root:true，
 *      并带 `authorisation {enabled, authorisedCount, effectiveCount}` 供前端分因。
 *
 * 跑法（cwd 必须是 `code` 目录）：
 *   node app/test/m916-b8-folder-roots.test.mjs
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const TMP = path.join(process.cwd(), 'build-tmp', `tmp-0916-b8-roots-${process.pid}`);
if (!/code[\\/]build-tmp$/.test(path.dirname(TMP))) {
  throw new Error(`临时目录必须在 code/build-tmp 下，实际=${TMP}｜请从 code 目录运行本测试`);
}
const NAS = path.join(TMP, 'vol-nas');
const NAS2 = path.join(TMP, 'vol-second');
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(NAS, { recursive: true });
fs.mkdirSync(NAS2, { recursive: true });

process.env.TRIM_PKGVAR = TMP;
process.env.CALDAV_ADMIN_PASSWORD = 'admin-pass-123';
process.env.CALDAV_USER = 'admin';
process.env.CALDAV_AUTH = 'on';
process.env.FNCAL_BCRYPT_ROUNDS = '10';
// 授权根是启动快照：设两个，供「回退」与「交集」两条用例。
process.env.TRIM_DATA_ACCESSIBLE_PATHS = `${NAS};${NAS2}`;

const { createApp, resolveConfig } = await import('../server.mjs');
const { folderRootsOf, normalizeRoots } = await import('../lib/folders.mjs');
const { authorisedRoots, authorisationEnabled } = await import('../lib/trim-acl.mjs');

const results = [];
let failures = 0;
function record(name, expected, actual, pass, detail = '') {
  results.push({ name, pass });
  if (!pass) failures += 1;
  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${name} | expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}${detail ? ` | ${detail}` : ''}`);
}
const eq = (name, expected, actual, detail = '') => record(name, expected, actual, JSON.stringify(expected) === JSON.stringify(actual), detail);

const app = await createApp(resolveConfig(process.env));
const server = app.server || http.createServer((req, res) => app.handleRequest(req, res, { gateway: false }));
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const BASE = `http://127.0.0.1:${server.address().port}`;

const real = (p) => fs.realpathSync(p);

async function login() {
  const res = await fetch(`${BASE}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'admin-pass-123' }),
  });
  const body = await res.json();
  const cookie = (res.headers.getSetCookie ? res.headers.getSetCookie() : []).map((item) => item.split(';')[0]).join('; ');
  return { cookie, csrf: body.csrf || '' };
}

async function getJson(p, auth) {
  const res = await fetch(`${BASE}${p}`, { headers: { cookie: auth.cookie, 'x-csrf-token': auth.csrf } });
  return { status: res.status, body: await res.json().catch(() => null) };
}

// ── 前置：授权快照确实读进了两个根 ───────────────────────────────
eq('P0 授权已启用', true, authorisationEnabled());
eq('P0 授权根 2 个', 2, authorisedRoots().length, JSON.stringify(authorisedRoots().map((r) => r.path)));

// ── ① 授权根非空 + folderRoots 空 → 回退授权根 ────────────────────
{
  const roots = folderRootsOf(null);
  eq('1a 空设置回退到授权根（含 NAS）', true, roots.some((r) => real(r) === real(NAS)), JSON.stringify(roots));
  eq('1b 空设置回退到全部授权根', 2, roots.length, JSON.stringify(roots));
  eq('1c 未配置 folderRoots（[]）同样回退', 2, folderRootsOf({ folderRoots: [] }).length);
}

// ── ② 有收窄列表 → 交集（越界丢弃）───────────────────────────────
{
  const kept = folderRootsOf({ folderRoots: [NAS] });
  eq('2a 收窄到 1 个：只留配置项', 1, kept.length, JSON.stringify(kept));
  eq('2b 收窄项就是配置项', true, real(kept[0]) === real(NAS));
  const dropped = folderRootsOf({ folderRoots: [NAS, path.join(TMP, 'outside')] });
  eq('2c 越界项被丢弃，剩 1 个', 1, dropped.length, JSON.stringify(dropped));
  // normalizeRoots 的限额（3 个）不受回退影响
  eq('2d 回退不改变 normalizeRoots 语义', 1, normalizeRoots([NAS]).length);
}

// ── ③ 授权关闭 → 返回收窄列表，不回退 ────────────────────────────
{
  const off = { authorisationEnabled: () => false, authorisedRoots: () => [] };
  const roots = folderRootsOf({ folderRoots: [NAS] }, off);
  eq('3a 授权关闭：收窄列表原样返回', 1, roots.length, JSON.stringify(roots));
  eq('3b 授权关闭：空列表仍为空（不回退）', 0, folderRootsOf(null, off).length);
}

// ── ④ 根层 list：无 path、folderRoots 空 → entries 非空 ───────────
{
  const auth = await login();
  const res = await getJson('/api/v1/folders/list', auth);
  eq('4a 根层状态 200', 200, res.status);
  const entries = (res.body && res.body.entries) || [];
  eq('4b 根层 entries 非空', true, entries.length >= 1, `len=${entries.length}`);
  eq('4c 首项 root:true', true, Boolean(entries[0] && entries[0].root), JSON.stringify(entries[0]));
  const info = (res.body && res.body.authorisation) || {};
  eq('4d 带 authorisation.enabled', true, info.enabled === true);
  eq('4e 带 authorisedCount=2', 2, info.authorisedCount);
  eq('4f effectiveCount 与 entries 一致', entries.length, info.effectiveCount);
}

// 0.9.17：fetch 的 keep-alive 连接还挂着时直接 process.exit 会触发 libuv 断言，先断开再关。
if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
await new Promise((resolve) => server.close(resolve));
console.log(`\nSUMMARY checks=${results.length} failed=${failures}`);
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(failures ? 1 : 0);
