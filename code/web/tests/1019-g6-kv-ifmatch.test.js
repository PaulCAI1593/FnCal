/**
 * 1.0.19 G6：网页 REST KV 保存带版本校验（If-Match / 409 conflict → ConflictError）。
 *
 * 真实链路：api-client 的 apiRequest（fetch 由 installFetchMock 提供）+ createRestKv()。
 * 内存服务端按 kv.mjs 的契约实现：列表逐项 etag、单键 GET 带 ETag 头、
 * PUT/POST/DELETE 校验 If-Match、过期返回 409 {code:'conflict', message, currentEtag}。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { clearSessionCache, ConflictError, setCsrfToken, setUnauthorizedHandler } from '../src/js/api-client.js';
import { createRestKv } from '../src/js/kv-rest.js';
import { installFetchMock, jsonResponse } from './setup.js';

const CONFLICT_TEXT = '内容已被更新，请重新载入后保存。';

/** 内存服务端：模仿 kv.mjs 的 REST KV（只实现本用例用到的部分）。 */
function makeServer() {
  const map = new Map();
  const calls = [];
  let seq = 0;
  const nextEtag = () => `v${++seq}`;
  const put = (key, value) => {
    const etag = nextEtag();
    map.set(key, { value, etag });
    return etag;
  };
  const conflict = (key) => {
    const cur = map.get(key);
    return jsonResponse(
      { ok: false, code: 'conflict', key, message: CONFLICT_TEXT, currentEtag: cur ? `"${cur.etag}"` : null },
      { status: 409 },
    );
  };
  const handler = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const headers = init.headers || {};
    const path = url.pathname;
    calls.push({ method, path, headers, body: init.body });

    if (path === '/api/v1/auth/session') {
      return jsonResponse({ uid: 'u1', username: 'alice', role: 'user', csrf: 'tok-1' });
    }
    if (path === '/api/v1/kv' && method === 'GET') {
      const prefix = url.searchParams.get('prefix') || '';
      const items = [];
      for (const [key, entry] of map.entries()) {
        if (key.startsWith(prefix)) items.push({ key, value: entry.value, etag: entry.etag });
      }
      return jsonResponse({ ok: true, items });
    }
    if (path === '/api/v1/kv' && method === 'POST') {
      const items = JSON.parse(init.body || '[]');
      for (const item of items) {
        if (typeof item.ifMatch === 'string' && item.ifMatch) {
          const cur = map.get(item.key);
          if (!cur || item.ifMatch.replace(/"/g, '') !== cur.etag.replace(/"/g, '')) return conflict(item.key);
        }
      }
      const results = items.map((item) => ({ key: item.key, etag: `"${put(item.key, item.value)}"` }));
      return jsonResponse({ ok: true, items: results });
    }
    const key = decodeURIComponent(path.slice('/api/v1/kv/'.length));
    if (method === 'GET') {
      const cur = map.get(key);
      if (!cur) return jsonResponse({ ok: false, code: 'not_found' }, { status: 404 });
      return jsonResponse({ value: cur.value }, { headers: { ETag: `"${cur.etag}"` } });
    }
    if (method === 'PUT' || method === 'DELETE') {
      const ifMatch = headers['If-Match'];
      if (ifMatch != null) {
        const cur = map.get(key);
        if (!cur || String(ifMatch).replace(/"/g, '') !== cur.etag) return conflict(key);
      }
      if (method === 'DELETE') {
        if (!map.has(key)) return jsonResponse({ ok: false, code: 'not_found' }, { status: 404 });
        map.delete(key);
        return jsonResponse({ ok: true });
      }
      const value = JSON.parse(init.body);
      const created = !map.has(key);
      const etag = put(key, value);
      return jsonResponse(
        { ok: true, key, etag: `"${etag}"`, calendarId: 'default' },
        { status: created ? 201 : 200, headers: { ETag: `"${etag}"` } },
      );
    }
    return jsonResponse({ ok: false }, { status: 405 });
  };
  return { map, calls, handler, put };
}

describe('1.0.19 G6：kv-rest 保存带版本校验', () => {
  let restore = () => {};
  let server;
  let kv;

  beforeEach(() => {
    clearSessionCache();
    setCsrfToken('');
    setUnauthorizedHandler(null);
    server = makeServer();
    restore = installFetchMock(server.handler);
    kv = createRestKv();
  });

  afterEach(() => {
    restore();
    setUnauthorizedHandler(null);
  });

  it('list 带回 etag；保存时用已知 etag 发 If-Match（带引号）', async () => {
    server.map.set('cal:default:evt:a', { value: { title: 'A' }, etag: 'etag-a' });
    const entries = await kv.list('cal:default:evt:*', true);
    expect(entries).toEqual([{ key: 'cal:default:evt:a', value: { title: 'A' }, etag: 'etag-a' }]);

    await kv.set('cal:default:evt:a', { title: 'A2' });
    const putCall = server.calls.find((c) => c.method === 'PUT');
    expect(putCall.headers['If-Match']).toBe('"etag-a"');
    expect(server.map.get('cal:default:evt:a').value).toEqual({ title: 'A2' });

    // 服务端返回新 etag 后，下一次保存用新 etag。
    const midEtag = server.map.get('cal:default:evt:a').etag;
    await kv.set('cal:default:evt:a', { title: 'A3' });
    const puts = server.calls.filter((c) => c.method === 'PUT');
    expect(puts.length).toBe(2);
    expect(puts[1].headers['If-Match']).toBe(`"${midEtag}"`);
    expect(puts[1].headers['If-Match']).not.toBe('"etag-a"');
  });

  it('版本过期：409 conflict → 抛 ConflictError（status 409、conflict、提示与 currentEtag），且不静默覆盖', async () => {
    server.map.set('cal:default:evt:a', { value: { title: 'A' }, etag: 'etag-a' });
    await kv.list('cal:default:evt:*', true);

    // 另一台设备先保存，服务端版本已前进。
    server.map.set('cal:default:evt:a', { value: { title: '其他设备' }, etag: 'etag-b' });

    const err = await kv.set('cal:default:evt:a', { title: '我的修改' }).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect(err.status).toBe(409);
    expect(err.conflict).toBe(true);
    expect(err.code).toBe('conflict');
    expect(err.message).toContain('内容已被更新，请重新载入后保存');
    expect(err.etag).toBe('"etag-b"');
    expect(server.map.get('cal:default:evt:a').value).toEqual({ title: '其他设备' });
  });

  it('get 从单键 GET 响应头记 ETag，随后保存带上；返回值仍是裸值（不是包 meta 的对象）', async () => {
    server.map.set('cal:default:evt:b', { value: { title: 'B' }, etag: 'hdr-b' });
    const value = await kv.get('cal:default:evt:b');
    expect(value).toEqual({ title: 'B' });

    await kv.set('cal:default:evt:b', { title: 'B2' });
    const putCall = server.calls.find((c) => c.method === 'PUT');
    expect(putCall.headers['If-Match']).toBe('"hdr-b"');
  });

  it('新键（没有已知 etag）保存不发 If-Match；写入后记住响应 etag 供下次用', async () => {
    await kv.set('cal:default:evt:new', { title: '新' });
    const first = server.calls.find((c) => c.method === 'PUT');
    expect(first.headers['If-Match']).toBeUndefined();
    const firstEtag = server.map.get('cal:default:evt:new').etag;

    await kv.set('cal:default:evt:new', { title: '新2' });
    const puts = server.calls.filter((c) => c.method === 'PUT');
    expect(puts.length).toBe(2);
    expect(puts[1].headers['If-Match']).toBe(`"${firstEtag}"`);
  });

  it('批量写：已知 etag 的键带 ifMatch，新键不带；整批 409 → ConflictError 且一条都没写入', async () => {
    server.map.set('cal:default:evt:a', { value: { title: 'A' }, etag: 'etag-a' });
    await kv.list('cal:default:evt:*', true);
    server.map.set('cal:default:evt:a', { value: { title: '其他设备' }, etag: 'etag-a2' });

    const err = await kv
      .set([
        { key: 'cal:default:evt:a', value: { title: '批量改 A' } },
        { key: 'cal:default:evt:batch-new', value: { title: '批量新' } },
      ])
      .catch((e) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect(err.status).toBe(409);
    expect(err.conflict).toBe(true);
    expect(err.message).toContain('重新载入');

    const post = server.calls.find((c) => c.method === 'POST');
    const body = JSON.parse(post.body);
    expect(body[0]).toEqual({ key: 'cal:default:evt:a', value: { title: '批量改 A' }, ifMatch: 'etag-a' });
    expect(body[1]).toEqual({ key: 'cal:default:evt:batch-new', value: { title: '批量新' } });
    expect(server.map.get('cal:default:evt:a').value).toEqual({ title: '其他设备' });
    expect(server.map.has('cal:default:evt:batch-new')).toBe(false);
  });

  it('批量写成功：用返回的逐项 etag 更新，下一次批量保存用新 etag', async () => {
    await kv.set([
      { key: 'cal:default:evt:x', value: { title: 'X' } },
      { key: 'cal:default:evt:y', value: { title: 'Y' } },
    ]);
    const etagX = `"${server.map.get('cal:default:evt:x').etag}"`;
    await kv.set([{ key: 'cal:default:evt:x', value: { title: 'X2' } }]);
    const posts = server.calls.filter((c) => c.method === 'POST');
    expect(posts.length).toBe(2);
    expect(JSON.parse(posts[1].body)[0].ifMatch).toBe(etagX);
    expect(server.map.get('cal:default:evt:x').value).toEqual({ title: 'X2' });
  });

  it('删除：带已知 etag 发 If-Match；过期 → ConflictError；成功后忘掉该键版本', async () => {
    server.map.set('cal:default:evt:d', { value: { title: 'D' }, etag: 'etag-d' });
    await kv.list('cal:default:evt:*', true);

    await kv.del('cal:default:evt:d');
    const delCall = server.calls.find((c) => c.method === 'DELETE');
    expect(delCall.headers['If-Match']).toBe('"etag-d"');
    expect(server.map.has('cal:default:evt:d')).toBe(false);

    // 删除后再新建同键：没有已知版本，不发 If-Match。
    await kv.set('cal:default:evt:d', { title: 'D 新' });
    const puts = server.calls.filter((c) => c.method === 'PUT');
    expect(puts[puts.length - 1].headers['If-Match']).toBeUndefined();

    // 过期删除 → ConflictError。
    server.map.set('cal:default:evt:d', { value: { title: '其他设备 D' }, etag: 'etag-d2' });
    const err = await kv.del('cal:default:evt:d').catch((e) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect(err.status).toBe(409);
    expect(server.map.has('cal:default:evt:d')).toBe(true);
  });

  it('单键 PUT 被网关拦掉（405）时回退批量 POST，仍带 ifMatch 做版本校验', async () => {
    server.map.set('cal:default:evt:g', { value: { title: 'G' }, etag: 'etag-g' });
    await kv.list('cal:default:evt:*', true);
    const realHandler = server.handler;
    restore();
    restore = installFetchMock(async (url, init = {}) => {
      if (init.method === 'PUT') return jsonResponse({ ok: false, code: 'method_not_allowed' }, { status: 405 });
      return realHandler(url, init);
    });

    await kv.set('cal:default:evt:g', { title: 'G2' });
    const post = server.calls.find((c) => c.method === 'POST');
    expect(JSON.parse(post.body)).toEqual([
      { key: 'cal:default:evt:g', value: { title: 'G2' }, ifMatch: 'etag-g' },
    ]);

    // 回退路径上的 409 同样换算成 ConflictError。
    server.map.set('cal:default:evt:h', { value: { title: 'H' }, etag: 'etag-h' });
    await kv.list('cal:default:evt:*', true);
    server.map.set('cal:default:evt:h', { value: { title: '其他设备 H' }, etag: 'etag-h2' });
    const err = await kv.set('cal:default:evt:h', { title: 'H2' }).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect(err.status).toBe(409);
  });
});
