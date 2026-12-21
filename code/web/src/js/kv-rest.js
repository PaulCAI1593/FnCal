/**
 * KV REST 适配器：把 `store.js` 依赖的 `{ get, set, del, list }` 四个方法
 * 映射到自建后端 `/api/v1/kv`（见《M2-架构方案》§6.1）。
 *
 * 之所以是「适配器」而不是改 store：store.js（约 1,600 行）与全部视图、单测
 * 只认这 4 个方法，换掉后端只需要换这里。键空间保持原样：
 *   cal:evt:<uid>、cal:task:<uid>、cal:settings
 *
 * 契约：
 *   GET    /api/v1/kv?prefix=<p>       -> [{key,value}] 或 {items:[{key,value}]}
 *   GET    /api/v1/kv/<key>            -> value | 404
 *   PUT    /api/v1/kv/<key>  body: 值  -> {ok:true}
 *   POST   /api/v1/kv        body: [{key,value}] -> {ok:true}（批量）
 *   DELETE /api/v1/kv/<key>            -> {ok:true}
 *
 * 批量写：优先用 POST 数组端点；后端若还只有逐键端点（404/405），自动退化为
 * 逐条 PUT，语义不变（导入仍是一次全量写入）。
 *
 * 0.4.6：用户现场「点应用后提示已应用、刷新回默认蓝」在设备上没有任何失败证据。
 * 本模块额外把**每一次 KV 写**的方法链记进 `localStorage['cal:kvDiag']`（只记写，
 * 不记读、不记日历等其它接口，最多 10 条）；保存流程再把「期望值 / 回读值 /
 * 是否一致」记进 `localStorage['cal:lastSaveDiag']`。0.4.8 起界面不再显示这份记录（用户要求去掉设置页底部那行小字），只在排障时从 localStorage 读
 * 诊断本身失败绝不影响保存结果。
 */
import { apiRequest, ConflictError } from './api-client.js';

const KV_PATH = '/api/v1/kv';

/** 1.0.19 G6：REST KV 版本冲突（409 conflict）的用户可见提示；服务端同文案。 */
const KV_CONFLICT_MESSAGE = '内容已被更新，请重新载入后保存';

function kvUrl(key) {
  return `${KV_PATH}/${encodeURIComponent(key)}`;
}

/** `list('cal:evt:*')` 里的 `*` 是前缀通配，去掉后作为 prefix 参数。 */
function prefixOf(pattern) {
  if (pattern == null) return '';
  return String(pattern).replace(/\*$/, '');
}

function normalizeItem(item) {
  if (!item || typeof item !== 'object') return null;
  if (typeof item.key !== 'string') return null;
  const out = { key: item.key, value: item.value };
  // 1.0.19 G6：服务端列表逐项带 etag（旧服务端没有该字段，保持原样不加字段）。
  if (typeof item.etag === 'string' && item.etag) out.etag = item.etag;
  return out;
}

function isMissingEndpoint(err) {
  return err && (err.status === 404 || err.status === 405 || err.status === 501);
}

/* ---- 1.0.19 G6：保存带版本校验（If-Match / 409 conflict → ConflictError） ---- */

/** api-client 在 `withMeta:true` 时返回的带响应头结果（普通 payload 不算）。 */
function isMetaResult(result) {
  return Boolean(result && typeof result === 'object' && result.__apiMeta === true);
}

/** ETag 规范化：去空白；空串表示「未知」。 */
function cleanEtag(etag) {
  return typeof etag === 'string' ? etag.trim() : '';
}

/** HTTP ETag 头（If-Match）必须是带引号的实体标签；`W/` 前缀与已有引号保留。 */
function quoteEtag(etag) {
  const raw = cleanEtag(etag);
  if (!raw) return '';
  if (/^W\//i.test(raw) || /^".*"$/.test(raw)) return raw;
  return `"${raw}"`;
}

/**
 * 1.0.19 G6：409 `code:'conflict'` 统一成 ConflictError；已是 ConflictError 或
 * 其它错误原样返回。ConflictError 带 `status:409`、`conflict:true` 与服务端当前
 * 版本 etag，调用方（store.js 的 asConflictError）据此走冲突出口。
 */
function toConflictError(err) {
  if (!err) return err;
  if (err.conflict === true) return err;
  if (err.status === 409 && err.code === 'conflict') {
    return new ConflictError(err.message || KV_CONFLICT_MESSAGE, {
      status: 409,
      etag: err.currentEtag || err.etag || '',
    });
  }
  return err;
}

/* ---- 0.4.6 KV 写诊断（localStorage 为唯一载体；禁用/配额满时静默跳过） ---- */

const KV_DIAG_KEY = 'cal:kvDiag';
const LAST_SAVE_DIAG_KEY = 'cal:lastSaveDiag';
const KV_DIAG_LIMIT = 10;

function diagStorage() {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    // 隐私模式 / 沙箱里访问 localStorage 就会抛
    return null;
  }
}

function hasKey(entry, key) {
  return Array.isArray(entry.keys) && entry.keys.indexOf(key) !== -1;
}

function readDiagList() {
  const storage = diagStorage();
  if (!storage) return [];
  try {
    const parsed = JSON.parse(storage.getItem(KV_DIAG_KEY) || '[]');
    return Array.isArray(parsed) ? parsed.filter((entry) => entry && typeof entry === 'object') : [];
  } catch {
    return [];
  }
}

function writeDiagList(list) {
  const storage = diagStorage();
  if (!storage) return;
  try {
    storage.setItem(KV_DIAG_KEY, JSON.stringify(list.slice(-KV_DIAG_LIMIT)));
  } catch {
    /* 配额满或被禁：诊断不能反过来影响保存 */
  }
}

/** 无 HTTP 状态时记的错误类型（网络错误 status 为 0，记 code 或 `network`）。 */
function errorKind(err) {
  if (!err) return 'unknown';
  if (typeof err.code === 'string' && err.code) return err.code;
  if (typeof err.status === 'number' && err.status > 0) return 'http';
  return 'network';
}

/**
 * 记一次 KV 写。
 * `status` 只有两种来源：请求已被后端解析 → 200（api-client 只回 payload，
 * 不暴露真实 2xx 码，能确认的只有「已解析」）；失败 → 错误上的 HTTP 状态，
 * 没有状态时为空并在 `error` 记错误类型。
 */
function recordKvWrite({ method, path, status = null, error = null, fallback = false, keys = [] }) {
  const list = readDiagList();
  list.push({
    at: new Date().toISOString(),
    method: String(method),
    path: String(path),
    status: typeof status === 'number' ? status : null,
    error: error ? String(error) : null,
    fallback: fallback === true,
    keys: Array.isArray(keys) ? keys.slice(0, 20) : [],
  });
  writeDiagList(list);
}

/** 读 KV 写诊断（最近 10 条，时间正序）。 */
export function readKvDiag() {
  return readDiagList();
}

/** 一次保存开始前的 KV 写基线（用于只取本次保存的 attempts）。 */
export function beginKvWriteTrace(key) {
  return {
    key,
    at: new Date().toISOString(),
    count: readDiagList().filter((entry) => hasKey(entry, key)).length,
  };
}

/** 本次保存期间的写入 attempts：[{ method, status, fallback }]。 */
export function endKvWriteTrace(trace) {
  if (!trace || !trace.key) return [];
  const matched = readDiagList().filter((entry) => hasKey(entry, trace.key));
  // count 之前的是更早的保存；被 10 条上限截断时退回时间窗过滤。
  const fresh = matched.length > trace.count
    ? matched.slice(trace.count)
    : matched.filter((entry) => String(entry.at) >= trace.at);
  return fresh.map((entry) => ({
    method: entry.method,
    status: typeof entry.status === 'number' ? entry.status : null,
    fallback: entry.fallback === true,
  }));
}

/** `typeof window.FncalAccent` 与 `apply(期望值)` 返回的 accent（无则 null）。 */
function probeFncalAccent(hex) {
  let accent = null;
  try {
    accent = typeof window === 'undefined' ? null : window.FncalAccent;
  } catch {
    accent = null;
  }
  const type = typeof accent;
  let applied = null;
  if (accent && typeof accent.apply === 'function') {
    try {
      const result = accent.apply(hex);
      if (result && typeof result.accent === 'string') applied = result.accent;
    } catch {
      applied = null;
    }
  }
  return { type, applied };
}

/**
 * 保存流程结束时的结果留痕（字段：at/key/expect/readback/ok/attempts/
 * fncalAccent；另加 readError，区分「回读失败」与「回读值不一致」）。
 * @returns {object|null} 写入的诊断对象（storage 不可用时为 null）
 */
export function recordSaveResult({ key, expect, readback = null, ok = false, attempts = [], readError = null } = {}) {
  const storage = diagStorage();
  if (!storage) return null;
  let fncalAccent = { type: 'undefined', applied: null };
  try {
    fncalAccent = probeFncalAccent(expect);
  } catch {
    /* 探针失败不影响诊断落盘 */
  }
  const payload = {
    at: new Date().toISOString(),
    key: String(key),
    expect: expect == null ? null : String(expect),
    readback: readback == null ? null : String(readback),
    ok: ok === true,
    attempts: Array.isArray(attempts)
      ? attempts.map((attempt) => ({
          method: attempt.method,
          status: typeof attempt.status === 'number' ? attempt.status : null,
          fallback: attempt.fallback === true,
        }))
      : [],
    fncalAccent,
    readError: readError == null ? null : String(readError),
  };
  try {
    storage.setItem(LAST_SAVE_DIAG_KEY, JSON.stringify(payload));
  } catch {
    /* 配额满：诊断失败不能影响保存结果 */
  }
  return payload;
}

/** 读最近一次保存诊断（排障用；0.4.8 起界面不显示）。 */
export function readLastSaveDiag() {
  const storage = diagStorage();
  if (!storage) return null;
  try {
    const parsed = JSON.parse(storage.getItem(LAST_SAVE_DIAG_KEY) || 'null');
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/** 清空 KV 写诊断与保存诊断（测试与排查用）。 */
export function clearKvDiag() {
  const storage = diagStorage();
  if (!storage) return;
  try {
    storage.removeItem(KV_DIAG_KEY);
    storage.removeItem(LAST_SAVE_DIAG_KEY);
  } catch {
    /* ignore */
  }
}

/**
 * @param {{request?: Function, endpoint?: string}} [options]
 *   `request` 可注入（测试用），默认走 api-client 的同源实现。
 */
export function createRestKv({ request = apiRequest, endpoint = KV_PATH } = {}) {
  // 1.0.19 G6：每个键最近一次从服务端看到的版本（ETag）。
  // 来源：list 的逐项 etag、单键 GET 的 ETag 响应头、写成功响应里的 etag。
  // 保存时用已知 etag 发 If-Match；不知道版本的新键不发（新建不做版本校验）。
  const etags = new Map();

  function rememberEtag(key, etag) {
    const raw = cleanEtag(etag);
    if (raw) etags.set(key, raw);
    else etags.delete(key);
  }

  function ifMatchHeaders(known) {
    const tag = quoteEtag(known);
    return tag ? { headers: { 'If-Match': tag } } : {};
  }

  function rememberFromWrite(key, payload) {
    rememberEtag(key, payload && typeof payload === 'object' && typeof payload.etag === 'string' ? payload.etag : '');
  }

  /** 批量 POST 响应 `{items:[{key, etag}]}` 里按 key 更新；缺 etag 的键忘掉旧版本。 */
  function rememberBatch(items, payload) {
    const entries = payload && Array.isArray(payload.items) ? payload.items : [];
    const byKey = new Map();
    for (const entry of entries) {
      if (entry && typeof entry.key === 'string') byKey.set(entry.key, entry);
    }
    for (const item of items) {
      const entry = byKey.get(item.key);
      rememberEtag(item.key, entry && typeof entry.etag === 'string' ? entry.etag : '');
    }
  }

  async function list(pattern, withValues = true) {
    const prefix = prefixOf(pattern);
    const params = new URLSearchParams();
    if (prefix) params.set('prefix', prefix);
    // store.js 用 list(prefix, true) 取 {key,value}；保持一致，仅在前缀为空时
    // 不传参数，由后端返回该用户全部键（v1 前端不会这么做）。
    if (withValues) params.set('values', '1');
    const query = params.toString();
    const payload = await request(`${endpoint}${query ? `?${query}` : ''}`, { method: 'GET' });
    const items = Array.isArray(payload) ? payload : (payload && payload.items) || [];
    const out = [];
    for (const raw of items) {
      const item = normalizeItem(raw);
      if (!item) continue;
      if (item.etag) rememberEtag(item.key, item.etag);
      out.push(item);
    }
    return out;
  }

  async function get(key) {
    try {
      // withMeta 只为本模块取响应头 ETag；注入的 request 不认识该选项也不受影响。
      const result = await request(kvUrl(key), { method: 'GET', withMeta: true });
      const meta = isMetaResult(result) ? result : null;
      const payload = meta ? meta.payload : result;
      if (meta && meta.etag) rememberEtag(key, meta.etag);
      // 契约是「值本身」；后端若包一层 {value} 也接受。
      if (
        payload &&
        typeof payload === 'object' &&
        !Array.isArray(payload) &&
        Object.prototype.hasOwnProperty.call(payload, 'value') &&
        Object.keys(payload).length === 1
      ) {
        return payload.value;
      }
      return payload;
    } catch (err) {
      if (err && err.status === 404) {
        etags.delete(key);
        return null;
      }
      throw err;
    }
  }

  async function set(key, value) {
    // store.js 的批量签名：kv.set([{ key, value }, …])
    if (Array.isArray(key)) {
      const items = key
        .filter((item) => item && typeof item.key === 'string')
        .map((item) => {
          const known = etags.get(item.key);
          return known ? { key: item.key, value: item.value, ifMatch: known } : { key: item.key, value: item.value };
        });
      if (!items.length) return true;
      const keys = items.map((item) => item.key);
      try {
        const payload = await request(endpoint, { method: 'POST', body: items });
        rememberBatch(items, payload);
        recordKvWrite({ method: 'POST', path: endpoint, status: 200, keys });
        return true;
      } catch (err) {
        recordKvWrite({ method: 'POST', path: endpoint, status: err && err.status, error: errorKind(err), fallback: true, keys });
        if (!isMissingEndpoint(err)) throw toConflictError(err);
        // 后端暂无批量端点：逐条写。任一失败即整体失败，与批量端点语义一致。
        for (const item of items) {
          try {
            const payload = await request(kvUrl(item.key), {
              method: 'PUT',
              body: item.value,
              ...(item.ifMatch ? ifMatchHeaders(item.ifMatch) : {}),
            });
            rememberFromWrite(item.key, payload);
            recordKvWrite({ method: 'PUT', path: kvUrl(item.key), status: 200, keys: [item.key] });
          } catch (putErr) {
            recordKvWrite({ method: 'PUT', path: kvUrl(item.key), status: putErr && putErr.status, error: errorKind(putErr), keys: [item.key] });
            throw toConflictError(putErr);
          }
        }
        return true;
      }
    }
    const known = etags.get(key);
    try {
      const payload = await request(kvUrl(key), {
        method: 'PUT',
        body: value,
        ...(known ? ifMatchHeaders(known) : {}),
      });
      rememberFromWrite(key, payload);
      recordKvWrite({ method: 'PUT', path: kvUrl(key), status: 200, keys: [key] });
      return true;
    } catch (err) {
      // 0.4.5：单键 PUT 可能被网关/反代按方法拦掉（用户现场：GET/POST 通、
      // PUT 405），而批量 POST 端点可用。设置类写入只有这一条 PUT 路径，
      // 于是设定值在服务器上根本没落地、界面却提示已应用。
      // 方法级错误时改用批量 POST 写单条（与批量写同一契约，服务端同样走
      // writeOne / normalizeSettings），仍失败则抛出，由调用方提示重试。
      const fallback = isMissingEndpoint(err);
      recordKvWrite({ method: 'PUT', path: kvUrl(key), status: err && err.status, error: errorKind(err), fallback, keys: [key] });
      if (!fallback) throw toConflictError(err);
      try {
        const payload = await request(endpoint, {
          method: 'POST',
          body: [{ key, value, ...(known ? { ifMatch: known } : {}) }],
        });
        const entry =
          payload && Array.isArray(payload.items)
            ? payload.items.find((it) => it && it.key === key)
            : payload;
        rememberFromWrite(key, entry);
      } catch (postErr) {
        recordKvWrite({ method: 'POST', path: endpoint, status: postErr && postErr.status, error: errorKind(postErr), keys: [key] });
        throw toConflictError(postErr);
      }
      recordKvWrite({ method: 'POST', path: endpoint, status: 200, keys: [key] });
      return true;
    }
  }

  async function del(key) {
    try {
      const known = etags.get(key);
      await request(kvUrl(key), { method: 'DELETE', ...(known ? ifMatchHeaders(known) : {}) });
      etags.delete(key);
      return true;
    } catch (err) {
      // 删除不存在的键视为成功（store.js 的删除是幂等语义）。
      if (err && err.status === 404) {
        etags.delete(key);
        return true;
      }
      throw toConflictError(err);
    }
  }

  /* ---- 0.2.0 日历集合（store.js 的 calendars Map 数据源） ---- */

  const CALENDARS_PATH = '/api/v1/calendars';

  async function listCalendars() {
    const payload = await request(`${CALENDARS_PATH}?counts=1`, { method: 'GET' });
    return (payload && payload.calendars) || [];
  }

  async function createCalendar(input) {
    return request(CALENDARS_PATH, { method: 'POST', body: input });
  }

  async function updateCalendar(id, patch) {
    return request(`${CALENDARS_PATH}/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: patch,
    });
  }

  /** 删除非空日历必须带 deleteEvents=1（后端先让前端确认事件数）。 */
  async function deleteCalendar(id, { deleteEvents = true } = {}) {
    const query = `?confirm=1${deleteEvents ? '&deleteEvents=1' : ''}`;
    return request(`${CALENDARS_PATH}/${encodeURIComponent(id)}${query}`, { method: 'DELETE' });
  }

  /** 0.2.3：清空日历内容（只删事件/任务资源，日历本身保留；幂等）。 */
  async function clearCalendar(id) {
    return request(`${CALENDARS_PATH}/${encodeURIComponent(id)}/clear`, { method: 'POST' });
  }

  async function restoreCalendar(id) {
    return request(`${CALENDARS_PATH}/${encodeURIComponent(id)}/restore`, { method: 'POST' });
  }

  /** 0.8.46：立即同步订阅日历（会话 + CSRF 由 request 统一带上）。 */
  async function syncCalendar(id) {
    return request(`${CALENDARS_PATH}/${encodeURIComponent(id)}/sync`, { method: 'POST' });
  }

  async function serverInfo() {
    return request(`${CALENDARS_PATH}/server-info`, { method: 'GET' });
  }

  /** 0.8.47：测试订阅地址，只回状态/耗时/字节数，不创建日历。 */
  async function testSubscription(url) {
    return request(`${CALENDARS_PATH}/test-subscription`, { method: 'POST', body: { url } });
  }

  /* ---- 1.0.0 P1：日历共享（用户 / 邀请 / 成员） ---- */

  const SHARES_PATH = '/api/v1/shares';

  /** 可共享的用户列表（后端只回 id + displayName，不含角色与密码）。 */
  async function listUsers() {
    const payload = await request('/api/v1/users', { method: 'GET' });
    return (payload && payload.users) || [];
  }

  /** 我收到的共享邀请：`{invites:[{id, inviteId, calendarId, calendarName, fromName, role, createdAt}], count}`（1.0.21 起 inviteId 与 id 同值）。 */
  async function listShareInvites() {
    const payload = await request(`${SHARES_PATH}/invites`, { method: 'GET' });
    return {
      invites: (payload && payload.invites) || [],
      count: Number(payload && payload.count) || 0,
    };
  }

  async function acceptShareInvite(inviteId) {
    return request(`${SHARES_PATH}/invites/${encodeURIComponent(inviteId)}/accept`, { method: 'POST' });
  }

  async function rejectShareInvite(inviteId) {
    return request(`${SHARES_PATH}/invites/${encodeURIComponent(inviteId)}/reject`, { method: 'POST' });
  }

  /** 某个日历的成员与待接受邀请（仅发起人可读）：
   *  `{ shares:[{uid, role, displayName}], pending:[{inviteId, toUserId, displayName, role, createdAt}] }`。 */
  async function listCalendarShares(calendarId) {
    const payload = await request(`${CALENDARS_PATH}/${encodeURIComponent(calendarId)}/shares`, { method: 'GET' });
    return {
      shares: (payload && payload.shares) || [],
      pending: (payload && payload.pending) || [],
    };
  }

  /** 发起人撤销尚未被接受的邀请（删邀请文件）。 */
  async function revokeShareInvite(inviteId) {
    return request(`${SHARES_PATH}/invites/${encodeURIComponent(inviteId)}`, { method: 'DELETE' });
  }

  /** 邀请一位用户：`role` = 'read' | 'write'。 */
  async function addCalendarShare(calendarId, { toUserId, role }) {
    return request(`${CALENDARS_PATH}/${encodeURIComponent(calendarId)}/shares`, {
      method: 'POST',
      body: { toUserId, role },
    });
  }

  async function updateCalendarShare(calendarId, uid, role) {
    return request(`${CALENDARS_PATH}/${encodeURIComponent(calendarId)}/shares/${encodeURIComponent(uid)}`, {
      method: 'PATCH',
      body: { role },
    });
  }

  async function removeCalendarShare(calendarId, uid) {
    return request(`${CALENDARS_PATH}/${encodeURIComponent(calendarId)}/shares/${encodeURIComponent(uid)}`, {
      method: 'DELETE',
    });
  }

  /* ---- 1.0.19：主动退出 / 交接请求 / 通知（最小通知存储） ---- */

  /** 成员主动退出共享日历（H6）。 */
  async function leaveCalendarShare(calendarId, uid) {
    return request(`${CALENDARS_PATH}/${encodeURIComponent(calendarId)}/shares/${encodeURIComponent(uid)}`, {
      method: 'DELETE',
    });
  }

  /** 发起人发起整本共享日历交接（G7）。 */
  async function createCalendarShareTransfer(calendarId, toUid) {
    return request(`${CALENDARS_PATH}/${encodeURIComponent(calendarId)}/share-transfer`, {
      method: 'POST',
      body: { toUid },
    });
  }

  /** 发起人发起共享日程（单条）交接（G7）。 */
  async function createEventShareTransfer(calendarId, uid, toUid) {
    return request(`${CALENDARS_PATH}/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(uid)}/share-transfer`, {
      method: 'POST',
      body: { toUid },
    });
  }

  /** 交接请求列表：role='receiver' 收到的，role='sender' 我发出的。 */
  async function listShareTransfers(role = 'receiver') {
    const payload = await request(`/api/v1/share-transfers?role=${encodeURIComponent(role)}`, { method: 'GET' });
    return {
      role: (payload && payload.role) || role,
      transfers: (payload && Array.isArray(payload.transfers)) ? payload.transfers : [],
      count: Number(payload && payload.count) || 0,
    };
  }

  async function acceptShareTransfer(id) {
    return request(`/api/v1/share-transfers/${encodeURIComponent(id)}/accept`, { method: 'POST' });
  }

  async function declineShareTransfer(id) {
    return request(`/api/v1/share-transfers/${encodeURIComponent(id)}/decline`, { method: 'POST' });
  }

  /** 发起人撤回自己发出的待处理交接请求。 */
  async function withdrawShareTransfer(id) {
    return request(`/api/v1/share-transfers/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  /** 通知列表（G10/G11 最小通知存储）：`{notifications, count, unread}`。 */
  async function listNotifications() {
    const payload = await request('/api/v1/notifications', { method: 'GET' });
    return {
      notifications: (payload && Array.isArray(payload.notifications)) ? payload.notifications : [],
      count: Number(payload && payload.count) || 0,
      unread: Number(payload && payload.unread) || 0,
    };
  }

  /** 标记通知已读：ids 为 null 时全部已读。 */
  async function readNotifications(ids = null) {
    const body = Array.isArray(ids) && ids.length ? { ids } : { all: true };
    return request('/api/v1/notifications/read', { method: 'POST', body });
  }

  return { list, get, set, del, listCalendars, createCalendar, updateCalendar, deleteCalendar, clearCalendar, restoreCalendar, syncCalendar, serverInfo, testSubscription,
    listUsers, listShareInvites, acceptShareInvite, rejectShareInvite, listCalendarShares, addCalendarShare, updateCalendarShare, removeCalendarShare,
    revokeShareInvite, leaveCalendarShare, createCalendarShareTransfer, createEventShareTransfer, listShareTransfers,
    acceptShareTransfer, declineShareTransfer, withdrawShareTransfer, listNotifications, readNotifications };
}

export { KV_PATH, prefixOf };
