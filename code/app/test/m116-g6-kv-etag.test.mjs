#!/usr/bin/env node
/**
 * 1.0.19 阶段 3 收尾 · G6 网页保存带版本校验（REST KV）服务端契约。
 *
 * 覆盖：
 *   列表逐项带 etag，且与单键 GET 的 ETag 头一致（去引号后相同）；
 *   单键 PUT：If-Match 过期 → 409 {code:'conflict'} + 提示含「重新载入」+ currentEtag；
 *            If-Match 匹配 → 200，响应带新 etag，旧 etag 再用即 409；
 *   批量 POST：任一项 ifMatch 过期 → 409 且整批不写（新键不出现、旧键值不变）；
 *            全部匹配 → 200 {ok:true, items:[{key, etag}]}，响应 etag 可用于下次保存；
 *   DELETE：过期 If-Match → 409；匹配 → 200 并删除；
 *   通用键（非日历）同样带 etag 与 If-Match 校验。
 *
 * 用法（cwd = code）：node app/test/m116-g6-kv-etag.test.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { testTmp } from './_tmp.mjs';

const TMP = testTmp('tmp-116-g6-kv-etag');
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });
process.env.TRIM_PKGVAR = TMP;
process.env.CALDAV_ADMIN_PASSWORD = 'admin-pass-123';
process.env.CALDAV_USER = 'admin';
process.env.CALDAV_AUTH = 'on';
process.env.FNCAL_BCRYPT_ROUNDS = '10';

const { createApp, resolveConfig } = await import('../server.mjs');

let failures = 0;
function record(name, expected, actual, pass, detail = '') {
  if (!pass) failures += 1;
  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${name} | expected=${expected} actual=${actual}${detail ? ` | ${detail}` : ''}`);
}
const eq = (name, expected, actual, detail = '') => record(name, expected, actual, expected === actual, detail);
const ok = (name, value, detail = '') => record(name, true, Boolean(value), Boolean(value), detail);

const app = await createApp(resolveConfig(process.env));
const server = app.server || http.createServer((req, res) => app.handleRequest(req, res, { gateway: false }));
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const BASE = `http://127.0.0.1:${server.address().port}`;

async function raw(p, { method = 'GET', body = undefined, cookie = '', csrf = '', headers = {} } = {}) {
  const init = { method, redirect: 'manual', headers: { ...headers } };
  if (cookie) init.headers.cookie = cookie;
  if (csrf) init.headers['x-csrf-token'] = csrf;
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(`${BASE}${p}`, init);
  const text = await res.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  return { status: res.status, text, body: parsed, headers: res.headers };
}

async function login(username, password) {
  const res = await fetch(`${BASE}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const body = await res.json();
  const cookies = (res.headers.getSetCookie ? res.headers.getSetCookie() : []).map((item) => item.split(';')[0]).join('; ');
  return { status: res.status, body, cookie: cookies, csrf: body.csrf || '' };
}

/** 去空白与外层引号，便于比较列表 etag 与 ETag 头（服务端两种都接收）。 */
const bare = (tag) => String(tag || '').trim().replace(/^W\//i, '').replace(/^"|"$/g, '');
const kvPath = (key) => `/api/v1/kv/${encodeURIComponent(key)}`;

const admin = await login('admin', 'admin-pass-123');
eq('管理员登录', 200, admin.status);
const asAdmin = (key, opts = {}) => raw(kvPath(key), { cookie: admin.cookie, csrf: admin.csrf, ...opts });

const KEY_A = 'cal:default:evt:e116-a';
const KEY_B = 'cal:default:evt:e116-b';
const KEY_NEW = 'cal:default:evt:e116-batch-new';
const start = Date.UTC(2026, 11, 21, 9);
const end = Date.UTC(2026, 11, 21, 10);

try {
  /* ------------------------- 列表 etag 与单键 GET 头一致 ------------------------- */
  const madeA = await asAdmin(KEY_A, { method: 'PUT', body: { title: '并发校验 A', start, end } });
  eq('建事件 A → 201', 201, madeA.status);
  const madeB = await asAdmin(KEY_B, { method: 'PUT', body: { title: '并发校验 B', start, end } });
  eq('建事件 B → 201', 201, madeB.status);
  ok('PUT 响应带 etag', typeof (madeA.body && madeA.body.etag) === 'string' && madeA.body.etag.length > 0, madeA.body && madeA.body.etag);

  const list = await raw('/api/v1/kv?prefix=cal%3Adefault%3Aevt%3A&values=1', { cookie: admin.cookie });
  eq('列表请求 → 200', 200, list.status);
  const listItems = (list.body && list.body.items) || [];
  const itemA = listItems.find((item) => item.key === KEY_A);
  const itemB = listItems.find((item) => item.key === KEY_B);
  ok('列表项 A 带 etag', Boolean(itemA && typeof itemA.etag === 'string' && itemA.etag.length > 0), itemA && itemA.etag);
  ok('列表项 B 带 etag', Boolean(itemB && typeof itemB.etag === 'string' && itemB.etag.length > 0), itemB && itemB.etag);
  eq('列表项 value 仍是事件对象（未被 etag 污染）', '并发校验 A', itemA && itemA.value && itemA.value.title);

  const getA = await asAdmin(KEY_A);
  eq('单键 GET A → 200', 200, getA.status);
  eq('单键 GET 仍是 {value} 包装', '并发校验 A', getA.body && getA.body.value && getA.body.value.title);
  eq('GET 响应带 ETag 头', true, Boolean(getA.headers.get('etag')));
  eq('列表 etag 与 GET ETag 头一致（去引号）', bare(getA.headers.get('etag')), bare(itemA && itemA.etag));

  /* ------------------------------ 单键 PUT 版本校验 ------------------------------ */
  const stalePut = await asAdmin(KEY_A, {
    method: 'PUT',
    headers: { 'If-Match': '"stale116"' },
    body: { title: '过期写', start, end },
  });
  eq('PUT 过期 If-Match → 409', 409, stalePut.status);
  eq('PUT 409 错误码 conflict', 'conflict', stalePut.body && stalePut.body.code);
  ok('PUT 409 提示含「重新载入」', /重新载入/.test((stalePut.body && stalePut.body.message) || ''), stalePut.body && stalePut.body.message);
  eq('PUT 409 currentEtag 与 GET 头一致（去引号）', bare(getA.headers.get('etag')), bare(stalePut.body && stalePut.body.currentEtag));
  const afterStale = await asAdmin(KEY_A);
  eq('过期写未落盘', '并发校验 A', afterStale.body && afterStale.body.value && afterStale.body.value.title);

  const goodPut = await asAdmin(KEY_A, {
    method: 'PUT',
    headers: { 'If-Match': getA.headers.get('etag') },
    body: { title: '并发校验 A2', start, end },
  });
  eq('PUT 匹配 ETag 头 → 200', 200, goodPut.status);
  const newEtag = goodPut.body && goodPut.body.etag;
  ok('PUT 200 返回新 etag', typeof newEtag === 'string' && newEtag.length > 0, newEtag);
  ok('写入后 etag 已变化', bare(newEtag) !== bare(getA.headers.get('etag')), `${bare(getA.headers.get('etag'))} → ${bare(newEtag)}`);

  const reuseOld = await asAdmin(KEY_A, {
    method: 'PUT',
    headers: { 'If-Match': itemA && itemA.etag },
    body: { title: '旧版本覆盖', start, end },
  });
  eq('列表里的旧 etag 再用 → 409', 409, reuseOld.status);
  eq('旧版本覆盖被拒，错误码 conflict', 'conflict', reuseOld.body && reuseOld.body.code);

  const goodPut2 = await asAdmin(KEY_A, {
    method: 'PUT',
    headers: { 'If-Match': `"${newEtag}"` },
    body: { title: '并发校验 A3', start, end },
  });
  eq('PUT 用响应 etag（带引号）→ 200', 200, goodPut2.status);
  const list2 = await raw('/api/v1/kv?prefix=cal%3Adefault%3Aevt%3A&values=1', { cookie: admin.cookie });
  const itemA2 = ((list2.body && list2.body.items) || []).find((item) => item.key === KEY_A);
  eq('列表重新读到的 etag 与最新写入响应一致（去引号）', bare(goodPut2.body && goodPut2.body.etag), bare(itemA2 && itemA2.etag));

  /* ------------------------------ 批量 POST 版本校验 ------------------------------ */
  const getB = await asAdmin(KEY_B);
  const batchStale = await raw('/api/v1/kv', {
    method: 'POST',
    cookie: admin.cookie,
    csrf: admin.csrf,
    body: [
      { key: KEY_A, value: { title: '批量过期', start, end }, ifMatch: '"bogus116"' },
      { key: KEY_NEW, value: { title: '批量新增', start, end } },
    ],
  });
  eq('批量 POST 任一项 ifMatch 过期 → 409', 409, batchStale.status);
  eq('批量 409 错误码 conflict', 'conflict', batchStale.body && batchStale.body.code);
  eq('批量 409 指出过期键', KEY_A, batchStale.body && batchStale.body.key);
  ok('批量 409 提示含「重新载入」', /重新载入/.test((batchStale.body && batchStale.body.message) || ''), batchStale.body && batchStale.body.message);
  const afterBatchStaleA = await asAdmin(KEY_A);
  eq('批量过期后 A 值不变（整批不写）', '并发校验 A3', afterBatchStaleA.body && afterBatchStaleA.body.value && afterBatchStaleA.body.value.title);
  const afterBatchStaleNew = await asAdmin(KEY_NEW);
  eq('批量过期后新键未写入 → 404', 404, afterBatchStaleNew.status);

  const batchGood = await raw('/api/v1/kv', {
    method: 'POST',
    cookie: admin.cookie,
    csrf: admin.csrf,
    body: [
      { key: KEY_A, value: { title: '批量写入 A', start, end }, ifMatch: bare(itemA2 && itemA2.etag) },
      { key: KEY_B, value: { title: '批量写入 B', start, end }, ifMatch: `"${bare(getB.headers.get('etag'))}"` },
      { key: KEY_NEW, value: { title: '批量新增', start, end } },
    ],
  });
  eq('批量 POST 全部匹配（未引号/带引号/新建混合）→ 200', 200, batchGood.status);
  eq('批量响应 ok=true', true, batchGood.body && batchGood.body.ok);
  const batchItems = (batchGood.body && batchGood.body.items) || [];
  const batchItemA = batchItems.find((item) => item.key === KEY_A);
  const batchItemB = batchItems.find((item) => item.key === KEY_B);
  const batchItemNew = batchItems.find((item) => item.key === KEY_NEW);
  ok('批量响应逐项带 etag（A/B/新键）', [batchItemA, batchItemB, batchItemNew].every((item) => item && typeof item.etag === 'string' && item.etag.length > 0));
  const afterBatchA = await asAdmin(KEY_A);
  const afterBatchB = await asAdmin(KEY_B);
  const afterBatchNew = await asAdmin(KEY_NEW);
  eq('批量后 A 已更新', '批量写入 A', afterBatchA.body && afterBatchA.body.value && afterBatchA.body.value.title);
  eq('批量后 B 已更新', '批量写入 B', afterBatchB.body && afterBatchB.body.value && afterBatchB.body.value.title);
  eq('批量后新键已写入', '批量新增', afterBatchNew.body && afterBatchNew.body.value && afterBatchNew.body.value.title);

  const batchAgain = await raw('/api/v1/kv', {
    method: 'POST',
    cookie: admin.cookie,
    csrf: admin.csrf,
    body: [{ key: KEY_A, value: { title: '批量再写 A', start, end }, ifMatch: batchItemA && batchItemA.etag }],
  });
  eq('批量响应 etag 可用于下一次保存 → 200', 200, batchAgain.status);
  const batchOldAgain = await raw('/api/v1/kv', {
    method: 'POST',
    cookie: admin.cookie,
    csrf: admin.csrf,
    body: [{ key: KEY_A, value: { title: '批量旧版本', start, end }, ifMatch: batchItemA && batchItemA.etag }],
  });
  eq('批量旧 etag 再用 → 409', 409, batchOldAgain.status);
  const afterBatchA2 = await asAdmin(KEY_A);
  eq('批量旧版本被拒，A 仍是新值', '批量再写 A', afterBatchA2.body && afterBatchA2.body.value && afterBatchA2.body.value.title);

  /* ------------------------------ DELETE 版本校验 ------------------------------ */
  const curNew = await asAdmin(KEY_NEW);
  const delStale = await asAdmin(KEY_NEW, { method: 'DELETE', headers: { 'If-Match': '"stale116"' } });
  eq('DELETE 过期 If-Match → 409', 409, delStale.status);
  eq('DELETE 409 错误码 conflict', 'conflict', delStale.body && delStale.body.code);
  eq('DELETE 过期后条目仍在', 200, (await asAdmin(KEY_NEW)).status);
  const delGood = await asAdmin(KEY_NEW, { method: 'DELETE', headers: { 'If-Match': curNew.headers.get('etag') } });
  eq('DELETE 匹配 ETag → 200', 200, delGood.status);
  eq('DELETE 后条目消失 → 404', 404, (await asAdmin(KEY_NEW)).status);

  /* ------------------------------ 通用键同样带版本 ------------------------------ */
  const GEN = 'e116gen:doc';
  const genPut = await asAdmin(GEN, { method: 'PUT', body: { note: '通用键' } });
  eq('通用键 PUT → 201', 201, genPut.status);
  const genGet = await asAdmin(GEN);
  const genList = await raw('/api/v1/kv?prefix=e116gen%3A&values=1', { cookie: admin.cookie });
  const genItem = ((genList.body && genList.body.items) || []).find((item) => item.key === GEN);
  ok('通用键列表项带 etag', Boolean(genItem && typeof genItem.etag === 'string' && genItem.etag.length > 0), genItem && genItem.etag);
  eq('通用键列表 etag 与 GET 头一致（去引号）', bare(genGet.headers.get('etag')), bare(genItem && genItem.etag));
  const genStale = await asAdmin(GEN, { method: 'PUT', headers: { 'If-Match': '"stale116"' }, body: { note: '过期' } });
  eq('通用键过期 If-Match → 409', 409, genStale.status);
  const genGood = await asAdmin(GEN, { method: 'PUT', headers: { 'If-Match': genGet.headers.get('etag') }, body: { note: '通用键 2' } });
  eq('通用键匹配 If-Match → 200', 200, genGood.status);
  const genAfter = await asAdmin(GEN);
  eq('通用键新值已落盘', '通用键 2', genAfter.body && genAfter.body.value && genAfter.body.value.note);
} finally {
  await new Promise((resolve) => server.close(resolve));
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
}

console.log(`SUMMARY failures=${failures}`);
process.exit(failures ? 1 : 0);
