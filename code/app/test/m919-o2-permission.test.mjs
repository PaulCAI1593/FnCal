#!/usr/bin/env node
/**
 * 0.9.19 O2（口径 `product/0.9.19-批次口径.md` §O2）：授权状态与 ACL 读回同源。
 *
 * 背景：同一页同时出现「未确认：读不到 fnOS 的权限结果」与
 * 「fnOS 授权：已开启 · 授权根 2 个 · 当前生效 2 个」——前者来自 checkUserAcl
 * 读回，后者只来自启动时的环境变量快照，前端各算一次。
 *
 * 口径：`/api/v1/folders/roots` 与 `/api/v1/folders/test-storage` 都返回同一个
 * `permission` 判定（`fnosPermission`）：`ok` / `unknown` / `disabled`。
 * 读不到 ACL 时只能报 `unknown`，不得再说「已开启」。
 *
 * 跑法（cwd 必须是 `code` 目录）：
 *   node app/test/m919-o2-permission.test.mjs
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const TMP = path.join(process.cwd(), 'build-tmp', `tmp-0919-o2-perm-${process.pid}`);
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
process.env.TRIM_DATA_ACCESSIBLE_PATHS = `${NAS};${NAS2}`;
// 测试机没有 fnOS 网关：不注入 token、socket 不存在 → checkUserAcl 必然读不到。

const { createApp, resolveConfig } = await import('../server.mjs');
const foldersApi = await import('../api/folders.mjs');
const fnosPermission = foldersApi.fnosPermission;
/** 修复前没有这个导出：保留一条 FAIL 读数，而不是让整套抛异常中断。 */
const judge = async (args) => (typeof fnosPermission === 'function' ? fnosPermission(args) : null);

const results = [];
let failures = 0;
function record(name, expected, actual, pass, detail = '') {
  results.push({ name, pass });
  if (!pass) failures += 1;
  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${name} | expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}${detail ? ` | ${detail}` : ''}`);
}
const eq = (name, expected, actual, detail = '') => record(name, expected, actual, JSON.stringify(expected) === JSON.stringify(actual), detail);

// ── ① 纯判定：三类状态（同一份逻辑，不依赖真实网关）────────────────
{
  const roots = [{ path: NAS }, { path: NAS2 }];
  const ok = (await judge({
    enabled: true,
    roots,
    uid: 1001,
    check: async () => ({ acl: { [NAS]: { readable: true, writable: true } }, error: '', degraded: false }),
  })) || {};
  eq('1a ACL 读回成功 → ok', 'ok', ok.state);
  eq('1b ok 不算降级', false, ok.degraded);
  eq('1c ok 带校验的根数', 2, ok.checked);

  const unknown = (await judge({
    enabled: true,
    roots,
    uid: 1001,
    check: async () => ({ acl: {}, error: '开放 API socket 不存在', degraded: true }),
  })) || {};
  eq('1d ACL 读不到 → unknown', 'unknown', unknown.state);
  eq('1e unknown 标记 degraded', true, unknown.degraded);
  eq('1f unknown 带原因', true, String(unknown.reason || '').includes('socket'));

  const off = (await judge({ enabled: false, roots, uid: 1001, check: async () => ({ acl: {}, degraded: false }) })) || {};
  eq('1g 授权未开启 → disabled', 'disabled', off.state);

  const noRoots = (await judge({ enabled: true, roots: [], uid: 1001, check: async () => ({ acl: {}, degraded: false }) })) || {};
  eq('1h 授权已开但根 0 个 → disabled', 'disabled', noRoots.state);

  const noUid = (await judge({
    enabled: true,
    roots,
    uid: null,
    check: async (uid) => (uid == null ? { acl: {}, error: 'uid 不是整数', degraded: true } : { acl: {}, degraded: false }),
  })) || {};
  eq('1i 没有网关头 uid → unknown（不许报已开启）', 'unknown', noUid.state);
}

// ── ② HTTP：roots 与 test-storage 返回同一个 permission ─────────────────
const app = await createApp(resolveConfig(process.env));
const server = app.server || http.createServer((req, res) => app.handleRequest(req, res, { gateway: false }));
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const BASE = `http://127.0.0.1:${server.address().port}`;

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

async function postJson(p, auth, payload) {
  const res = await fetch(`${BASE}${p}`, {
    method: 'POST',
    headers: { cookie: auth.cookie, 'x-csrf-token': auth.csrf, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

{
  const auth = await login();
  const roots = await getJson('/api/v1/folders/roots', auth);
  eq('2a roots 状态 200', 200, roots.status);
  eq('2b roots 带 permission', true, Boolean(roots.body && roots.body.permission));
  eq('2c 无网关时 permission.state=unknown', 'unknown', roots.body && roots.body.permission && roots.body.permission.state);
  eq('2d 授权快照仍为已开启（仅作兼容字段，不得单独展示）', true, roots.body && roots.body.authorisationEnabled === true);

  const test = await postJson('/api/v1/folders/test-storage', auth, { path: NAS });
  eq('2e test-storage 状态 200', 200, test.status);
  eq('2f test-storage 带 permission', true, Boolean(test.body && test.body.permission));
  const rs = roots.body && roots.body.permission ? roots.body.permission.state : undefined;
  const ts = test.body && test.body.permission ? test.body.permission.state : undefined;
  eq('2g 两处 permission.state 同源一致', 'unknown', rs, `test-storage=${JSON.stringify(ts)}`);
  eq('2h test-storage 的判定也必须是 unknown', 'unknown', ts);
}

server.close();

const summary = `SUMMARY checks=${results.length} failed=${failures}`;
console.log(summary);
process.exitCode = failures ? 1 : 0;
