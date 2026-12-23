// File-backed calendar store (M3.3; 0.2.0 multi-calendar).
//
// Layout (per M2 §4):
//   <root>/<userId>/<calendarId>/meta.json
//   <root>/<userId>/<calendarId>/objects/<uid>.ics
//   <root>/<userId>/<calendarId>/objects/.state.json   (internal: per-object ctag + tombstone floor)
//   <root>/.trash/<userId>/<calendarId>.<ts>.<rand>/   (soft-deleted calendars, 0.2.0)
//
// 0.2.0: every calendar has a `type` (`vevent` / `vtodo`) and the UI metadata
// (`description`, `alarmsEnabled`, `visible`, `order`). Every user gets two
// automatic calendars: `default` ("我的日历", vevent) and `tasks` ("任务", vtodo).
// `default`/`tasks` can be renamed but never deleted; other calendars are
// soft-deleted into `.trash` so the web client can offer a 10-second undo.
//
// Guarantees:
//   - ETag = SHA-256 of the object bytes, strong (quoted by the DAV layer);
//   - calendar ctag increments on every create/update/delete;
//   - sync-token = `urn:uuid:<calendarId>:<ctag>`;
//   - deletions are kept in meta.tombstones (last `tombstoneLimit`, default 5000);
//     a token older than the tombstone floor is refused so the client re-syncs;
//   - atomic writes (tmp + rename) and a per-calendar serial queue, so props
//     never interleave a meta.json read-modify-write and concurrent PUTs of one
//     object land in queue order;
//   - UID/segment whitelist + resolved-path boundary check; 1 MB object limit;
//   - a corrupt meta.json is rebuilt from disk and logged in Chinese instead of
//     taking the calendar down.
//
// The authenticated user id comes from the request context
// (lib/request-context.mjs); explicit ids can be passed for startup tasks.

import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import { currentContext } from '../lib/request-context.mjs';
import { createNotifications } from '../lib/notifications.mjs';
import { ROLE, ACTION, calendarRole, decideCalendar } from '../lib/share-policy.mjs';

export const MAX_OBJECT_BYTES = 1024 * 1024; // 1 MB per object (M3.3 limit)
export const TOMBSTONE_LIMIT = Math.max(1, Number(process.env.CALDAV_TOMBSTONE_LIMIT || 5000));
export const DEFAULT_CALENDAR_ID = 'default';
export const DEFAULT_CALENDAR_NAME = '我的日历';
export const LEGACY_DEFAULT_CALENDAR_NAME = '默认日历';
export const TASKS_CALENDAR_ID = 'tasks';
export const TASKS_CALENDAR_NAME = '任务';
export const CALENDAR_TYPES = Object.freeze(['vevent', 'vtodo']);
export const SUBSCRIPTION_INTERVALS = [0, 15, 60, 360, 1440];
const DEFAULT_COLOR = '#3272d9';
const TASKS_COLOR = '#8a94a6';
// 系统自动创建的日历：只可改名，不可删除（0.2.0 第 2 条拍板）。
const PROTECTED_CALENDARS = new Set([DEFAULT_CALENDAR_ID, TASKS_CALENDAR_ID]);
// 软删除的日历在回收站保留多久（之后由启动清理删除）。
const TRASH_TTL_MS = Math.max(0, Number(process.env.CALDAV_TRASH_TTL_MS || 24 * 60 * 60 * 1000));

const ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
// 1.0.25：事件/任务 UID 与资源名允许 `@`；日历 id、用户名仍用 ID_RE（不含 `@`）。
const UID_RE = /^[A-Za-z0-9._@-]{1,128}$/;
const SYNC_TOKEN_RE = /^urn:uuid:([^:]+):(\d+)$/;

export function etagOf(content) {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

export function uidOf(icsText) {
  const m = /^UID:(.*)$/im.exec(String(icsText || ''));
  return m ? m[1].trim() : '';
}

/**
 * 0.2.0 预留：日历共享 ACL（0.2.1 实现）。结构 `[{uid, perm:'read'|'write'}]`；
 * 0.2.0 不提供写入口，但读取/写回时保留，避免 0.2.1 需要再迁移。
 */
function normalizeShares(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  const seen = new Set();
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const uid = String(item.uid || '');
    if (!ID_RE.test(uid) || seen.has(uid)) continue;
    seen.add(uid);
    // 1.0.19 G2/G3：保留成员显示名，供共享日历写日程时补进锁定的参与者行。
    const name = typeof item.name === 'string' ? item.name.trim().slice(0, 120) : '';
    out.push({ uid, perm: item.perm === 'write' ? 'write' : 'read', ...(name ? { name } : {}) });
  }
  return out;
}

/** Normalise a stored/derived meta value; unknown extension fields are preserved. */
export function normalizeCalendarMeta(meta, calendarId = '') {
  const base = meta && typeof meta === 'object' ? meta : {};
  const id = base.id || calendarId;
  const order = Number(base.order);
  return {
    ...base,
    id,
    displayName: typeof base.displayName === 'string' && base.displayName.trim() ? base.displayName : id,
    color: typeof base.color === 'string' && base.color.trim() ? base.color : DEFAULT_COLOR,
    description: typeof base.description === 'string' ? base.description : '',
    alarmsEnabled: base.alarmsEnabled !== false,
    // 0.2.1：该日历事件的 VALARM 是否生效（与日历级通知 alarmsEnabled 分开）。
    remindersEnabled: base.remindersEnabled !== false,
    visible: base.visible !== false,
    // 1.0.0 P1：日历归属（共享数据仍放在发起人目录，靠 ownerId 定位）。
    // 旧数据没有该字段，读出时按当前目录用户兜底（见 resolveCalendarAccess）。
    ownerId: typeof base.ownerId === 'string' && ID_RE.test(base.ownerId) ? base.ownerId : '',
    type: base.type === 'vtodo' ? 'vtodo' : 'vevent',
    order: Number.isFinite(order) ? order : 0,
    // 0.2.1：CalDAV 侧的日历权限（只读 / 读写）。默认可写；只读时 DAV 的
    // PUT/DELETE 返回 403，UI 也据此禁止编辑事件。
    davAccess: ['ro', 'hidden'].includes(base.davAccess) ? base.davAccess : 'rw',
    // 0.2.1 共享日历的预留字段（0.2.0 不加写入口）。
    shares: normalizeShares(base.shares),
    ctag: Number.isFinite(Number(base.ctag)) ? Number(base.ctag) : 0,
    syncUuid: typeof base.syncUuid === 'string' && base.syncUuid ? base.syncUuid : randomUUID(),
    tombstones: Array.isArray(base.tombstones) ? base.tombstones : [],
    // 0.8.46：在线 ICS 订阅（复用普通日历，不另建存储）。订阅日历永远只读。
    subscriptionUrl: typeof base.subscriptionUrl === 'string' ? base.subscriptionUrl : '',
    syncIntervalMin: SUBSCRIPTION_INTERVALS.includes(Number(base.syncIntervalMin))
      ? Number(base.syncIntervalMin)
      : 0,
    lastSyncAt: typeof base.lastSyncAt === 'string' && base.lastSyncAt ? base.lastSyncAt : null,
    lastSyncStatus: ['never', 'ok', 'error'].includes(base.lastSyncStatus) ? base.lastSyncStatus : 'never',
    lastSyncError: typeof base.lastSyncError === 'string' ? base.lastSyncError.slice(0, 300) : '',
    lastSyncEtag: typeof base.lastSyncEtag === 'string' ? base.lastSyncEtag : '',
    readOnly: base.readOnly === true || (typeof base.subscriptionUrl === 'string' && base.subscriptionUrl !== ''),
  };
}

export function calendarTypeOf(meta) {
  return meta && meta.type === 'vtodo' ? 'vtodo' : 'vevent';
}

export function isProtectedCalendar(calendarId) {
  return PROTECTED_CALENDARS.has(String(calendarId || ''));
}

function invalid(kind, value) {
  const err = new Error(`invalid ${kind}: ${JSON.stringify(String(value ?? ''))}`);
  err.code = 'INVALID_ID';
  return err;
}

function assertId(kind, value) {
  const text = String(value ?? '');
  if (!ID_RE.test(text) || text === '.' || text === '..'
    || text.includes('/') || text.includes('\\') || text.includes('\u0000')) {
    throw invalid(kind, value);
  }
  return text;
}

/** Accepts a storage uid or a `uid.ics` resource name; returns the uid. */
function assertUid(value) {
  let text = String(value ?? '');
  if (text.toLowerCase().endsWith('.ics')) text = text.slice(0, -4);
  if (!UID_RE.test(text) || text === '.' || text === '..' || text.includes('..')) throw invalid('uid', value);
  return text;
}

export function createStore({ root, logger = null }) {
  const rootDir = path.resolve(root);

  function logEvent(event, detail = {}) {
    if (logger && typeof logger.event === 'function') logger.event(event, detail);
  }

  // 1.0.19 阶段 4（G10/G11/G7）：最小通知存储，落 `<root>/.notifications/<userId>.json`。
  const notifications = createNotifications({ root: rootDir, logger });

  function contextUserId(explicit) {
    const fromContext = currentContext() && currentContext().userId;
    const userId = explicit || fromContext;
    if (!userId) {
      const err = new Error('no authenticated user in request context');
      err.code = 'NO_USER';
      throw err;
    }
    return assertId('userId', userId);
  }

  const userDir = (userId) => path.join(rootDir, userId);
  const calendarDir = (userId, calendarId) => path.join(userDir(userId), assertId('calendarId', calendarId));
  const objectsDir = (userId, calendarId) => path.join(calendarDir(userId, calendarId), 'objects');
  const metaPath = (userId, calendarId) => path.join(calendarDir(userId, calendarId), 'meta.json');
  const statePath = (userId, calendarId) => path.join(objectsDir(userId, calendarId), '.state.json');
  const trashRoot = path.join(rootDir, '.trash');
  const trashDir = (userId) => path.join(trashRoot, assertId('userId', userId));
  // 1.0.0 P1：共享邀请收件箱由 shares.mjs 写入，store 只做删除账号/日历时的清理。
  const invitesRootDir = path.join(rootDir, '.invites');

  async function ensureRoot() {
    await fs.mkdir(rootDir, { recursive: true });
    await recoverShareTransfers();
  }

  function newMeta(calendarId, options = {}) {
    return normalizeCalendarMeta({
      id: calendarId,
      displayName: options.displayName || calendarId,
      color: options.color || DEFAULT_COLOR,
      description: options.description,
      alarmsEnabled: options.alarmsEnabled,
      visible: options.visible,
      type: options.type,
      order: options.order,
      // 0.2.10（1-17）：默认日历补建时显式写 `rw`，不依赖 normalize 的兜底。
      davAccess: options.davAccess,
      // 1.0.0 P1：新建时落 ownerId，旧 meta 读取时按目录用户兜底。
      ownerId: options.ownerId || '',
      ctag: 0,
      syncUuid: randomUUID(),
      tombstones: [],
    }, calendarId);
  }

  async function writeAtomic(file, data) {
    const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
    await fs.writeFile(tmp, data, { encoding: 'utf8', mode: 0o600 });
    await fs.rename(tmp, file);
  }

  async function readJson(file) {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  }

  /* --------------------------------------------------------- meta / state */

  /**
   * Required fields only; the 0.2.0 extension fields are optional on disk and
   * normalised on read (so an old meta.json keeps working without a rewrite).
   */
  function validMeta(meta, calendarId) {
    return Boolean(meta)
      && meta.id === calendarId
      && typeof meta.displayName === 'string'
      && typeof meta.color === 'string'
      && Number.isFinite(meta.ctag)
      && typeof meta.syncUuid === 'string'
      && Array.isArray(meta.tombstones);
  }

  async function readState(userId, calendarId) {
    try {
      const state = await readJson(statePath(userId, calendarId));
      return {
        ctags: state && typeof state.ctags === 'object' && state.ctags ? state.ctags : {},
        tombstoneFloor: Number.isFinite(state && state.tombstoneFloor) ? state.tombstoneFloor : 0,
      };
    } catch {
      return { ctags: {}, tombstoneFloor: 0 };
    }
  }

  async function saveState(userId, calendarId, state) {
    await writeAtomic(statePath(userId, calendarId), JSON.stringify(state));
  }

  async function listUids(userId, calendarId) {
    try {
      const entries = await fs.readdir(objectsDir(userId, calendarId), { withFileTypes: true });
      return entries
        .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.ics'))
        .map((e) => e.name.slice(0, -4))
        .filter((uid) => UID_RE.test(uid) && !uid.includes('..'))
        .sort();
    } catch {
      return [];
    }
  }

  /** Rebuild meta.json from what is on disk (used when it is unreadable). */
  async function rebuildMeta(userId, calendarId, reason) {
    await fs.mkdir(objectsDir(userId, calendarId), { recursive: true });
    // 0.7.2（用户）：自定义日历丢了 meta.json 时，用「日历 <id 前 6 位>」
    // 作临时名，完整 id 放进日志，避免界面上出现一长串目录名。
    const fallbackName = calendarId === DEFAULT_CALENDAR_ID
      ? DEFAULT_CALENDAR_NAME
      : (calendarId === TASKS_CALENDAR_ID ? TASKS_CALENDAR_NAME : `日历 ${String(calendarId).slice(0, 6)}`);
    // 0.7.2：重建必须保留组件类型，否则「任务」日历会被补成 VEVENT，
    // 任务对象在 CalDAV 侧就查不到 VTODO 集合了。
    const meta = newMeta(calendarId, {
      displayName: fallbackName,
      type: calendarId === TASKS_CALENDAR_ID ? 'vtodo' : 'vevent',
      color: calendarId === TASKS_CALENDAR_ID ? TASKS_COLOR : DEFAULT_COLOR,
    });
    const state = await readState(userId, calendarId);
    const uids = await listUids(userId, calendarId);
    meta.ctag = uids.length ? 1 : 0;
    const objectCount = uids.length;
    for (const uid of uids) state.ctags[uid] = meta.ctag;
    await saveState(userId, calendarId, state);
    await writeAtomic(metaPath(userId, calendarId), JSON.stringify(meta, null, 2));
    logEvent('meta-rebuilt', {
      userId,
      calendarId,
      reason: String(reason && reason.message ? reason.message : reason || 'unknown'),
      objects: objectCount,
      message: `meta.json 损坏或缺失，已按磁盘对象重建：日历 ${calendarId}（对象 ${objectCount} 个）`,
    });
    return meta;
  }

  async function readMeta(userId, calendarId) {
    try {
      const meta = await readJson(metaPath(userId, calendarId));
      if (!validMeta(meta, calendarId)) throw new Error('meta.json 结构不合法');
      return normalizeCalendarMeta(meta, calendarId);
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      return normalizeCalendarMeta(await rebuildMeta(userId, calendarId, err), calendarId);
    }
  }

  async function saveMeta(userId, calendarId, meta) {
    await writeAtomic(metaPath(userId, calendarId), JSON.stringify(meta, null, 2));
    // 1.0.0 P1 审查 M1：meta 变了（含 shares 名单），共享访问缓存必须失效。
    invalidateShares(calendarId);
  }

  /* -------------------------------------------------------------- calendars */

  /**
   * 0.7.2（用户）：目录存在但没有 meta.json 时按磁盘对象重建。只有确实像一个
   * 日历（有 objects/ 目录或 .ics 文件）才重建，避免给随机目录造元数据。
   */
  async function healCalendarMeta(userId, calendarId) {
    let looksLikeCalendar = false;
    try {
      looksLikeCalendar = (await fs.stat(objectsDir(userId, calendarId))).isDirectory();
    } catch {
      try {
        const entries = await fs.readdir(calendarDir(userId, calendarId));
        looksLikeCalendar = entries.some((name) => name.toLowerCase().endsWith('.ics'));
      } catch {
        looksLikeCalendar = false;
      }
    }
    if (!looksLikeCalendar) return false;
    try {
      await rebuildMeta(userId, calendarId, new Error('meta.json 缺失，按目录自愈'));
      return true;
    } catch (err) {
      logEvent('meta-heal-failed', {
        userId, calendarId, reason: String(err && err.message ? err.message : err),
      });
      return false;
    }
  }

  async function listCalendars(userIdExplicit) {
    const userId = contextUserId(userIdExplicit);
    try {
      const entries = await fs.readdir(userDir(userId), { withFileTypes: true });
      const out = [];
      for (const entry of entries) {
        if (!entry.isDirectory() || !ID_RE.test(entry.name)) continue;
        let hasMeta = false;
        try {
          hasMeta = (await fs.stat(metaPath(userId, entry.name))).isFile();
        } catch {
          /* missing meta — try the self-heal below */
        }
        if (!hasMeta) {
          // 0.7.2（用户：日历变「未知日历」）：目录在、meta.json 丢了，事件还在
          // 里面。只按目录名重建最小元数据，别把整目录当垃圾跳过——否则该日历
          // 的所有事件都会在客户端变成「未知日历」，而且刷新也恢复不了。
          const healed = await healCalendarMeta(userId, entry.name);
          if (!healed) continue;
        }
        out.push(entry.name);
      }
      out.sort();
      return out;
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
  }

  async function calendarExists(userIdExplicit, calendarArg) {
    const explicitUser = calendarArg === undefined ? null : userIdExplicit;
    const calendarId = calendarArg === undefined ? userIdExplicit : calendarArg;
    const userId = contextUserId(explicitUser);
    try {
      const stat = await fs.stat(metaPath(userId, assertId('calendarId', calendarId)));
      return stat.isFile();
    } catch {
      return false;
    }
  }

  /**
   * Two call shapes:
   *   createCalendar(calendarId, optionsOrDisplayName)   — request context user
   *   createCalendar(userId, calendarId, options)        — startup/tests
   *
   * options: { displayName, color, description, alarmsEnabled, visible, type, order }
   * `order` defaults to max(existing)+1 so the sidebar keeps creation order.
   */
  async function createCalendar(a, b, c) {
    let userId;
    let id;
    let options;
    if (c !== undefined) {
      userId = contextUserId(a);
      id = assertId('calendarId', b);
      options = c && typeof c === 'object' ? c : {};
    } else {
      userId = contextUserId(null);
      id = assertId('calendarId', a);
      options = typeof b === 'string' ? { displayName: b } : (b && typeof b === 'object' ? b : {});
    }
    if (await calendarExists(userId, id)) return { created: false };
    let order = Number(options.order);
    if (!Number.isFinite(order)) {
      const metas = await listCalendarMetas(userId);
      order = metas.reduce((max, meta) => Math.max(max, Number(meta.order) || 0), -1) + 1;
    }
    const type = options.type === 'vtodo' ? 'vtodo' : 'vevent';
    const meta = newMeta(id, {
      displayName: options.displayName || id,
      color: options.color || (type === 'vtodo' ? TASKS_COLOR : DEFAULT_COLOR),
      description: options.description,
      alarmsEnabled: options.alarmsEnabled,
      visible: options.visible,
      type,
      order,
      ownerId: userId,
    });
    await fs.mkdir(objectsDir(userId, id), { recursive: true });
    await saveState(userId, id, { ctags: {}, tombstoneFloor: 0 });
    await writeAtomic(metaPath(userId, id), JSON.stringify(meta, null, 2));
    invalidateShares(id);
    logEvent('calendar-created', { userId, calendarId: id, type });
    return { created: true, meta };
  }

  async function readCalendarMeta(userIdExplicit, calendarArg) {
    const calendarId = calendarArg === undefined ? userIdExplicit : calendarArg;
    const explicitUser = calendarArg === undefined ? null : userIdExplicit;
    const cal = assertId('calendarId', calendarId);
    // 1.0.0 P1：共享日历按 ownerId 目录读，并把 role 带回给调用方。
    const viewer = contextUserId(explicitUser);
    const access = await resolveCalendarAccess(cal, explicitUser);
    if (!access) return normalizeCalendarMeta({}, cal);
    const meta = await readMeta(access.ownerId, cal) || normalizeCalendarMeta({}, cal);
    const role = calendarRole(viewer, access);
    if (role === ROLE.OWNER) return meta;
    return { ...meta, ownerId: access.ownerId, shared: true, role };
  }

  /** All calendar metas for a user, sidebar order (order, then id). */
  async function listCalendarMetas(userIdExplicit) {
    const userId = contextUserId(userIdExplicit);
    const ids = await listCalendars(userId);
    const metas = [];
    for (const id of ids) {
      const meta = await readMeta(userId, id);
      if (meta) metas.push(meta);
    }
    metas.sort((x, y) => (Number(x.order) - Number(y.order)) || String(x.id).localeCompare(String(y.id)));
    return metas;
  }

  /**
   * 1.0.0 P1：解析当前用户对某个日历的访问权。
   * 返回 `{ ownerId, calendarId, role: 'owner'|'write'|'read' }`；无权访问返回 null。
   *
   * 自己的日历优先（目录里直接有 meta.json）；否则在所有用户目录里找
   * `meta.shares` 含当前 uid 的日历。数据不搬家：读写最终都落到 ownerId 目录。
   * 旧 meta 没有 ownerId 时，目录名就是归属。
   */
  /**
   * 1.0.0 P1 审查 M1：共享访问解析的进程内缓存。
   *
   * `resolveCalendarAccess` 未命中自有日历时要把所有用户目录扫一遍并逐个读
   * meta.json；DAV 一次 PROPFIND 会调用它几十次，目录一多就是平方级 IO。
   * 这里只缓存「通过共享命中」的结果（自有日历仍是一次 stat，最便宜且没有
   * 失效问题），并在任何日历 meta 写入/删除、共享名单变化时按 calendarId 失效。
   * 不做负数缓存：新发出的共享要立刻可见。
   */
  const sharedAccessCache = new Map(); // `${viewerId}:${calendarId}` -> { ownerId, role }

  function shareCacheKey(viewerId, calendarId) {
    return `${viewerId}:${calendarId}`;
  }

  /** 失效共享访问缓存；不传 calendarId 表示全清（用户目录整体删除时用）。 */
  function invalidateShares(calendarId = null) {
    if (calendarId === null || calendarId === undefined) {
      sharedAccessCache.clear();
      return;
    }
    const suffix = `:${String(calendarId)}`;
    for (const key of sharedAccessCache.keys()) {
      if (key.endsWith(suffix)) sharedAccessCache.delete(key);
    }
  }

  async function resolveCalendarAccess(calendarId, userIdExplicit = null) {
    const viewerId = contextUserId(userIdExplicit);
    const cal = assertId('calendarId', calendarId);
    try {
      const stat = await fs.stat(metaPath(viewerId, cal));
      if (stat.isFile()) return { ownerId: viewerId, calendarId: cal, role: 'owner' };
    } catch {
      /* 不是自己的日历，继续找共享 */
    }
    const cacheKey = shareCacheKey(viewerId, cal);
    const cached = sharedAccessCache.get(cacheKey);
    if (cached) return { ownerId: cached.ownerId, calendarId: cal, role: cached.role };
    let entries = [];
    try {
      entries = await fs.readdir(rootDir, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !ID_RE.test(entry.name)) continue;
      if (entry.name === viewerId) continue;
      const raw = await readJson(metaPath(entry.name, cal)).catch(() => null);
      if (!validMeta(raw, cal)) continue;
      const share = normalizeShares(raw.shares).find((item) => item.uid === viewerId);
      if (share) {
        const hit = { ownerId: entry.name, role: share.perm === 'write' ? 'write' : 'read' };
        sharedAccessCache.set(cacheKey, hit);
        return { ownerId: hit.ownerId, calendarId: cal, role: hit.role };
      }
    }
    return null;
  }

  /** 1.0.0 P1：当前用户「已接受」的共享日历（含 ownerId 与 role）。 */
  async function listSharedCalendars(userIdExplicit = null) {
    const viewerId = contextUserId(userIdExplicit);
    const out = [];
    let entries = [];
    try {
      entries = await fs.readdir(rootDir, { withFileTypes: true });
    } catch {
      return out;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !ID_RE.test(entry.name) || entry.name === viewerId) continue;
      let calendarDirs = [];
      try {
        calendarDirs = await fs.readdir(userDir(entry.name), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const item of calendarDirs) {
        if (!item.isDirectory() || !ID_RE.test(item.name)) continue;
        const raw = await readJson(metaPath(entry.name, item.name)).catch(() => null);
        if (!validMeta(raw, item.name)) continue;
        const meta = normalizeCalendarMeta(raw, item.name);
        const share = (meta.shares || []).find((s) => s.uid === viewerId);
        if (!share) continue;
        out.push({
          meta: { ...meta, ownerId: entry.name },
          ownerId: entry.name,
          role: share.perm === 'write' ? 'write' : 'read',
        });
      }
    }
    out.sort((x, y) => String(x.meta.id).localeCompare(String(y.meta.id)));
    return out;
  }

  function readOnlyCalendarError(calendarId) {
    return Object.assign(new Error('共享日历为只读'), {
      code: 'calendar_read_only',
      status: 403,
      calendarId,
    });
  }

  /** Object count for a calendar (used by the delete-confirmation dialog). */
  async function calendarObjectCount(userIdExplicit, calendarArg) {
    const three = calendarArg !== undefined;
    const cal = assertId('calendarId', three ? calendarArg : userIdExplicit);
    const access = await resolveCalendarAccess(cal, three ? userIdExplicit : null);
    if (!access) return 0;
    return (await listUids(access.ownerId, cal)).length;
  }

  /**
   * 0.2.8（CalDAV 阻断）：保证 `default`（我的日历，vevent）与 `tasks`（任务，vtodo）存在。
   *
   * 背景：`listCalendars()` 只枚举「磁盘上已有 meta.json 的目录」。安装 seed、老数据迁移
   * 或历史异常只要任一环漏写 meta，DAV calendar-home 的 PROPFIND 就列不出这两个集合
   * （客户端里看不到默认日历）。所以把「保证默认日历存在」做成**可在列表路径安全调用**的
   * 独立能力，而不只依赖启动/登录时的一次 ensureUser。
   *
   * 幂等与并发：
   *   - 同进程内按 userId 合并并发调用（共享同一个 Promise），避免同一用户被并发造两次；
   *   - 跨进程/重复调用用 exists 检查 + writeAtomic 兜底：重复创建只会写出同内容 meta，
   *     **绝不覆盖已有名称/颜色/顺序**（已存在直接跳过）；
   *   - 目录本来就有对象但缺 meta（迁移漏写）时，按磁盘对象重建 ctag，避免客户端同步窗口丢事件。
   */
  const ensureDefaultLocks = new Map();
  async function ensureDefaultCalendars(userIdExplicit) {
    const userId = contextUserId(userIdExplicit);
    const previous = ensureDefaultLocks.get(userId) || Promise.resolve();
    const run = previous.catch(() => {}).then(async () => {
      await fs.mkdir(userDir(userId), { recursive: true });
      const calendars = await listCalendars(userId);
      const createdIds = [];
      const specs = [
        [DEFAULT_CALENDAR_ID, {
          displayName: DEFAULT_CALENDAR_NAME, type: 'vevent', order: 0, davAccess: 'rw',
        }],
        [TASKS_CALENDAR_ID, {
          displayName: TASKS_CALENDAR_NAME, type: 'vtodo', color: TASKS_COLOR, order: 1, davAccess: 'rw',
        }],
      ];
      for (const [id, options] of specs) {
        if (calendars.includes(id)) continue;
        const hadDir = await fs.stat(calendarDir(userId, id))
          .then((stat) => stat.isDirectory())
          .catch(() => false);
        await createCalendar(userId, id, options);
        createdIds.push(id);
        if (hadDir) {
          // 老目录（对象还在、meta 丢了）：按磁盘对象重建 ctag/状态，保留刚建的正确 type。
          try {
            const uids = await listUids(userId, id);
            if (uids.length) {
              const meta = await readMeta(userId, id);
              const state = await readState(userId, id);
              meta.ctag = 1;
              for (const uid of uids) state.ctags[uid] = 1;
              await saveState(userId, id, state);
              await saveMeta(userId, id, meta);
            }
          } catch (err) {
            logEvent('ensure-default-degraded', {
              userId,
              calendarId: id,
              reason: String(err && err.message ? err.message : err),
              message: `默认日历对象状态重建失败（已建 meta，事件仍可按目录读取）：${id}`,
            });
          }
        }
      }
      if (createdIds.length) {
        logEvent('default-calendars-ensured', {
          userId,
          createdIds,
          message: `已补齐默认日历：${createdIds.join(', ')}`,
        });
      }
      return { created: createdIds.length > 0, createdIds };
    });
    ensureDefaultLocks.set(userId, run);
    try {
      return await run;
    } finally {
      if (ensureDefaultLocks.get(userId) === run) ensureDefaultLocks.delete(userId);
    }
  }

  /**
   * First start for a user: make sure the two automatic calendars exist.
   * Idempotent; returns { created, createdIds }.
   */
  async function ensureUser(userIdExplicit) {
    const userId = contextUserId(userIdExplicit);
    await ensureRoot();
    return ensureDefaultCalendars(userId);
  }

  /* ------------------------------------------------------------- soft delete */

  async function listTrash(userIdExplicit) {
    const userId = contextUserId(userIdExplicit);
    try {
      const entries = await fs.readdir(trashDir(userId), { withFileTypes: true });
      return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort().reverse();
    } catch {
      return [];
    }
  }

  /** Move a calendar directory into `<root>/.trash/<userId>/`; returns its trash name. */
  async function deleteCalendar(userIdExplicit, calendarArg) {
    const three = calendarArg !== undefined;
    const userId = contextUserId(three ? userIdExplicit : null);
    const cal = assertId('calendarId', three ? calendarArg : userIdExplicit);
    if (isProtectedCalendar(cal)) return { deleted: false, reason: 'protected' };
    if (!(await calendarExists(userId, cal))) return { deleted: false, reason: 'not_found' };
    // 1.0.19 阶段 4（G10）：删除前取成员表与待接受邀请，删除成功后通知相关人。
    const deletedMeta = await readMeta(userId, cal);
    const deletedMemberIds = normalizeShares(deletedMeta && deletedMeta.shares).map((item) => item.uid);
    const deletedInvitees = (await readInviteRecords())
      .filter((record) => record.data && record.data.calendarId === cal && record.data.fromUserId === userId)
      .map((record) => record.toUserId);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const name = `${cal}.${stamp}.${randomUUID().slice(0, 8)}`;
    await fs.mkdir(trashDir(userId), { recursive: true });
    await assertInsideRoot(path.join(trashDir(userId), name));
    await fs.rename(calendarDir(userId, cal), path.join(trashDir(userId), name));
    // 1.0.0 P1（必修 2）：日历已进回收站，指向它的「待接受」邀请再无意义——
    // 接受时只会拿到 calendar_not_found。已接受的 shares 留在回收站的 meta 里，
    // 恢复日历后按原样生效（撤销删除语义）。
    const invitesRemoved = await removeInvitesWhere(
      (record) => record.data && record.data.calendarId === cal && record.data.fromUserId === userId,
    );
    // 1.0.19 G7：对象被删除 → 指向它的待处理交接自动失效。
    await invalidateShareTransfers({ calendarId: cal, fromUserId: userId });
    if (deletedMeta) {
      const calendarName = calendarTitleFromMeta(deletedMeta, cal);
      const deletedEntry = { type: 'calendar_deleted', actorId: userId, calendarId: cal, calendarName };
      for (const uid of deletedMemberIds) {
        await notifications.push(uid, deletedEntry);
        await clearSharedViewPrefs(uid, { calendarId: cal }).catch(() => {});
      }
      await notifyMany(
        deletedInvitees.filter((uid) => !deletedMemberIds.includes(uid) && uid !== userId),
        { type: 'calendar_deleted', actorId: userId, calendarId: cal, calendarName },
      );
    }
    logEvent('calendar-deleted', { userId, calendarId: cal, trash: name, invitesRemoved });
    invalidateShares(cal);
    return { deleted: true, calendarId: cal, trash: name, invitesRemoved };
  }

  /**
   * Undo a soft delete. Without a `trash` name the newest entry for that
   * calendar is restored (the 10-second undo path).
   * Shapes: restoreCalendar(calendarId, options) / (userId, calendarId, options).
   */
  async function restoreCalendar(a, b, c) {
    const three = c !== undefined;
    const userId = contextUserId(three ? a : null);
    const cal = assertId('calendarId', three ? b : a);
    const options = three ? (c && typeof c === 'object' ? c : {}) : (b && typeof b === 'object' ? b : {});
    if (await calendarExists(userId, cal)) return { restored: false, reason: 'exists' };
    const names = await listTrash(userId);
    const wanted = options.trash
      ? names.filter((name) => name === options.trash)
      : names.filter((name) => name.startsWith(`${cal}.`));
    const name = wanted[0];
    if (!name) return { restored: false, reason: 'not_found' };
    const from = path.join(trashDir(userId), name);
    await assertInsideRoot(from);
    await fs.rename(from, calendarDir(userId, cal));
    logEvent('calendar-restored', { userId, calendarId: cal, trash: name });
    return { restored: true, calendarId: cal };
  }

  /** Remove trashed calendars older than TTL (best effort, never throws). */
  async function purgeTrash(userIdExplicit = null) {
    const userIds = [];
    if (userIdExplicit != null) {
      userIds.push(contextUserId(userIdExplicit));
    } else {
      try {
        const entries = await fs.readdir(trashRoot, { withFileTypes: true });
        for (const entry of entries) if (entry.isDirectory() && ID_RE.test(entry.name)) userIds.push(entry.name);
      } catch {
        return { removed: 0 };
      }
    }
    if (!(TRASH_TTL_MS > 0)) return { removed: 0 };
    let removed = 0;
    for (const userId of userIds) {
      for (const name of await listTrash(userId)) {
        const full = path.join(trashDir(userId), name);
        try {
          const stat = await fs.stat(full);
          if (Date.now() - stat.mtimeMs < TRASH_TTL_MS) continue;
          await fs.rm(full, { recursive: true, force: true });
          removed += 1;
        } catch {
          /* vanished / permission: keep going */
        }
      }
    }
    if (removed) logEvent('trash-purged', { removed, ttlMs: TRASH_TTL_MS });
    return { removed };
  }

  /* ---------------------------------------------------------------- objects */

  async function listObjects(userIdExplicit, calendarArg) {
    const calendarId = calendarArg === undefined ? userIdExplicit : calendarArg;
    const explicitUser = calendarArg === undefined ? null : userIdExplicit;
    const cal = assertId('calendarId', calendarId);
    const access = await resolveCalendarAccess(cal, explicitUser);
    if (!access) return [];
    const ownerId = access.ownerId;
    const dir = objectsDir(ownerId, cal);
    const out = [];
    for (const uid of await listUids(ownerId, cal)) {
      try {
        const [content, stat] = await Promise.all([
          fs.readFile(path.join(dir, `${uid}.ics`), 'utf8'),
          fs.stat(path.join(dir, `${uid}.ics`)),
        ]);
        out.push({ uid, file: `${uid}.ics`, content, etag: etagOf(content), lastModified: stat.mtime });
      } catch {
        /* vanished between readdir and read */
      }
    }
    return out;
  }

  async function getObject(userIdExplicit, calendarArg, uidArg) {
    const three = uidArg !== undefined;
    const calendarId = three ? calendarArg : userIdExplicit;
    const uid = three ? uidArg : calendarArg;
    const cal = assertId('calendarId', calendarId);
    const name = assertUid(uid);
    const access = await resolveCalendarAccess(cal, three ? userIdExplicit : null);
    if (!access) return null;
    try {
      const full = path.join(objectsDir(access.ownerId, cal), `${name}.ics`);
      const [content, stat] = await Promise.all([fs.readFile(full, 'utf8'), fs.stat(full)]);
      return { uid: name, file: `${name}.ics`, content, etag: etagOf(content), lastModified: stat.mtime };
    } catch {
      return null;
    }
  }

  const queues = new Map();
  function enqueue(key, task) {
    const previous = queues.get(key) || Promise.resolve();
    const next = previous.then(task, task);
    queues.set(key, next.catch(() => {}));
    return next;
  }

  async function assertInsideRoot(target) {
    const base = await fs.realpath(rootDir).catch(() => rootDir);
    const resolved = await fs.realpath(path.dirname(target)).catch(() => path.dirname(target));
    if (!(resolved === base || resolved.startsWith(base + path.sep))) throw invalid('path', target);
  }

  async function putObject(userIdExplicit, calendarArg, uidArg, content) {
    const three = content !== undefined;
    const calendarId = three ? calendarArg : userIdExplicit;
    const uid = three ? uidArg : calendarArg;
    const value = three ? content : uidArg;
    const cal = assertId('calendarId', calendarId);
    const name = assertUid(uid);
    const text = String(value ?? '');
    if (Buffer.byteLength(text, 'utf8') > MAX_OBJECT_BYTES) {
      const err = new Error(`object exceeds ${MAX_OBJECT_BYTES} bytes`);
      err.code = 'TOO_LARGE';
      throw err;
    }
    // 1.0.0 P1：共享只读日历不允许写对象（REST/DAV 都走这里）。
    const viewer = contextUserId(three ? userIdExplicit : null);
    const access = await resolveCalendarAccess(cal, three ? userIdExplicit : null);
    if (!access) return { missingCalendar: true };
    if (calendarRole(viewer, access) === ROLE.READ) throw readOnlyCalendarError(cal);
    const ownerId = access.ownerId;

    return enqueue(`${ownerId}/${cal}`, async () => {
      const meta = await readMeta(ownerId, cal);
      const state = await readState(ownerId, cal);
      const full = path.join(objectsDir(ownerId, cal), `${name}.ics`);
      await fs.mkdir(path.dirname(full), { recursive: true });
      await assertInsideRoot(full);
      const existed = state.ctags[name] !== undefined;
      // 1.0.19 G2/G3：共享日历下的日程参与者由日历成员决定（REST 与 CalDAV 同走这里）。
      // 非成员本机账号参与者被拒绝；成员行被补齐并锁定为已接受、权限随日历档。
      const outgoing = applySharedCalendarMembers(text, ownerId, normalizeShares(meta.shares));
      await writeAtomic(full, outgoing);
      const nextCtag = Number(meta.ctag || 0) + 1;
      meta.ctag = nextCtag;
      state.ctags[name] = nextCtag;
      await saveState(ownerId, cal, state);
      await saveMeta(ownerId, cal, meta);
      return { created: !existed, etag: etagOf(outgoing), ctag: nextCtag };
    });
  }

  async function deleteObject(userIdExplicit, calendarArg, uidArg) {
    const two = uidArg === undefined;
    const calendarId = two ? userIdExplicit : calendarArg;
    const uid = two ? calendarArg : uidArg;
    const cal = assertId('calendarId', calendarId);
    const name = assertUid(uid);
    const viewer = contextUserId(two ? null : userIdExplicit);
    const access = await resolveCalendarAccess(cal, two ? null : userIdExplicit);
    if (!access) return { missingCalendar: true };
    if (calendarRole(viewer, access) === ROLE.READ) throw readOnlyCalendarError(cal);
    const ownerId = access.ownerId;

    return enqueue(`${ownerId}/${cal}`, async () => {
      const meta = await readMeta(ownerId, cal);
      const state = await readState(ownerId, cal);
      const full = path.join(objectsDir(ownerId, cal), `${name}.ics`);
      // A file can exist on disk without a `.state.json` entry (hand-copied data,
      // a restored backup, the 0.2.0 migration moving old objects). Deleting by
      // request must still remove it instead of reporting "nothing to do".
      let fileExists = false;
      try {
        fileExists = (await fs.stat(full)).isFile();
      } catch {
        fileExists = false;
      }
      if (state.ctags[name] === undefined && !fileExists) return { deleted: false };
      await assertInsideRoot(full);
      // 1.0.19 阶段 4（G10）：删除前留标题用于成员通知（不存正文/时间/地点）。
      const deletedText = fileExists ? await fs.readFile(full, 'utf8').catch(() => '') : '';
      await fs.unlink(full).catch(() => {});
      delete state.ctags[name];
      const nextCtag = Number(meta.ctag || 0) + 1;
      meta.ctag = nextCtag;
      meta.tombstones = Array.isArray(meta.tombstones) ? meta.tombstones : [];
      meta.tombstones.push({ uid: name, ctag: nextCtag, deletedAt: new Date().toISOString() });
      while (meta.tombstones.length > TOMBSTONE_LIMIT) {
        const dropped = meta.tombstones.shift();
        state.tombstoneFloor = Math.max(state.tombstoneFloor, Number(dropped.ctag) || 0);
      }
      await saveState(ownerId, cal, state);
      await saveMeta(ownerId, cal, meta);
      // 1.0.19 G7：日程被删除 → 该日程的待处理交接自动失效。
      await invalidateShareTransfers({ kind: 'event', calendarId: cal, uid: name, fromUserId: ownerId });
      // 1.0.19 阶段 4（G10）：通知共享成员，并清掉他们对这条日程的本地视图偏好。
      const memberIds = normalizeShares(meta.shares).map((item) => item.uid);
      if (memberIds.length) {
        const actorId = (currentContext() && currentContext().userId) || ownerId;
        const recipients = new Set(memberIds);
        recipients.add(ownerId);
        recipients.delete(actorId);
        const calendarName = calendarTitleFromMeta(meta, cal);
        const objectTitle = eventTitleFromIcs(deletedText);
        const entry = {
          type: 'event_deleted', actorId, calendarId: cal, calendarName,
          objectUid: name, ...(objectTitle ? { objectTitle } : {}),
        };
        for (const uid of recipients) {
          await notifications.push(uid, entry);
          await clearSharedViewPrefs(uid, { eventUids: [name] }).catch(() => {});
        }
      }
      return { deleted: true, ctag: nextCtag };
    });
  }

  /**
   * Patch calendar UI metadata. `type` is immutable (it decides the DAV
   * component set); unknown keys are ignored. `explicitUserId` exists for the
   * startup migration (rename the legacy "默认日历" to "我的日历").
   */
  async function updateCalendarMeta(calendarId, patch = {}, explicitUserId = null) {
    const cal = assertId('calendarId', calendarId);
    // 1.0.0 P1：只允许发起人改 meta 与共享设置；写档共享者也不行。
    const viewer = contextUserId(explicitUserId);
    const access = await resolveCalendarAccess(cal, explicitUserId);
    if (!access) return null;
    const decision = decideCalendar({ viewerId: viewer, access, action: ACTION.MANAGE });
    if (!decision.allowed) {
      throw Object.assign(new Error('只有日历发起人可以修改设置'), {
        code: 'calendar_forbidden',
        status: 403,
      });
    }
    const userId = access.ownerId;
    return enqueue(`${userId}/${cal}`, async () => {
      const meta = await readMeta(userId, cal);
      if (!meta) return null;
      if (patch.displayName !== undefined) meta.displayName = String(patch.displayName).trim().slice(0, 255) || meta.displayName;
      if (patch.color !== undefined) meta.color = String(patch.color).slice(0, 32);
      if (patch.description !== undefined) meta.description = String(patch.description).slice(0, 2000);
      if (patch.alarmsEnabled !== undefined) meta.alarmsEnabled = patch.alarmsEnabled !== false;
      if (patch.remindersEnabled !== undefined) meta.remindersEnabled = patch.remindersEnabled !== false;
      if (patch.visible !== undefined) meta.visible = patch.visible !== false;
      // 0.2.1：CalDAV 权限（'ro' 只读 / 'rw' 读写）。
      if (patch.davAccess !== undefined) {
        const next = ['ro', 'hidden'].includes(patch.davAccess) ? patch.davAccess : 'rw';
        // 0.8.47（任务书 §八）：系统日历必须对 CalDAV 可见（store 层再拦一次，
        // 避免绕过 REST 的调用把 tasks/default 写成 hidden）。
        if (next === 'hidden' && (cal === 'default' || cal === 'tasks')) {
          throw Object.assign(new Error('系统日历必须对 CalDAV 可见'), {
            code: 'system_calendar_must_visible',
            status: 400,
          });
        }
        meta.davAccess = next;
      }
      if (patch.order !== undefined && Number.isFinite(Number(patch.order))) meta.order = Number(patch.order);
      // 0.8.46：订阅字段（URL 创建后不允许改，只改间隔与同步状态）。
      if (patch.subscriptionUrl !== undefined) meta.subscriptionUrl = String(patch.subscriptionUrl || '');
      if (patch.syncIntervalMin !== undefined && SUBSCRIPTION_INTERVALS.includes(Number(patch.syncIntervalMin))) {
        meta.syncIntervalMin = Number(patch.syncIntervalMin);
      }
      if (patch.lastSyncAt !== undefined) meta.lastSyncAt = patch.lastSyncAt ? String(patch.lastSyncAt) : null;
      if (patch.lastSyncStatus !== undefined && ['never', 'ok', 'error'].includes(patch.lastSyncStatus)) {
        meta.lastSyncStatus = patch.lastSyncStatus;
      }
      if (patch.lastSyncError !== undefined) meta.lastSyncError = String(patch.lastSyncError || '').slice(0, 300);
      if (patch.lastSyncEtag !== undefined) meta.lastSyncEtag = String(patch.lastSyncEtag || '');
      if (patch.readOnly !== undefined) meta.readOnly = patch.readOnly === true;
      // 1.0.0 P1：共享名单（{uid, perm}），只由 shares.mjs 以发起人身份写。
      if (patch.shares !== undefined) meta.shares = normalizeShares(patch.shares);
      if (meta.subscriptionUrl) meta.readOnly = true;
      await saveMeta(userId, cal, meta);
      return meta;
    });
  }

  /**
   * 1.0.0 P1 审查 H2：在日历写队列里完成「读 meta → updater → 写 meta」，让共享
   * 名单的读改写是同一次排队操作。接受两个邀请、改权限与移除并发时，原先
   * 「先读整表再 updateCalendarMeta」会互相覆盖，最后只剩一个成员。
   *
   * `ownerUid` 必须是发起人：本函数不做权限判断，调用方（shares.mjs）已经用
   * `resolveCalendarAccess` 校验过 role === 'owner'。`updater(meta)` 返回新 meta
   * 表示写回；返回 undefined / null 表示不改（此时返回当前 meta）。
   */
  async function mutateCalendarMeta(calendarId, ownerUid, updater) {
    const cal = assertId('calendarId', calendarId);
    const userId = assertId('userId', ownerUid);
    return enqueue(`${userId}/${cal}`, async () => {
      const meta = await readMeta(userId, cal);
      if (!meta) return null;
      const next = typeof updater === 'function' ? await updater(meta) : undefined;
      if (!next) return meta;
      await saveMeta(userId, cal, next);
      return next;
    });
  }

  /* Per-user auxiliary JSON (settings + generic KV map live outside .ics files). */

  async function userDataPath(name) {
    const safe = assertId('dataName', name);
    const dir = path.join(userDir(contextUserId(null)), '.data');
    await fs.mkdir(dir, { recursive: true });
    return path.join(dir, `${safe}.json`);
  }

  async function readUserData(name) {
    try {
      return JSON.parse(await fs.readFile(await userDataPath(name), 'utf8'));
    } catch {
      return null;
    }
  }

  async function writeUserData(name, value) {
    const file = await userDataPath(name);
    await writeAtomic(file, JSON.stringify(value));
    return value;
  }

  async function deleteUserData(name) {
    try {
      await fs.unlink(await userDataPath(name));
      return true;
    } catch {
      return false;
    }
  }

  /** 读 root 下非点号目录（backup-service 同口径），作为已有账号的持久化 id。 */
  async function listStoredUserIds() {
    try {
      const entries = await fs.readdir(rootDir, { withFileTypes: true });
      return entries
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && ID_RE.test(entry.name))
        .map((entry) => entry.name);
    } catch {
      return [];
    }
  }

  /**
   * 邀请收件箱：`<root>/.invites/<toUserId>/<inviteId>.json`（shares.mjs 写入）。
   * 只用于清理；解析失败的文件也返回，调用方按自身条件跳过。
   */
  async function readInviteRecords() {
    const out = [];
    let dirs = [];
    try {
      dirs = await fs.readdir(invitesRootDir, { withFileTypes: true });
    } catch {
      return out;
    }
    for (const dir of dirs) {
      if (!dir.isDirectory() || !ID_RE.test(dir.name)) continue;
      let names = [];
      try {
        names = await fs.readdir(path.join(invitesRootDir, dir.name));
      } catch {
        continue;
      }
      for (const name of names) {
        if (!name.endsWith('.json')) continue;
        const file = path.join(invitesRootDir, dir.name, name);
        let data = null;
        try {
          data = await readJson(file);
        } catch {
          data = null;
        }
        out.push({ toUserId: dir.name, name, file, data });
      }
    }
    return out;
  }

  /** 删除满足条件的邀请文件，返回条数；单个失败不影响其它清理，永不抛错。 */
  async function removeInvitesWhere(predicate) {
    let removed = 0;
    for (const record of await readInviteRecords()) {
      try {
        if (!predicate(record)) continue;
        await fs.unlink(record.file);
        removed += 1;
      } catch {
        /* 单条失败继续 */
      }
    }
    return removed;
  }

/* ------------------------------------------------- 1.0.19 G11 shared ownership */

/** 逻辑行（折叠行先展开）：返回全部行的数组，保留原换行符。 */
function icsLogicalLines(text) {
  const src = String(text || '');
  const raw = src.split(/(?<=\n)/);
  const out = [];
  for (const line of raw) {
    if ((line.startsWith(' ') || line.startsWith('\t')) && out.length) out[out.length - 1] += line;
    else out.push(line);
  }
  return out;
}

/** 从一条 X-FNCAL-PARTICIPANT 行里取 UID 参数；没有则空串。 */
function participantUidOfLine(line) {
  const bare = String(line || '').replace(/\r?\n$/, '');
  if (!/^X-FNCAL-PARTICIPANT[:;]/i.test(bare)) return '';
  const unfolded = bare.replace(/\r?\n[ \t]/g, '');
  const m = /(?:^|;)\s*UID=("([^"]*)"|[^;:]*)/i.exec(unfolded);
  if (!m) return '';
  return m[2] !== undefined ? m[2] : String(m[1] || '').trim();
}

/** 去掉某个本地账号的全部参与者行（1.0.19 G11：账号被删自动移出参与者）。 */
function stripLocalParticipant(text, uid) {
  const lines = icsLogicalLines(text);
  let removed = 0;
  const kept = [];
  for (const line of lines) {
    if (participantUidOfLine(line) === uid) {
      removed += 1;
      continue;
    }
    kept.push(line);
  }
  return { text: kept.join(''), removed, changed: removed > 0 };
}

/** 1.0.19 G2/G3：一条本地账号参与者 ICS 行（值只做最小转义，与现有写出格式一致）。 */
function participantLineOf(uid, name, role, status) {
  const clean = (value) => String(value || '').replace(/[\r\n]+/g, ' ').trim();
  return `X-FNCAL-PARTICIPANT;UID="${clean(uid)}";ROLE=${role === 'read' ? 'read' : 'write'};STATUS=${status}:${clean(name || uid)}`;
}

/**
 * 1.0.19 G2/G3：共享日历下日程的参与者规范化（REST 与 CalDAV 写路径都经过 putObject）。
 * - 日历没有共享成员或文本不是 VEVENT：原样返回。
 * - 日历成员行锁定：STATUS=accepted，ROLE 跟随日历权限档；缺的成员行补在 END:VEVENT 前。
 * - 非成员本机账号参与者：抛 403 participant_not_member。
 * - 发起人行改为日历发起人，缺则补在 BEGIN:VEVENT 后。
 */
function applySharedCalendarMembers(text, ownerId, shares) {
  const source = String(text || '');
  const list = Array.isArray(shares) ? shares : [];
  if (!list.length || !/BEGIN:VEVENT/i.test(source)) return source;
  const members = new Map();
  for (const item of list) {
    if (!item || !item.uid) continue;
    members.set(item.uid, { name: String(item.name || item.uid), role: item.perm === 'read' ? 'read' : 'write' });
  }
  const lines = splitTransferIcsLines(source);
  const out = [];
  const present = new Set();
  let organizerName = '';
  let organizerUidSeen = false;
  for (const line of lines) {
    if (/^X-FNCAL-ORGANIZER-UID:/i.test(line)) {
      organizerUidSeen = true;
      out.push(`X-FNCAL-ORGANIZER-UID:${ownerId}`);
      continue;
    }
    const orgName = /^X-FNCAL-ORGANIZER-NAME:(.*)$/i.exec(line);
    if (orgName) {
      if (!organizerName) organizerName = orgName[1].trim();
      continue;
    }
    const info = participantInfoOfLine(line);
    if (info && info.uid) {
      if (info.uid === ownerId) {
        out.push(line);
      } else if (members.has(info.uid)) {
        const member = members.get(info.uid);
        present.add(info.uid);
        const name = info.name && info.name !== info.uid ? info.name : member.name;
        out.push(participantLineOf(info.uid, name, member.role, 'accepted'));
      } else {
        throw Object.assign(new Error('共享日历的参与者只能是日历成员'), {
          status: 403, code: 'participant_not_member', userId: info.uid,
        });
      }
      continue;
    }
    out.push(line);
  }
  let beginIdx = out.findIndex((line) => /^BEGIN:VEVENT/i.test(line));
  if (beginIdx < 0) return source;
  beginIdx += 1;
  const organizerLines = [];
  if (!organizerUidSeen) organizerLines.push(`X-FNCAL-ORGANIZER-UID:${ownerId}`);
  if (organizerName) organizerLines.push(`X-FNCAL-ORGANIZER-NAME:${organizerName}`);
  if (organizerLines.length) out.splice(beginIdx, 0, ...organizerLines);
  const missing = [];
  for (const [uid, member] of members) {
    if (uid === ownerId || present.has(uid)) continue;
    missing.push(participantLineOf(uid, member.name, member.role, 'accepted'));
  }
  if (missing.length) {
    const endIdx = out.findIndex((line) => /^END:VEVENT/i.test(line));
    if (endIdx < 0) out.push(...missing);
    else out.splice(endIdx, 0, ...missing);
  }
  return joinTransferIcsLines(out, source);
}

/** 1.0.19 G2：新成员接受共享日历邀请后，补进该日历全部已有日程的锁定参与者。 */
async function syncCalendarMemberParticipants(calendarId, ownerUid) {
  const cal = assertId('calendarId', calendarId);
  const owner = assertId('userId', ownerUid);
  const meta = await readMeta(owner, cal);
  const shares = normalizeShares(meta.shares);
  if (!shares.length) return { updated: [] };
  const objects = await listObjects(owner, cal);
  const updated = [];
  for (const obj of objects) {
    if (!/BEGIN:VEVENT/i.test(obj.content)) continue;
    let next;
    try {
      next = applySharedCalendarMembers(obj.content, owner, shares);
    } catch {
      continue;
    }
    if (next === obj.content) continue;
    await putObject(owner, cal, obj.uid, next);
    updated.push(obj.uid);
  }
  return { updated };
}

/** 1.0.19 G2/G13：成员退出或被移除后，从该日历全部日程摘除其参与者行。 */
async function removeCalendarMemberParticipants(calendarId, ownerUid, memberUid) {
  const cal = assertId('calendarId', calendarId);
  const owner = assertId('userId', ownerUid);
  const member = assertId('userId', memberUid);
  const objects = await listObjects(owner, cal);
  const eventUids = [];
  for (const obj of objects) {
    if (!/BEGIN:VEVENT/i.test(obj.content)) continue;
    const stripped = stripLocalParticipant(obj.content, member);
    if (!stripped.changed) continue;
    await putObject(owner, cal, obj.uid, stripped.text);
    eventUids.push(obj.uid);
  }
  return { eventUids };
}

/** 1.0.19 G13：在其他用户的个人日历里找一条「发起人是他、参与人含 caller」的日程。 */
async function findSharedEventForParticipant(callerUid, objectUid) {
  const entries = await fs.readdir(rootDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || !ID_RE.test(entry.name) || entry.name === callerUid) continue;
    const ownerId = entry.name;
    const calendars = await listCalendars(ownerId).catch(() => []);
    for (const calendarId of calendars) {
      const text = await fs.readFile(path.join(objectsDir(ownerId, calendarId), `${objectUid}.ics`), 'utf8').catch(() => null);
      if (text === null) continue;
      if (eventOrganizerUidOfText(text) !== ownerId) continue;
      const mine = splitTransferIcsLines(text).some((line) => {
        const info = participantInfoOfLine(line);
        return info && info.uid === callerUid;
      });
      if (!mine) continue;
      const meta = await readJson(metaPath(ownerId, calendarId)).catch(() => null);
      const shares = normalizeShares(meta && meta.shares);
      return {
        ownerId,
        calendarId,
        text,
        sharedCalendar: shares.length > 0,
        calendarName: (meta && (meta.displayName || meta.name)) || calendarId,
      };
    }
  }
  return null;
}

/**
 * 1.0.19 G13/H6：共享日程参与人主动退出（mode='leave'）或待确认受邀人拒绝（mode='decline'）。
 * 拒绝后该行保留为灰色纯文字名（无 UID）；最后一名其他本地账号参与者离开后自动降为个人日程。
 */
async function changeSharedEventParticipant(callerUid, objectUid, mode) {
  const caller = assertId('userId', callerUid);
  const uid = assertUid(objectUid);
  const action = mode === 'decline' ? 'decline' : 'leave';
  const found = await findSharedEventForParticipant(caller, uid);
  if (!found) {
    throw Object.assign(new Error('该日程不存在，或你不是参与人'), { status: 404, code: 'participant_not_found' });
  }
  if (found.sharedCalendar) {
    throw Object.assign(new Error('共享日历下的日程参与者由日历成员决定，请退出共享日历'), {
      status: 409, code: 'calendar_shared_event',
    });
  }
  const lines = splitTransferIcsLines(found.text);
  const mine = [];
  for (const line of lines) {
    const info = participantInfoOfLine(line);
    if (info && info.uid === caller) mine.push(info);
  }
  if (!mine.length) {
    throw Object.assign(new Error('该日程不存在，或你不是参与人'), { status: 404, code: 'participant_not_found' });
  }
  if (action === 'decline' && !mine.some((info) => info.status === 'needs-action' || info.status === 'tentative')) {
    throw Object.assign(new Error('已接受的参与人请选择退出'), { status: 409, code: 'participant_not_pending' });
  }
  const out = [];
  let replaced = false;
  for (const line of lines) {
    const info = participantInfoOfLine(line);
    if (info && info.uid === caller) {
      if (action === 'decline' && !replaced) {
        // 拒绝后保留灰色纯文字名：去掉 UID 参数，值沿用已转义的显示名。
        out.push(`X-FNCAL-PARTICIPANT:${info.name}`);
        replaced = true;
      }
      continue;
    }
    out.push(line);
  }
  const remaining = out.some((line) => {
    const info = participantInfoOfLine(line);
    return info && info.uid && info.uid !== found.ownerId;
  });
  const finalLines = remaining
    ? out
    : out.filter((line) => !/^X-FNCAL-ORGANIZER-(UID|NAME):/i.test(line));
  await putObject(found.ownerId, found.calendarId, uid, joinTransferIcsLines(finalLines, found.text));
  await clearSharedViewPrefs(caller, { eventUids: [uid] }).catch(() => {});
  return {
    ok: true,
    [action === 'decline' ? 'declined' : 'left']: true,
    downgraded: !remaining,
    ownerId: found.ownerId,
    calendarId: found.calendarId,
    calendarName: found.calendarName,
  };
}

/** 共享日程识别：有本地发起人，且有其他本地账号参与人（不含纯文字人名）。 */
function sharedEventInfo(ownerId, content) {
  const lines = icsLogicalLines(content);
  let organizerUid = '';
  const participants = [];
  for (const line of lines) {
    const bare = String(line).replace(/\r?\n$/, '');
    if (/^X-FNCAL-ORGANIZER-UID:/i.test(bare)) {
      organizerUid = bare.replace(/^X-FNCAL-ORGANIZER-UID:/i, '').trim();
    } else {
      const uid = participantUidOfLine(line);
      if (uid) participants.push(uid);
    }
  }
  if (!organizerUid || organizerUid !== ownerId) return null;
  const others = participants.filter((uid) => uid && uid !== ownerId);
  if (!others.length) return null;
  return { organizerUid, participants: others.length };
}

/**
 * 1.0.19 G11：列出该用户名下「主持的共享对象」——共享日历（shares 非空）与
 * 共享日程（本地发起人是他、且有其他本地账号参与人）。给删除账号的守卫用。
 */
async function ownedSharedObjects(userIdExplicit) {
  const userId = assertId('userId', userIdExplicit);
  const calendars = [];
  const events = [];
  let calendarIds = [];
  try {
    calendarIds = await listCalendars(userId);
  } catch {
    calendarIds = [];
  }
  for (const calendarId of calendarIds) {
    let meta = null;
    try {
      meta = await readMeta(userId, calendarId);
    } catch {
      meta = null;
    }
    if (meta) {
      const shares = normalizeShares(meta.shares);
      if (shares.length) {
        calendars.push({ id: calendarId, displayName: String(meta.displayName || meta.name || calendarId), members: shares.length });
      }
    }
    let objects = [];
    try {
      objects = await listObjects(userId, calendarId);
    } catch {
      objects = [];
    }
    for (const object of objects) {
      const info = sharedEventInfo(userId, object.content);
      if (info) events.push({ calendarId, uid: object.uid, participants: info.participants });
    }
  }
  return { calendars, events, count: calendars.length + events.length };
}

/**
 * 0.2.9：删除账号时清掉该用户全部数据（日历目录含 events/tasks/settings 与 KV），
   * 以及 `.trash` 里该用户的回收站。不可恢复。
   *
   * 1.0.0 P1（必修 1）：删除前先清共享引用——别人的 `meta.shares` 里摘掉该 uid，
   * 删他的邀请收件箱，删他发出、仍在别人收件箱里的邀请。清理失败不让账号删除抛错。
   *
   * 规则（用户 2026-12-05，需求与设计 §4.4）：删除账号时，其他用户数据里指向该账号的
   * 用户引用一律降级——日历成员表摘掉（本函数 ①）、待接受邀请删除（②③）、
   * AI/CalDAV 授权失效（随账号删除）。P1 的日程只有 `guests`（外部来宾），没有
   * `participants` 字段，所以这里不需要处理「@胶囊降为纯文字人名」；P2 新增
   * `participants` 后，必须在本函数同一入口补做降级，不要另开清理路径。
   */
  async function deleteUser(userIdExplicit) {
  const userId = assertId('userId', userIdExplicit);
  let calendarsUpdated = 0;
  let invitesRemoved = 0;
  let participantsUpdated = 0;
  // 1.0.19 阶段 4（G11）：删除前收集通知对象——
  // ① 该账号作为成员的共享日历（通知发起人 member_account_deleted）
  // ② 该账号作为发起人的日历及其成员（通知成员 share_owner_account_deleted，并清成员本地视图偏好）
  // ③ 该账号发出、仍在别人收件箱里的待接受邀请（通知被邀请人 invite_revoked）。
  const memberSide = [];
  const ownerSide = [];
  const pendingInvitees = [];
  try {
    for (const ownerId of await listStoredUserIds()) {
      if (ownerId === userId) continue;
      let calendarIds = [];
      try {
        calendarIds = await listCalendars(ownerId);
      } catch {
        calendarIds = [];
      }
      for (const calendarId of calendarIds) {
        const meta = await readMeta(ownerId, calendarId).catch(() => null);
        if (meta && normalizeShares(meta.shares).some((item) => item.uid === userId)) {
          memberSide.push({ ownerId, calendarId, calendarName: calendarTitleFromMeta(meta, calendarId) });
        }
      }
    }
    let ownCalendars = [];
    try {
      ownCalendars = await listCalendars(userId);
    } catch {
      ownCalendars = [];
    }
    for (const calendarId of ownCalendars) {
      const meta = await readMeta(userId, calendarId).catch(() => null);
      if (!meta) continue;
      ownerSide.push({
        calendarId,
        calendarName: calendarTitleFromMeta(meta, calendarId),
        memberIds: normalizeShares(meta.shares).map((item) => item.uid).filter((uid) => uid !== userId),
      });
    }
    for (const record of await readInviteRecords()) {
      if (record.toUserId === userId || !record.data || record.data.fromUserId !== userId) continue;
      pendingInvitees.push({ toUserId: record.toUserId, calendarName: record.data.calendarName || '' });
    }
  } catch {
    /* 通知信息收集失败不阻断账号删除 */
  }
    try {
      // ① 所有日历的 shares 里摘掉该 uid（只在确有命中时写盘）。
      for (const ownerId of await listStoredUserIds()) {
        if (ownerId === userId) continue;
        let calendarIds = [];
        try {
          // listCalendars 返回日历 id 字符串（不是 meta 对象）。
          calendarIds = await listCalendars(ownerId);
        } catch {
          calendarIds = [];
        }
        for (const calendarId of calendarIds) {
          try {
            let changed = false;
            await mutateCalendarMeta(calendarId, ownerId, (meta) => {
              const shares = normalizeShares(meta.shares);
              const next = shares.filter((item) => item.uid !== userId);
              if (next.length === shares.length) return undefined;
              changed = true;
              return { ...meta, shares: next };
            });
            if (changed) calendarsUpdated += 1;
          } catch {
            /* 单个日历失败继续：账号删除不能被共享清理挡住 */
          }
        }
      }
    // ④ 1.0.19 G11：别人的共享日程里，把该账号的本地参与者行摘掉（成员表已在
    // ① 清掉；锁定日程参与者也必须移出，否则参与者列表留下已删除账号）。
    for (const ownerId of await listStoredUserIds()) {
      if (ownerId === userId) continue;
      let calendarIds = [];
      try {
        calendarIds = await listCalendars(ownerId);
      } catch {
        calendarIds = [];
      }
      for (const calendarId of calendarIds) {
        let objects = [];
        try {
          objects = await listObjects(ownerId, calendarId);
        } catch {
          objects = [];
        }
        for (const object of objects) {
          if (!stripLocalParticipant(object.content, userId).changed) continue;
          try {
            await enqueue(`${ownerId}/${calendarId}`, async () => {
              const full = path.join(objectsDir(ownerId, calendarId), `${object.uid}.ics`);
              const current = await fs.readFile(full, 'utf8').catch(() => null);
              if (current === null) return;
              const next = stripLocalParticipant(current, userId);
              if (!next.changed) return;
              const meta = await readMeta(ownerId, calendarId);
              const state = await readState(ownerId, calendarId);
              await writeAtomic(full, next.text);
              const nextCtag = Number(meta.ctag || 0) + 1;
              meta.ctag = nextCtag;
              state.ctags[object.uid] = nextCtag;
              await saveState(ownerId, calendarId, state);
              await saveMeta(ownerId, calendarId, meta);
              participantsUpdated += 1;
            });
          } catch {
            /* 单个日程失败继续：账号删除不能被参与者清理挡住 */
          }
        }
      }
    }
    // ② 该 uid 的邀请收件箱整目录删掉。
      await fs.rm(path.join(invitesRootDir, userId), { recursive: true, force: true });
      // ③ 他发出、仍在别人收件箱里的邀请：他名下的日历已随目录删除，接受也只会 404。
      invitesRemoved = await removeInvitesWhere(
        (record) => record.toUserId !== userId && record.data && record.data.fromUserId === userId,
      );
    } catch {
      /* 清理整体失败也要继续删账号 */
    }
    await fs.rm(userDir(userId), { recursive: true, force: true });
    await fs.rm(trashDir(userId), { recursive: true, force: true });
    // 1.0.19 G7：账号删除 → 其发出与收到的待处理交接一并失效。
    await invalidateShareTransfersForUser(userId);
    // 1.0.19 阶段 4（G11）：账号删除后的成员/发起人/被邀请人通知。
    for (const item of memberSide) {
      await notifications.push(item.ownerId, {
        type: 'member_account_deleted', actorId: userId, calendarId: item.calendarId, calendarName: item.calendarName,
      });
    }
    for (const item of ownerSide) {
      const entry = {
        type: 'share_owner_account_deleted', actorId: userId, calendarId: item.calendarId, calendarName: item.calendarName,
      };
      for (const uid of item.memberIds) {
        await notifications.push(uid, entry);
        await clearSharedViewPrefs(uid, { calendarId: item.calendarId }).catch(() => {});
      }
    }
    for (const item of pendingInvitees) {
      await notifications.push(item.toUserId, {
        type: 'invite_revoked', actorId: userId, calendarName: item.calendarName,
      });
    }
    // 被删账号自己的通知文件一并删除（账号数据清理的一部分）。
    await fs.rm(path.join(rootDir, '.notifications', `${userId}.json`), { force: true }).catch(() => {});
    logEvent('user-share-cleanup', { userId, calendarsUpdated, invitesRemoved, participantsUpdated });
    logEvent('user-data-deleted', { userId });
    return true;
  }

  async function ctag(userIdExplicit, calendarArg) {
    const calendarId = calendarArg === undefined ? userIdExplicit : calendarArg;
    const explicitUser = calendarArg === undefined ? null : userIdExplicit;
    const cal = assertId('calendarId', calendarId);
    // 1.0.27：共享成员读共享日历的 ctag/syncToken 必须走发起人目录。
    const access = await resolveCalendarAccess(cal, explicitUser);
    if (!access) return 0;
    const meta = await readMeta(access.ownerId, cal);
    return meta ? Number(meta.ctag || 0) : 0;
  }

  const tokenFor = (calendarId, ctagValue) => `urn:uuid:${calendarId}:${ctagValue}`;

  async function syncToken(userIdExplicit, calendarArg) {
    const calendarId = calendarArg === undefined ? userIdExplicit : calendarArg;
    const explicitUser = calendarArg === undefined ? null : userIdExplicit;
    const userId = contextUserId(explicitUser);
    const cal = assertId('calendarId', calendarId);
    return tokenFor(cal, await ctag(userId, cal));
  }

  /**
   * Changes since `token` (RFC 6578 semantics for this store).
   * @returns {{error:'invalid'|'expired'}|{token:string, changes:Array<object>}}
   */
  async function changesSince(userIdExplicit, calendarArg, tokenArg) {
    const three = tokenArg !== undefined;
    const calendarId = three ? calendarArg : userIdExplicit;
    const token = three ? tokenArg : calendarArg;
    const cal = assertId('calendarId', calendarId);
    // 1.0.27：共享成员在非影子集合路径同步，用发起人目录读 meta/state/tombstones 与对象。
    const access = await resolveCalendarAccess(cal, three ? userIdExplicit : null);
    if (!access) return { error: 'invalid' };
    const userId = access.ownerId;
    const meta = await readMeta(userId, cal);
    if (!meta) return { error: 'invalid' };

    const raw = String(token || '').trim();
    if (!raw) {
      const objects = await listObjects(userId, cal);
      return {
        token: tokenFor(cal, meta.ctag),
        changes: objects.map((o) => ({ uid: o.uid, deleted: false, etag: o.etag })),
      };
    }

    const match = SYNC_TOKEN_RE.exec(raw);
    if (!match) return { error: 'invalid' };
    if (match[1] !== cal) return { error: 'invalid' };
    const since = Number(match[2]);
    if (!Number.isFinite(since) || since > Number(meta.ctag)) return { error: 'invalid' };

    const state = await readState(userId, cal);
    if (since < Number(state.tombstoneFloor || 0)) return { error: 'expired' };

    const changes = [];
    const deleted = new Set();
    for (const tombstone of meta.tombstones) {
      if (Number(tombstone.ctag) <= since) continue;
      deleted.add(tombstone.uid);
      changes.push({ uid: tombstone.uid, deleted: true });
    }
    for (const object of await listObjects(userId, cal)) {
      if (deleted.has(object.uid)) continue;
      if (Number(state.ctags[object.uid] || 0) <= since) continue;
      changes.push({ uid: object.uid, deleted: false, etag: object.etag });
    }
    return { token: tokenFor(cal, meta.ctag), changes };
  }

  /* Compatibility names used by the DAV handler (context-bound call shape). */
  const listEvents = (calendarId) => listObjects(calendarId);
  const getEvent = (calendarId, file) => getObject(calendarId, file);
  const putEvent = (calendarId, file, content) => putObject(calendarId, file, content);
  const deleteEvent = (calendarId, file) => deleteObject(calendarId, file);

  /**
   * 0.2.10（批 1 诊断）：暴露存储真实路径，供 `--diagnose` / 诊断包与运维对照
   * 「DAV collection href ↔ 磁盘目录」。只返回路径，不读内容。
   */
  function userPaths(userIdExplicit) {
    const userId = contextUserId(userIdExplicit);
    return {
      root: rootDir,
      userDir: userDir(userId),
      trashDir: trashDir(userId),
    };
  }

  function calendarPaths(userIdExplicit, calendarArg) {
    const three = calendarArg !== undefined;
    const userId = contextUserId(three ? userIdExplicit : null);
    const cal = assertId('calendarId', three ? calendarArg : userIdExplicit);
    return {
      root: rootDir,
      userDir: userDir(userId),
      calendarDir: calendarDir(userId, cal),
      objectsDir: objectsDir(userId, cal),
      metaPath: metaPath(userId, cal),
      statePath: statePath(userId, cal),
    };
  }

  /* ------------------------------------------------------------------ *
   * 1.0.19 阶段 3 G7/G8：发起人交接（共享日历整本 / 共享日程单个系列）
   * 记录放 `<root>/.transfers/<toUserId>/<transferId>.json`，
   * 迁移日志放 `<root>/.transfers/journal-<transferId>.json`。
   * ------------------------------------------------------------------ */
  const transfersRootDir = path.join(rootDir, '.transfers');
  const TRANSFER_ID_RE = /^tr-[a-f0-9]{16,64}$/;
  const TRANSFER_KINDS = new Set(['calendar', 'event']);
  const TRANSFER_SYSTEM_CALENDARS = new Set(['default', 'tasks']);

  function transferError(code, status, message, extra = {}) {
    return Object.assign(new Error(message), { code, status, ...extra });
  }

  function transferFailPoint(step) {
    const wanted = String(process.env.FNCAL_TRANSFER_FAIL_AT || '').trim();
    if (wanted && wanted === step) throw transferError('transfer_injected_failure', 500, `交接在步骤 ${step} 失败`);
  }

  const transferFileOf = (toUserId, id) => path.join(transfersRootDir, assertId('userId', toUserId), `${id}.json`);
  const journalPathOf = (id) => path.join(transfersRootDir, `journal-${id}.json`);

  async function readShareTransferRecords() {
    const out = [];
    let entries = [];
    try {
      entries = await fs.readdir(transfersRootDir, { withFileTypes: true });
    } catch {
      return out;
    }
    for (const dir of entries) {
      if (!dir.isDirectory() || !ID_RE.test(dir.name)) continue;
      let names = [];
      try {
        names = await fs.readdir(path.join(transfersRootDir, dir.name));
      } catch {
        continue;
      }
      for (const name of names) {
        if (!name.endsWith('.json')) continue;
        const id = name.slice(0, -5);
        if (!TRANSFER_ID_RE.test(id)) continue;
        const data = await readJson(path.join(transfersRootDir, dir.name, name)).catch(() => null);
        if (!data || data.id !== id || !TRANSFER_KINDS.has(data.kind)) continue;
        out.push({ ...data, toUserId: data.toUserId || dir.name });
      }
    }
    out.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    return out;
  }

  async function deleteTransferRecord(record) {
    if (!record) return false;
    try {
      await fs.unlink(transferFileOf(record.toUserId, record.id));
      return true;
    } catch {
      return false;
    }
  }

  async function getShareTransfer(id) {
    if (!TRANSFER_ID_RE.test(String(id || ''))) return null;
    const records = await readShareTransferRecords();
    return records.find((r) => r.id === id) || null;
  }

  /** Windows 上目录 rename 偶尔被杀软/索引占用报 EPERM/EBUSY，重试几次再放弃。 */
  async function renameDirWithRetry(src, dst) {
    let lastErr = null;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        await fs.rename(src, dst);
        return;
      } catch (err) {
        lastErr = err;
        if (!err || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err;
        await new Promise((resolve) => setTimeout(resolve, 40 * (attempt + 1)));
      }
    }
    throw lastErr;
  }

  function splitTransferIcsLines(text) {
    // 1.0.19 G8：ICS 长行会被 75 字节折行（续行以空格/TAB 开头）。参与者行含
    // UUID 与中文名必然折行，必须先展开再判断，否则读不到 UID/STATUS。
    const raw = String(text || '').split(/\r?\n/);
    const out = [];
    for (const line of raw) {
      if (out.length > 0 && /^[ \t]/.test(line)) out[out.length - 1] += line.slice(1);
      else out.push(line);
    }
    return out;
  }

  function foldTransferIcsLine(line) {
    const bytes = Buffer.from(String(line), 'utf8');
    if (bytes.length <= 75) return [String(line)];
    const out = [];
    let start = 0;
    let limit = 75;
    while (start < bytes.length) {
      let end = Math.min(bytes.length, start + limit);
      // 不在 UTF-8 多字节字符中间切开
      while (end < bytes.length && end > start && (bytes[end] & 0xc0) === 0x80) end -= 1;
      out.push((start === 0 ? '' : ' ') + bytes.subarray(start, end).toString('utf8'));
      start = end;
      limit = 74;
    }
    return out;
  }

  function joinTransferIcsLines(lines, sample) {
    const sep = String(sample || '').includes('\r\n') ? '\r\n' : '\n';
    return lines.flatMap((line) => foldTransferIcsLine(line)).join(sep);
  }

  function participantInfoOfLine(line) {
    if (!/^X-FNCAL-PARTICIPANT[;:]/i.test(line)) return null;
    const colon = line.indexOf(':');
    if (colon < 0) return null;
    const head = line.slice(0, colon);
    const name = line.slice(colon + 1).trim();
    const params = {};
    for (const part of head.split(';').slice(1)) {
      const eq = part.indexOf('=');
      if (eq < 0) continue;
      params[part.slice(0, eq).trim().toUpperCase()] = part.slice(eq + 1).trim().replace(/^"|"$/g, '');
    }
    return { name, uid: params.UID || '', role: params.ROLE || 'read', status: params.STATUS || 'needs-action' };
  }

  function eventAcceptedParticipant(text, uid) {
    for (const line of splitTransferIcsLines(text)) {
      const info = participantInfoOfLine(line);
      if (info && info.uid === uid && info.status === 'accepted') return info;
    }
    return null;
  }

  function eventOrganizerUidOfText(text) {
    for (const line of splitTransferIcsLines(text)) {
      const match = /^X-FNCAL-ORGANIZER-UID:(.*)$/i.exec(line);
      if (match) return match[1].trim();
    }
    return '';
  }

  function rewriteEventForTransfer(text, { fromUid, toUid, fromName, toName }) {
    const lines = splitTransferIcsLines(text);
    const kept = [];
    let oldParticipantName = '';
    for (const line of lines) {
      if (/^X-FNCAL-ORGANIZER-UID:/i.test(line) || /^X-FNCAL-ORGANIZER-NAME:/i.test(line)) continue;
      const info = participantInfoOfLine(line);
      if (info) {
        if (info.uid === toUid) continue;
        if (info.uid === fromUid) {
          oldParticipantName = oldParticipantName || info.name;
          continue;
        }
      }
      kept.push(line);
    }
    const clean = (value) => String(value || '').replace(/[\r\n]/g, ' ');
    let beginIdx = kept.findIndex((line) => /^BEGIN:VEVENT/i.test(line));
    beginIdx = beginIdx < 0 ? 0 : beginIdx + 1;
    kept.splice(beginIdx, 0,
      `X-FNCAL-ORGANIZER-UID:${clean(toUid)}`,
      `X-FNCAL-ORGANIZER-NAME:${clean(toName || toUid)}`);
    const participantLine = `X-FNCAL-PARTICIPANT;UID="${clean(fromUid)}";ROLE=write;STATUS=accepted:${clean(fromName || oldParticipantName || fromUid)}`;
    const endIdx = kept.findIndex((line) => /^END:VEVENT/i.test(line));
    if (endIdx < 0) kept.push(participantLine);
    else kept.splice(endIdx, 0, participantLine);
    return joinTransferIcsLines(kept, text);
  }

  async function reassignInvites(fromUserId, toUserId, calendarId, newOwnerName = '') {
    for (const record of await readInviteRecords()) {
      const data = record.data;
      if (!data || data.fromUserId !== fromUserId || data.calendarId !== calendarId) continue;
      const next = { ...data, fromUserId: toUserId };
      if (newOwnerName) next.fromName = newOwnerName;
      await writeAtomic(record.file, JSON.stringify(next, null, 2));
    }
  }

  function transferAttachmentDirName(uid) {
    const key = String(uid || '');
    const at = key.indexOf('::');
    return at < 0 ? key : `${key.slice(0, at)}-${key.slice(at + 2)}`;
  }

  async function copyTransferTree(src, dest) {
    await fs.mkdir(dest, { recursive: true });
    const entries = await fs.readdir(src, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const from = path.join(src, entry.name);
      const to = path.join(dest, entry.name);
      if (entry.isDirectory()) await copyTransferTree(from, to);
      else if (entry.isFile()) await fs.copyFile(from, to);
    }
  }

  async function copyBlobsIntoUser(userId, dir) {
    const blobRoot = path.join(userDir(userId), '.data', 'blobs');
    const walk = async (current) => {
      const entries = await fs.readdir(current, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
          continue;
        }
        if (!entry.isFile()) continue;
        const bytes = await fs.readFile(full).catch(() => null);
        if (!bytes) continue;
        const sha = createHash('sha256').update(bytes).digest('hex');
        const target = path.join(blobRoot, sha.slice(0, 2), sha);
        const exists = await fs.stat(target).then(() => true).catch(() => false);
        if (exists) continue;
        await fs.mkdir(path.dirname(target), { recursive: true });
        await writeAtomic(target, bytes);
      }
    };
    await walk(dir);
  }

  async function removePendingTransfersWhere(predicate) {
    const records = await readShareTransferRecords();
    let removed = 0;
    for (const record of records) {
      if (record.status !== 'pending') continue;
      if (!predicate(record)) continue;
      if (await deleteTransferRecord(record)) removed += 1;
    }
    return removed;
  }

  async function invalidateShareTransfers(filter = {}) {
    return removePendingTransfersWhere((record) => {
      if (filter.kind && record.kind !== filter.kind) return false;
      if (filter.calendarId && record.calendarId !== filter.calendarId) return false;
      if (filter.uid !== undefined && String(record.uid || '') !== String(filter.uid || '')) return false;
      if (filter.fromUserId && record.fromUserId !== filter.fromUserId) return false;
      if (filter.toUserId && record.toUserId !== filter.toUserId) return false;
      return true;
    });
  }

  async function invalidateShareTransfersForUser(userId) {
    return removePendingTransfersWhere((record) => record.fromUserId === userId || record.toUserId === userId);
  }

  async function createShareTransfer({ kind, calendarId, uid = '', fromUserId, toUserId }) {
    if (!TRANSFER_KINDS.has(kind)) throw transferError('invalid_request', 400, '请求内容不合法');
    const cal = assertId('calendarId', calendarId);
    const uidText = kind === 'event' ? String(assertUid(uid)) : '';
    const from = assertId('userId', fromUserId);
    const to = assertId('userId', toUserId);
    if (from === to) throw transferError('invalid_user', 400, '不能交接给自己');
    return enqueue(`${from}/${cal}`, async () => {
      const meta = await readMeta(from, cal);
      if (!meta) throw transferError('calendar_not_found', 404, '日历不存在');
      if (kind === 'calendar') {
        if (TRANSFER_SYSTEM_CALENDARS.has(cal)) throw transferError('calendar_not_transferable', 400, '系统日历不支持交接');
        if (meta.subscriptionUrl || meta.type === 'vtodo' || meta.readOnly === true) {
          throw transferError('calendar_not_shareable', 400, '该日历不支持交接');
        }
        const shares = Array.isArray(meta.shares) ? meta.shares : [];
        if (!shares.some((item) => item && item.uid === to)) {
          throw transferError('receiver_not_member', 409, '只能交接给已加入该日历的成员');
        }
      } else {
        const text = await fs.readFile(path.join(objectsDir(from, cal), `${uidText}.ics`), 'utf8').catch(() => null);
        if (text === null) throw transferError('event_not_found', 404, '日程不存在');
        if (eventOrganizerUidOfText(text) !== from) throw transferError('calendar_forbidden', 403, '只有发起人可以交接该日程');
        if (!eventAcceptedParticipant(text, to)) {
          throw transferError('receiver_not_participant', 409, '只能交接给已接受的日程参与人');
        }
      }
      const pending = (await readShareTransferRecords()).find((record) => record.status === 'pending'
        && record.kind === kind && record.calendarId === cal && String(record.uid || '') === uidText);
      if (pending) throw transferError('transfer_exists', 409, '该对象已有待处理的交接请求');
      const record = {
        id: `tr-${randomUUID().replace(/-/g, '').slice(0, 24)}`,
        kind,
        calendarId: cal,
        uid: uidText,
        fromUserId: from,
        toUserId: to,
        createdAt: new Date().toISOString(),
        status: 'pending',
      };
      await fs.mkdir(path.join(transfersRootDir, to), { recursive: true });
      await writeAtomic(transferFileOf(to, record.id), JSON.stringify(record, null, 2));
      logEvent('share-transfer-created', {
        transferId: record.id, kind, calendarId: cal, uid: uidText, fromUserId: from, toUserId: to,
      });
      return record;
    });
  }

  async function withdrawShareTransfer(id, caller, options = {}) {
    const record = await getShareTransfer(id);
    if (!record || record.status !== 'pending') throw transferError('transfer_not_found', 404, '交接请求不存在或已失效');
    if (record.fromUserId !== caller) throw transferError('forbidden', 403, '只有发起人可以撤回交接请求');
    return enqueue(`${record.fromUserId}/${record.calendarId}`, async () => {
      const fresh = await getShareTransfer(id);
      if (!fresh || fresh.status !== 'pending') throw transferError('transfer_not_found', 404, '交接请求不存在或已失效');
      await deleteTransferRecord(fresh);
      await notifications.push(fresh.toUserId, {
        type: 'transfer_withdrawn', actorId: caller, transferId: id, calendarId: fresh.calendarId,
        ...(options.actorName ? { actorName: options.actorName } : {}),
      });
      logEvent('share-transfer-withdrawn', { transferId: id, calendarId: fresh.calendarId, uid: fresh.uid || '' });
      return { ok: true, withdrawn: true, transferId: id };
    });
  }

  async function declineShareTransfer(id, caller, options = {}) {
    const record = await getShareTransfer(id);
    if (!record || record.status !== 'pending') throw transferError('transfer_not_found', 404, '交接请求不存在或已失效');
    if (record.toUserId !== caller) throw transferError('forbidden', 403, '只有被交接人可以处理该请求');
    return enqueue(`${record.fromUserId}/${record.calendarId}`, async () => {
      const fresh = await getShareTransfer(id);
      if (!fresh || fresh.status !== 'pending') throw transferError('transfer_not_found', 404, '交接请求不存在或已失效');
      await deleteTransferRecord(fresh);
      await notifications.push(fresh.fromUserId, {
        type: 'transfer_declined', actorId: caller, transferId: id, calendarId: fresh.calendarId,
        ...(options.actorName ? { actorName: options.actorName } : {}),
      });
      logEvent('share-transfer-declined', { transferId: id, calendarId: fresh.calendarId, uid: fresh.uid || '' });
      return { ok: true, declined: true, transferId: id };
    });
  }

  async function listShareTransfers(userId, role = 'receiver') {
    const me = assertId('userId', userId);
    const records = await readShareTransferRecords();
    return role === 'sender'
      ? records.filter((record) => record.fromUserId === me)
      : records.filter((record) => record.toUserId === me);
  }

  async function acceptShareTransfer(id, caller, options = {}) {
    const record = await getShareTransfer(id);
    if (!record || record.status !== 'pending') throw transferError('transfer_not_found', 404, '交接请求不存在或已失效');
    if (record.toUserId !== caller) throw transferError('forbidden', 403, '只有被交接人可以处理该请求');
    return enqueue(`${record.fromUserId}/${record.calendarId}`, async () => {
      const fresh = await readJson(transferFileOf(record.toUserId, id)).catch(() => null);
      if (!fresh || fresh.status !== 'pending') throw transferError('transfer_not_found', 404, '交接请求不存在或已失效');
      return fresh.kind === 'calendar'
        ? acceptCalendarTransfer(fresh, options)
        : acceptEventTransfer(fresh, options);
    });
  }

  async function rollbackCalendarTransfer(record, journal, originalMeta) {
    const { fromUserId, toUserId, calendarId } = record;
    const fromDir = calendarDir(fromUserId, calendarId);
    const toDir = calendarDir(toUserId, calendarId);
    const fromExists = await fs.stat(fromDir).then((s) => s.isDirectory()).catch(() => false);
    const toExists = await fs.stat(toDir).then((s) => s.isDirectory()).catch(() => false);
    try {
      if (!fromExists && toExists) {
        await renameDirWithRetry(toDir, fromDir);
        // 1.0.19 G7：rename 后把原始 meta 写回原目录，清掉迁移中途可能写入的
        // 新发起人 / 旧发起人 → write 成员表，保证回滚前后成员不变。
        if (originalMeta) await saveMeta(fromUserId, calendarId, normalizeCalendarMeta(originalMeta, calendarId));
      }
      await fs.unlink(journalPathOf(record.id)).catch(() => {});
      await deleteTransferRecord(record);
      invalidateShares(calendarId);
      logEvent('share-transfer-rolled-back', { transferId: record.id, calendarId, fromUserId, toUserId });
    } catch (err) {
      try {
        await writeAtomic(journalPathOf(record.id), JSON.stringify({
          ...journal, stage: 'failed_needs_manual', error: String((err && err.message) || err),
        }, null, 2));
      } catch { /* 日志写不下时保留原件 */ }
      logEvent('share-transfer-rollback-failed', {
        transferId: record.id, calendarId, fromUserId, toUserId, error: String((err && err.message) || err),
      });
    }
  }

  async function acceptCalendarTransfer(record, options = {}) {
    const { fromUserId: from, toUserId: to, calendarId: cal, id } = record;
    const meta = await readMeta(from, cal);
    if (!meta) {
      await deleteTransferRecord(record);
      throw transferError('calendar_not_found', 404, '日历不存在或已删除，交接请求已失效');
    }
    if (TRANSFER_SYSTEM_CALENDARS.has(cal) || meta.subscriptionUrl || meta.type === 'vtodo' || meta.readOnly === true) {
      await deleteTransferRecord(record);
      throw transferError('calendar_not_shareable', 400, '该日历不支持交接');
    }
    const shares = Array.isArray(meta.shares) ? meta.shares : [];
    if (!shares.some((item) => item && item.uid === to)) {
      await deleteTransferRecord(record);
      throw transferError('transfer_invalid', 409, '受让方已不是该日历的成员，交接请求已失效');
    }
    const fromDir = calendarDir(from, cal);
    const toDir = calendarDir(to, cal);
    const targetExists = await fs.stat(toDir).then(() => true).catch(() => false);
    if (targetExists) throw transferError('calendar_id_exists', 409, '受让方已有相同 id 的日历，无法交接');
    const journalPath = journalPathOf(id);
    const journal = {
      transferId: id, kind: 'calendar', calendarId: cal, fromUserId: from, toUserId: to,
      fromDir, toDir, stage: 'staged', createdAt: new Date().toISOString(),
    };
    await fs.mkdir(transfersRootDir, { recursive: true });
    await writeAtomic(journalPath, JSON.stringify(journal, null, 2));
    try {
      transferFailPoint('calendar:rename');
      await fs.mkdir(userDir(to), { recursive: true });
      await renameDirWithRetry(fromDir, toDir);
      transferFailPoint('calendar:meta');
      const moved = await readMeta(to, cal);
      if (!moved) throw transferError('transfer_failed', 500, '迁移后读不到日历元数据');
      // 新发起人成为 owner，不再出现在 shares 成员表里；原发起人降为读写成员。
      const nextShares = (Array.isArray(moved.shares) ? moved.shares : []).filter((item) => item && item.uid !== from && item.uid !== to);
      nextShares.push({ uid: from, perm: 'write' });
      moved.shares = nextShares;
      moved.ownerId = to;
      await saveMeta(to, cal, moved);
      transferFailPoint('calendar:invites');
      await reassignInvites(from, to, cal, options.newOwnerName || '');
      await removePendingTransfersWhere((item) => item.id !== id && item.status === 'pending'
        && item.kind === 'calendar' && item.calendarId === cal && item.fromUserId === from);
      await deleteTransferRecord(record);
      await fs.unlink(journalPath).catch(() => {});
      invalidateShares(cal);
      await notifications.push(from, {
        type: 'transfer_accepted', actorId: to, transferId: id, calendarId: cal,
        ...(options.newOwnerName ? { actorName: options.newOwnerName } : {}),
      });
      logEvent('share-transfer-accepted', {
        transferId: id, kind: 'calendar', calendarId: cal, fromUserId: from, toUserId: to,
      });
      return { ok: true, accepted: true, kind: 'calendar', calendarId: cal, fromUserId: from, toUserId: to };
    } catch (err) {
      await rollbackCalendarTransfer(record, journal, meta);
      throw err;
    }
  }

  async function acceptEventTransfer(record, options = {}) {
    const { fromUserId: from, toUserId: to, calendarId: cal, uid, id } = record;
    const fromMeta = await readMeta(from, cal);
    if (!fromMeta) {
      await deleteTransferRecord(record);
      throw transferError('calendar_not_found', 404, '日历不存在或已删除，交接请求已失效');
    }
    const srcFile = path.join(objectsDir(from, cal), `${uid}.ics`);
    const text = await fs.readFile(srcFile, 'utf8').catch(() => null);
    if (text === null) {
      await deleteTransferRecord(record);
      throw transferError('event_not_found', 404, '日程不存在或已删除，交接请求已失效');
    }
    if (eventOrganizerUidOfText(text) !== from) {
      await deleteTransferRecord(record);
      throw transferError('transfer_invalid', 409, '日程发起人已变化，交接请求已失效');
    }
    if (!eventAcceptedParticipant(text, to)) {
      await deleteTransferRecord(record);
      throw transferError('transfer_invalid', 409, '受让方已不是该日程的参与人，交接请求已失效');
    }
    await ensureDefaultCalendars(to);
    const toCal = 'default';
    const toMeta = await readMeta(to, toCal);
    if (!toMeta) throw transferError('target_calendar_missing', 409, '被交接人没有可用的个人日历');
    const toFile = path.join(objectsDir(to, toCal), `${uid}.ics`);
    if (await fs.stat(toFile).then(() => true).catch(() => false)) {
      throw transferError('event_id_exists', 409, '受让人的默认日历已有同一日程');
    }
    const journalPath = journalPathOf(id);
    const journal = {
      transferId: id, kind: 'event', calendarId: cal, uid, fromUserId: from, toUserId: to,
      toCalendarId: toCal, fromDir: srcFile, toDir: toFile, stage: 'staged', createdAt: new Date().toISOString(),
    };
    await fs.mkdir(transfersRootDir, { recursive: true });
    await writeAtomic(journalPath, JSON.stringify(journal, null, 2));
    const attDirName = transferAttachmentDirName(uid);
    const attSrc = path.join(calendarDir(from, cal), 'attachments', attDirName);
    const attDst = path.join(calendarDir(to, toCal), 'attachments', attDirName);
    const fromState = await readState(from, cal);
    const toState = await readState(to, toCal);
    const originalFromMeta = JSON.parse(JSON.stringify(fromMeta));
    const originalToMeta = JSON.parse(JSON.stringify(toMeta));
    const originalFromState = JSON.parse(JSON.stringify(fromState));
    const originalToState = JSON.parse(JSON.stringify(toState));
    let attachmentsCopied = false;
    let targetWritten = false;
    let metaTouched = false;
    try {
      transferFailPoint('event:attachments');
      if (await fs.stat(attSrc).then((s) => s.isDirectory()).catch(() => false)) {
        await copyTransferTree(attSrc, attDst);
        await copyBlobsIntoUser(to, attDst);
        attachmentsCopied = true;
      }
      transferFailPoint('event:target');
      const nextText = rewriteEventForTransfer(text, {
        fromUid: from, toUid: to, fromName: options.oldOwnerName || '', toName: options.newOwnerName || '',
      });
      await fs.mkdir(objectsDir(to, toCal), { recursive: true });
      await writeAtomic(toFile, nextText);
      targetWritten = true;
      // 1.0.19 G8：先写好双方 meta/state，再删源文件、附件；任何一步失败都回滚，
      // 源日程不丢，目标不留半成品。
      transferFailPoint('event:meta');
      metaTouched = true;
      const nextFromCtag = Number(fromMeta.ctag || 0) + 1;
      fromMeta.ctag = nextFromCtag;
      delete fromState.ctags[uid];
      fromMeta.tombstones = Array.isArray(fromMeta.tombstones) ? fromMeta.tombstones : [];
      fromMeta.tombstones.push({ uid, ctag: nextFromCtag, deletedAt: new Date().toISOString() });
      while (fromMeta.tombstones.length > TOMBSTONE_LIMIT) {
        const dropped = fromMeta.tombstones.shift();
        fromState.tombstoneFloor = Math.max(Number(fromState.tombstoneFloor) || 0, Number(dropped.ctag) || 0);
      }
      await saveState(from, cal, fromState);
      await saveMeta(from, cal, fromMeta);
      const nextToCtag = Number(toMeta.ctag || 0) + 1;
      toMeta.ctag = nextToCtag;
      toState.ctags[uid] = nextToCtag;
      await saveState(to, toCal, toState);
      await saveMeta(to, toCal, toMeta);
      transferFailPoint('event:source');
      await fs.unlink(srcFile);
      if (attachmentsCopied) await fs.rm(attSrc, { recursive: true, force: true });
      await removePendingTransfersWhere((item) => item.id !== id && item.status === 'pending'
        && item.kind === 'event' && item.calendarId === cal && item.fromUserId === from
        && String(item.uid || '') === uid);
      await deleteTransferRecord(record);
      await fs.unlink(journalPath).catch(() => {});
      await notifications.push(from, {
        type: 'transfer_accepted', actorId: to, transferId: id, calendarId: cal, objectUid: uid,
        ...(options.newOwnerName ? { actorName: options.newOwnerName } : {}),
      });
      logEvent('share-event-transfer-accepted', {
        transferId: id, kind: 'event', calendarId: cal, uid, fromUserId: from, toUserId: to, toCalendarId: toCal,
      });
      return {
        ok: true, accepted: true, kind: 'event', calendarId: cal, uid,
        fromUserId: from, toUserId: to, toCalendarId: toCal,
      };
    } catch (err) {
      try {
        if (targetWritten) await fs.unlink(toFile).catch(() => {});
        if (attachmentsCopied) await fs.rm(attDst, { recursive: true, force: true }).catch(() => {});
        if (metaTouched) {
          await saveState(from, cal, originalFromState).catch(() => {});
          await saveMeta(from, cal, originalFromMeta).catch(() => {});
          await saveState(to, toCal, originalToState).catch(() => {});
          await saveMeta(to, toCal, originalToMeta).catch(() => {});
        }
        await fs.unlink(journalPath).catch(() => {});
      } catch { /* 回滚尽力而为，源数据未删 */ }
      await deleteTransferRecord(record).catch(() => {});
      logEvent('share-event-transfer-failed', {
        transferId: id, kind: 'event', calendarId: cal, uid, error: String((err && err.message) || err),
      });
      throw err;
    }
  }

  async function recoverShareTransfers() {
    let names = [];
    try {
      names = await fs.readdir(transfersRootDir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!/^journal-.+\.json$/.test(name)) continue;
      const id = name.slice('journal-'.length, -'.json'.length);
      if (!TRANSFER_ID_RE.test(id)) continue;
      const file = path.join(transfersRootDir, name);
      const journal = await readJson(file).catch(() => null);
      if (!journal || !journal.transferId) {
        await fs.unlink(file).catch(() => {});
        continue;
      }
      try {
        if (journal.stage === 'done') {
          await fs.unlink(file).catch(() => {});
          continue;
        }
        if (journal.kind === 'calendar') {
          const fromDir = journal.fromDir;
          const toDir = journal.toDir;
          const fromExists = await fs.stat(fromDir).then((s) => s.isDirectory()).catch(() => false);
          const toExists = await fs.stat(toDir).then((s) => s.isDirectory()).catch(() => false);
          if (fromExists && !toExists) {
            await fs.unlink(file).catch(() => {});
            logEvent('share-transfer-recovered-nothing-done', { transferId: id, kind: 'calendar' });
          } else if (!fromExists && toExists) {
            const meta = await readMeta(journal.toUserId, journal.calendarId);
            if (!meta) continue;
            const shares = (Array.isArray(meta.shares) ? meta.shares : []).filter((item) => item && item.uid !== journal.fromUserId && item.uid !== journal.toUserId);
            shares.push({ uid: journal.fromUserId, perm: 'write' });
            meta.shares = shares;
            meta.ownerId = journal.toUserId;
            await saveMeta(journal.toUserId, journal.calendarId, meta);
            await reassignInvites(journal.fromUserId, journal.toUserId, journal.calendarId, '');
            const transfer = { id, kind: 'calendar', calendarId: journal.calendarId, uid: '', fromUserId: journal.fromUserId, toUserId: journal.toUserId };
            await deleteTransferRecord(transfer);
            await fs.unlink(file).catch(() => {});
            invalidateShares(journal.calendarId);
            logEvent('share-transfer-recovered-completed', { transferId: id, kind: 'calendar' });
          } else {
            await writeAtomic(file, JSON.stringify({ ...journal, stage: 'failed_needs_manual' }, null, 2));
            logEvent('share-transfer-recovery-needs-manual', { transferId: id, kind: 'calendar' });
          }
        } else {
          const toExists = await fs.stat(journal.toDir).then((s) => s.isFile()).catch(() => false);
          if (!toExists) {
            await fs.unlink(file).catch(() => {});
            logEvent('share-transfer-recovered-nothing-done', { transferId: id, kind: 'event' });
          } else {
            // 1.0.19 G8：目标已落盘即视为提交成功。先补齐双方 meta/state（崩溃可能
            // 停在写 meta 之前），再清源文件、附件与待处理记录。
            const toMeta = await readMeta(journal.toUserId, journal.toCalendarId);
            const toState = await readState(journal.toUserId, journal.toCalendarId);
            if (toMeta && String(toState.ctags[journal.uid] ?? '') !== String(toMeta.ctag ?? '')) {
              const nextToCtag = Number(toMeta.ctag || 0) + 1;
              toMeta.ctag = nextToCtag;
              toState.ctags[journal.uid] = nextToCtag;
              await saveState(journal.toUserId, journal.toCalendarId, toState);
              await saveMeta(journal.toUserId, journal.toCalendarId, toMeta);
            }
            const fromMeta = await readMeta(journal.fromUserId, journal.calendarId);
            const fromState = await readState(journal.fromUserId, journal.calendarId);
            if (fromMeta) {
              const tombstones = Array.isArray(fromMeta.tombstones) ? fromMeta.tombstones : [];
              const hasTomb = tombstones.some((item) => item && item.uid === journal.uid);
              if (!hasTomb || fromState.ctags[journal.uid] !== undefined) {
                const nextFromCtag = Number(fromMeta.ctag || 0) + 1;
                fromMeta.ctag = nextFromCtag;
                delete fromState.ctags[journal.uid];
                fromMeta.tombstones = tombstones;
                if (!hasTomb) fromMeta.tombstones.push({ uid: journal.uid, ctag: nextFromCtag, deletedAt: new Date().toISOString() });
                while (fromMeta.tombstones.length > TOMBSTONE_LIMIT) {
                  const dropped = fromMeta.tombstones.shift();
                  fromState.tombstoneFloor = Math.max(Number(fromState.tombstoneFloor) || 0, Number(dropped.ctag) || 0);
                }
                await saveState(journal.fromUserId, journal.calendarId, fromState);
                await saveMeta(journal.fromUserId, journal.calendarId, fromMeta);
              }
            }
            await fs.unlink(journal.fromDir).catch(() => {});
            const fromCalDir = path.dirname(path.dirname(journal.fromDir));
            const attSrc = path.join(fromCalDir, 'attachments', transferAttachmentDirName(journal.uid));
            await fs.rm(attSrc, { recursive: true, force: true }).catch(() => {});
            const transfer = { id, kind: 'event', calendarId: journal.calendarId, uid: journal.uid, fromUserId: journal.fromUserId, toUserId: journal.toUserId };
            await deleteTransferRecord(transfer);
            await fs.unlink(file).catch(() => {});
            logEvent('share-transfer-recovered-completed', { transferId: id, kind: 'event' });
          }
        }
      } catch (err) {
        logEvent('share-transfer-recovery-failed', {
          transferId: id, error: String((err && err.message) || err),
        });
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 1.0.19 阶段 4（G10/G11/G7）：最小通知存储与共享对象本地视图偏好清理。
  // ---------------------------------------------------------------------------

  async function notifyUser(userId, entry) {
    return notifications.push(userId, entry);
  }

  async function listNotifications(userId) {
    return notifications.list(assertId('userId', userId));
  }

  async function markNotificationsRead(userId, options = {}) {
    return notifications.markRead(assertId('userId', userId), options);
  }

  function sharedViewKeyOfCalendar(key, calendarId) {
    const text = String(key || '');
    return text === calendarId || text.startsWith(`cal:${calendarId}:`) || text.includes(`:${calendarId}:`);
  }

  /**
   * G10/H6：对象被删、成员被移除或退出、账号被强制删除后，清除该用户的共享对象
   * 本地视图偏好（`settings.sharedView`，按用户存 `<root>/<uid>/.data/settings.json`）。
   * 只按 key 删除：日历项 `calendars[calendarId]`，事件/提醒项含 `:${calendarId}:` 的键。
   * 文件不存在或没有 sharedView 时静默返回；不认识的字段原样保留。
   */
  async function clearSharedViewPrefs(userId, options = {}) {
    const me = assertId('userId', userId);
    const calendarId = options.calendarId ? String(options.calendarId) : '';
    const file = path.join(userDir(me), '.data', 'settings.json');
    let settings = null;
    try {
      settings = JSON.parse(await fs.readFile(file, 'utf8'));
    } catch {
      return { cleared: false };
    }
    if (!settings || typeof settings !== 'object' || !settings.sharedView || typeof settings.sharedView !== 'object') {
      return { cleared: false };
    }
    const view = { ...settings.sharedView };
    let changed = false;
    if (calendarId) {
      const hasEventScope = Array.isArray(options.eventUids) && options.eventUids.length > 0;
      const buckets = hasEventScope ? ['calendars'] : ['calendars', 'events', 'reminders'];
      for (const bucket of buckets) {
        const map = view[bucket];
        if (!map || typeof map !== 'object') continue;
        const next = {};
        for (const [key, value] of Object.entries(map)) {
          if (sharedViewKeyOfCalendar(key, calendarId)) {
            changed = true;
            continue;
          }
          next[key] = value;
        }
        view[bucket] = next;
      }
    }
    if (Array.isArray(options.eventUids) && options.eventUids.length) {
      const tails = options.eventUids.map((uid) => String(uid)).filter(Boolean);
      for (const bucket of ['events', 'reminders']) {
        const map = view[bucket];
        if (!map || typeof map !== 'object') continue;
        const next = {};
        for (const [key, value] of Object.entries(map)) {
          const hit = tails.some((uid) => key.endsWith(`:evt:${uid}`) || key.endsWith(`:vtodo:${uid}`))
            && (!calendarId || key.startsWith(`cal:${calendarId}:`));
          if (hit) {
            changed = true;
            continue;
          }
          next[key] = value;
        }
        view[bucket] = next;
      }
    }
    if (!changed) return { cleared: false };
    settings.sharedView = view;
    await writeAtomic(file, JSON.stringify(settings));
    return { cleared: true };
  }

  function calendarTitleFromMeta(meta, calendarId) {
    return (meta && (meta.displayName || meta.summary)) || calendarId;
  }

  function eventTitleFromIcs(text) {
    if (!text) return undefined;
    const unfolded = String(text).replace(/\r?\n[ \t]/g, '');
    const match = unfolded.match(/^SUMMARY(?:;[^:\r\n]*)?:(.*)$/m);
    if (!match) return undefined;
    const title = match[1].replace(/\\n/gi, ' ').replace(/\\([,;\\])/g, '$1').trim();
    return title ? title.slice(0, 200) : undefined;
  }

  /** 给一组用户各发一条通知（逐条调用，失败各自吞掉）。 */
  async function notifyMany(userIds, entry, extra = {}) {
    const seen = new Set();
    for (const uid of userIds || []) {
      const text = String(uid || '');
      if (!text || seen.has(text)) continue;
      seen.add(text);
      await notifications.push(text, { ...entry, ...(extra[text] || {}) });
    }
  }

  return {
    root: rootDir,
    ensureRoot,
    notifyUser,
    listNotifications,
    markNotificationsRead,
    clearSharedViewPrefs,
    createShareTransfer,
    withdrawShareTransfer,
    declineShareTransfer,
    acceptShareTransfer,
    listShareTransfers,
    getShareTransfer,
    invalidateShareTransfers,
    invalidateShareTransfersForUser,
    recoverShareTransfers,
    ensureUser,
    listCalendars,
    ensureDefaultCalendars,
    listCalendarMetas,
    // 1.0.0 P1：日历共享（数据仍放发起人目录，按 role 判权）。
    resolveCalendarAccess,
    listSharedCalendars,
    // 1.0.0 P1 审查：共享名单的原子读改写（H2）与访问缓存失效（M1）。
    mutateCalendarMeta,
    invalidateShares,
    calendarExists,
    createCalendar,
    readCalendarMeta,
    updateCalendarMeta,
    calendarObjectCount,
    deleteCalendar,
    restoreCalendar,
    listTrash,
    purgeTrash,
    listObjects,
    getObject,
    putObject,
    deleteObject,
    listEvents,
    getEvent,
    putEvent,
    deleteEvent,
    syncCalendarMemberParticipants,
    removeCalendarMemberParticipants,
    changeSharedEventParticipant,
    ctag,
    syncToken,
    changesSince,
    tokenFor,
    readUserData,
    writeUserData,
    deleteUserData,
    deleteUser,
    ownedSharedObjects,
    userPaths,
    calendarPaths,
    maxObjectBytes: MAX_OBJECT_BYTES,
    tombstoneLimit: TOMBSTONE_LIMIT,
    trashTtlMs: TRASH_TTL_MS,
  };
}

export function normalizeResourceName(urlPath) {
  const base = decodeURIComponent(String(urlPath || '').split('/').filter(Boolean).pop() || '');
  if (!base) return '';
  return base.toLowerCase().endsWith('.ics') ? base : `${base}.ics`;
}
