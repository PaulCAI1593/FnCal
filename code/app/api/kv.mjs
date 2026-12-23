// REST + KV facade for the web client (M3.5; 0.2.0 multi-calendar).
//
// The frontend talks to a key-value facade:
//   kv.get(key) -> value | null
//   kv.set(key, value) | kv.set([{key,value},…])
//   kv.del(key)
//   kv.list(pattern, true) -> [{key,value}]   (pattern like `cal:default:evt:*`)
//
// 0.2.0 key space:
//   cal:<calendarId>:evt:<id>   VEVENT object in that calendar (type=vevent)
//   cal:<calendarId>:task:<id>  VTODO  object in that calendar (type=vtodo)
//   cal:settings                <userId>/.data/settings.json (schema v2)
//   anything else               <userId>/.data/kv.json (generic JSON KV map)
//
// Legacy (0.1.x) keys stay readable and writable for one release cycle:
//   cal:evt:<id>   -> default calendar ("我的日历")
//   cal:task:<id>  -> tasks calendar ("任务"), falling back to default before the
//                     0.2.0 startup migration has run.
// Legacy list patterns answer with legacy-shaped keys so an older SPA bundled
// against 0.1.x keeps working after the upgrade.
//
// Writes need a cookie session + X-CSRF-Token (enforced in api/index.mjs);
// `If-Match` against the current object ETag -> 412 {code:'conflict'}.
// A key that names a missing calendar or the wrong calendar type is rejected
// (400 `calendar_not_found` / 409 `calendar_type_mismatch`) instead of silently
// landing in `default`.

import { createHash } from 'node:crypto';

import { eventFromIcs, eventToIcs, rruleText, taskFromIcs, taskToIcs } from '../lib/ical.mjs';
import { applyTagToSummary, categoryTagName, firstGrapheme, tagCategoryLabel } from '../lib/tags.mjs';
import { normalizeSettings } from '../lib/settings.mjs';
import { folderRootsOf, isAuthorisedFolder, normalizeRoots, resolveInsideRoots, resolveRoot } from '../lib/folders.mjs';
// 0.9.26 R38：非管理员绑定的文件夹必须落在管理员授予的目录内。
import { rootsForRequest } from '../lib/folder-grants.mjs';
import { clearMergeRoutes, validateTasksMerge } from '../lib/merge-sync.mjs';
import { currentContext } from '../lib/request-context.mjs';
import { sendJsonEtag } from '../lib/etag.mjs';
// 1.0.19（H2）：共享权限统一判定；本文件不再各自写角色规则。
import {
  ROLE, ACTION, calendarRole, decideCalendar, decideEvent, decideMove,
} from '../lib/share-policy.mjs';

const DEFAULT_CALENDAR = 'default';
const TASKS_CALENDAR = 'tasks';
// 1.0.25：事件/任务 uid 段允许 `@`；calendarId 段仍不含 `@`。
const KEY_RE = /^[A-Za-z0-9:._-]{1,256}$/;
const CAL_KEY_RE = /^cal:([A-Za-z0-9._-]{1,128}):(evt|task):([A-Za-z0-9._@-]{1,128})$/;
const CAL_LIST_RE = /^cal:([A-Za-z0-9._-]{1,128}):(evt|task):$/;
const LEGACY_EVT_RE = /^cal:evt:([A-Za-z0-9._@-]{1,128})$/;
const LEGACY_TASK_RE = /^cal:task:([A-Za-z0-9._@-]{1,128})$/;
const SETTINGS_KEY = 'cal:settings';
const GENERIC_FILE = 'kv';

// 1.0.25：单键/批量路由的键校验。通用键沿用 KEY_RE；日历事件/任务键额外放行
// uid 段里的 `@`（CAL_KEY_RE / LEGACY_* 的 calendarId 段仍不含 `@`）。
// uid 段含 `..`、或等于 `.` / `..` 的键在这里直接 400，不进入 readOne/store
// （与 file-store assertUid 的拒绝口径一致）。
function uidSegmentOk(segment) {
  return segment !== '.' && segment !== '..' && !segment.includes('..');
}

function keyAllowed(key) {
  const modern = CAL_KEY_RE.exec(key);
  if (modern) return uidSegmentOk(modern[3]);
  const evt = LEGACY_EVT_RE.exec(key);
  if (evt) return uidSegmentOk(evt[1]);
  const task = LEGACY_TASK_RE.exec(key);
  if (task) return uidSegmentOk(task[1]);
  return KEY_RE.test(key);
}

function sha256(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function json(res, status, body, headers = {}) {
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': payload.length,
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(payload);
}

function normalizeTag(tag) {
  return String(tag || '').trim().replace(/^W\//i, '').replace(/"/g, '');
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve(null);
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(Object.assign(new Error('invalid json'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

const typeOfMeta = (meta) => (meta && meta.type === 'vtodo' ? 'vtodo' : 'vevent');

export function createKvApi({ store, tags = null, attachments = null, folderGrants = null }) {
  /**
   * Resolve any accepted key shape to `{calendarId, kind, id, legacy}`.
   * kind: 'evt' | 'task'. Returns null for keys this module does not own.
   */
  async function resolveKey(key) {
    const modern = CAL_KEY_RE.exec(key);
    if (modern) return { calendarId: modern[1], kind: modern[2], id: modern[3], legacy: false };
    const evt = LEGACY_EVT_RE.exec(key);
    if (evt) return { calendarId: DEFAULT_CALENDAR, kind: 'evt', id: evt[1], legacy: true };
    const task = LEGACY_TASK_RE.exec(key);
    if (task) {
      const tasksExists = await store.calendarExists(TASKS_CALENDAR);
      return { calendarId: tasksExists ? TASKS_CALENDAR : DEFAULT_CALENDAR, kind: 'task', id: task[1], legacy: true };
    }
    return null;
  }

  /** Calendar type check: 'evt' keys live in vevent calendars, 'task' in vtodo ones. */
  async function checkTarget(calendarId, kind) {
    // 1.0.0 P1：共享日历（read/write）也在这里可见；没有权限才回「不存在」。
    const access = typeof store.resolveCalendarAccess === 'function'
      ? await store.resolveCalendarAccess(calendarId)
      : ((await store.calendarExists(calendarId)) ? { ownerId: currentContext()?.userId || '', role: 'owner' } : null);
    if (!access) {
      return { ok: false, status: 400, code: 'calendar_not_found', message: '日历不存在' };
    }
    const meta = await store.readCalendarMeta(calendarId);
    // 0.8.46：订阅日历只读（源在远端，本地改动会被下次同步覆盖）。
    if (meta && (meta.readOnly === true || meta.subscriptionUrl)) {
      return { ok: false, status: 403, code: 'calendar_read_only', message: '订阅日历只读，请在订阅源修改' };
    }
    // 1.0.0 P1：共享只读档不能写对象。
    if (calendarRole(currentContext()?.userId || '', access) === ROLE.READ) {
      return { ok: false, status: 403, code: 'calendar_read_only', message: '共享日历为只读，请向发起人申请编辑权限' };
    }
    const want = kind === 'task' ? 'vtodo' : 'vevent';
    if (typeOfMeta(meta) !== want) {
      return {
        ok: false,
        status: 409,
        code: 'calendar_type_mismatch',
        message: kind === 'task' ? '该日历不是任务日历' : '该日历不是事件日历',
      };
    }
    return { ok: true, meta };
  }

  function legacyValue(parsed, calendarId) {
    if (!parsed || typeof parsed !== 'object') return parsed;
    return { ...parsed, calendarId };
  }

  /**
   * 1.0.19（H2 / G4 / H1）：共享日历上的写入守卫。
   * 角色只按服务端共享状态算；读写成员不能新建、不能改参与者/日历、不能改重复规则。
   * 不传 viewerId 时按当前请求上下文取。
   */
  const SERIES_FIELDS = [
    'recurrence', 'rrule', 'rruleRaw', 'lunarRule', 'lunarInterval', 'lunarUntil',
    'exdates', 'overrides', 'recurrenceId', 'recurrenceRange', 'split', 'scope',
  ];

  function seriesChanged(oldRecord, next) {
    // RRULE 语义比较：读回的旧记录带 rruleRaw，前端提交的只有 recurrence。
    if (rruleText(oldRecord || {}) !== rruleText(next || {})) return 'recurrence';
    for (const field of SERIES_FIELDS) {
      if (field === 'recurrence' || field === 'rrule' || field === 'rruleRaw') continue;
      const before = oldRecord ? oldRecord[field] : undefined;
      const after = next ? next[field] : undefined;
      if (JSON.stringify(before ?? null) !== JSON.stringify(after ?? null)) return field;
    }
    return '';
  }

  function shareForbidden(message, code) {
    const err = new Error(message);
    err.status = 403;
    err.code = code;
    return err;
  }

  async function existingObject(calendarId, id) {
    try {
      return await store.getEvent(calendarId, `${id}.ics`);
    } catch {
      return null;
    }
  }

  function legacyValue(parsed, calendarId) {
    if (!parsed || typeof parsed !== 'object') return parsed;
    return { ...parsed, calendarId };
  }

  async function readOne(key) {
    if (key === SETTINGS_KEY) {
      const value = await store.readUserData('settings');
      return value == null ? null : { value: normalizeSettings(value), etag: sha256(JSON.stringify(value)) };
    }
    const target = await resolveKey(key);
    if (!target) {
      const map = (await store.readUserData(GENERIC_FILE)) || {};
      if (!Object.prototype.hasOwnProperty.call(map, key)) return null;
      return { value: map[key], etag: sha256(JSON.stringify(map[key])) };
    }
    const readFrom = async (calendarId) => {
      // 1.0.0 P1：共享日历也能读（resolveCalendarAccess 含 owner 与已接受共享）。
      const access = typeof store.resolveCalendarAccess === 'function'
        ? await store.resolveCalendarAccess(calendarId)
      : ((await store.calendarExists(calendarId)) ? { ownerId: currentContext()?.userId || '', role: 'owner' } : null);
      if (!access) return null;
      return store.getEvent(calendarId, `${target.id}.ics`);
    };
    let calendarId = target.calendarId;
    let object = await readFrom(calendarId);
    // Legacy `cal:task:*` after a migration rollback: tasks still live in the
    // default calendar until the migration is re-enabled.
    if (!object && target.legacy && target.kind === 'task' && calendarId === TASKS_CALENDAR) {
      calendarId = DEFAULT_CALENDAR;
      object = await readFrom(calendarId);
    }
    if (!object) return null;
    // A legacy key may point at a calendar whose type does not match; refuse to
    // reinterpret a VTODO as a VEVENT rather than mutating it on the next save.
    const isTodo = /BEGIN:VTODO/.test(object.content);
    if ((target.kind === 'task') !== isTodo) return null;
    if (target.kind === 'task') {
      const value = legacyValue({ ...taskFromIcs(object.content), id: target.id }, calendarId);
      return { value: await tagFromCategories(value), etag: object.etag };
    }
    const value = legacyValue({ ...(await eventFromIcs(object.content)), id: target.id }, calendarId);
    return { value: await tagFromCategories(value), etag: object.etag };
  }

  /**
   * Fields the web model does not carry but the .ics must keep. The frontend
   * (`store.js` normalizeEvent) rebuilds a fixed field set on every save, so a
   * plain read->edit->write would silently downgrade a TZID event to UTC (G2
   * "时区不丢") or drop CATEGORIES/STATUS/TRANSP. Inherit those from the object
   * that is already stored when the incoming value has no opinion on them.
   */
  async function inheritedExtras(calendarId, id, value) {
    const current = await store.getEvent(calendarId, `${id}.ics`);
    if (!current) return {};
    let previous;
    try {
      previous = await eventFromIcs(current.content);
    } catch {
      return {};
    }
    const out = {};
    // The zone never changes through the web UI (it has no such field).
    if (value.timezone === undefined && previous.timezone !== undefined) {
      out.timezone = previous.timezone;
      if (previous.endTimezone !== undefined) out.endTimezone = previous.endTimezone;
      if (previous.startWall !== undefined) out.startWall = previous.startWall;
      if (previous.endWall !== undefined) out.endWall = previous.endWall;
    }
    // These have no UI counterpart either; keep what the .ics says.
    for (const field of ['status', 'transp']) {
      if (value[field] === undefined && previous[field] !== undefined) out[field] = previous[field];
    }
    if (value.categories === undefined && Array.isArray(previous.categories) && previous.categories.length) {
      out.categories = previous.categories;
    }
    // 0.7.0 标签：老客户端保存时不知道 `tagId`，不能因此把标签丢掉。
    // 显式传 `tagId: ''`（清空标签）时不继承，写出端就不再写 `X-FNCAL-TAG`。
    if (value.tagId === undefined && previous.tagId) out.tagId = previous.tagId;
    // 0.9.35 R66：手动色。老客户端保存时不知道 `colorOverride`，不能因此把
    // 手动色丢掉（否则刷新后回退成日历色）；口径同 `tagId`。
    // 显式 `colorOverride: false` = 恢复跟随日历色，不继承。
    if (value.colorOverride === undefined && previous.colorOverride === true && previous.color) {
      out.colorOverride = true;
      out.color = previous.color;
    }
    // 0.9.16 B7（P0）：文件夹绑定。字段缺席 = 不变（继承旧值）；`''`/`null` = 显式解绑；
    // 非空字符串 = 绑定或改绑。见 product/0.9.16-批次口径.md「B7 后端裁定」第 2 条。
    if (value.folder === undefined && previous.folder) out.folder = previous.folder;
    // 0.2.0 预留（0.2.1 共享日历显示创建者）：创建者一旦写入就不再被编辑覆盖。
    if (value.createdBy === undefined && previous.createdBy) {
      out.createdBy = previous.createdBy;
    }
    // 0.2.12 农历标记：前端有开关，但老客户端/别处改的事件不能因此丢掉农历规则。
    // 0.8.35：`lunarInterval` / `lunarUntil` 是农历「自定义」的两个字段，同一份继承口径。
    if (value.lunar !== false) {
      for (const field of ['lunar', 'lunarMonth', 'lunarDay', 'lunarLeap', 'lunarRule', 'lunarInterval', 'lunarUntil']) {
        if (value[field] === undefined && previous[field] !== undefined) out[field] = previous[field];
      }
    }
    return out;
  }

  /**
   * 0.9.35 R66：任务的继承（与 `inheritedExtras` 同一口径，但用 `taskFromIcs` 读旧值）。
   *
   * 为什么单独一份：事件 PUT 走 `inheritedExtras`，任务 PUT 原来只走
   * `applyTagFields`，于是 MCP / AI / 外部客户端「只传标题」保存任务时会把
   * 手动色丢掉。任务没有时区/农历这些字段，这里只补手动色一项。
   */
  async function inheritedTaskExtras(calendarId, id, value) {
    if (value.colorOverride !== undefined) return {};
    const current = await store.getEvent(calendarId, `${id}.ics`);
    if (!current) return {};
    let previous;
    try {
      previous = await taskFromIcs(current.content);
    } catch {
      return {};
    }
    if (previous.colorOverride === true && previous.color) {
      return { colorOverride: true, color: previous.color };
    }
    return {};
  }

  /**
   * 0.7.1（K）：保存时把标签名写进 `CATEGORIES`，emoji 写进标题开头（K.1/K.2）。
   *
   * - 有 `tagId`：按 id 找标签，命中的那一条分类改成**标签名**（其余分类顺序不动）；
   *   找不到就原样保留，交给旧数据按名称匹配。
   * - 没有 `tagId` 但有 `categories[0]`：按「`emoji 名称` → `emoji名称` → 只比名称」
   *   宽松匹配（I 项保留）；都对不上就补一个标签（开头能解析出 emoji 就带上）。
   *   这样导入/外部写入的事件能自动进入标签注册表，而不是只有 id 绑定才算数。
   * - 没有标签模块或没有分类：原样返回。
   *
   * 标题的 emoji 前缀不在本函数里拼，由 `applyTagToSummary` 在写路径统一处理。
   */
  async function applyTagFields(value, prevTag = null) {
    if (!tags || !value || typeof value !== 'object') return value;
    const tagId = typeof value.tagId === 'string' ? value.tagId.trim() : '';
    const categories = Array.isArray(value.categories) ? value.categories.map(String) : [];
    // 显式传 `tagId: ''` = 取消标签：只删原标签那一条分类，其余分类原样保留。
    const explicitClear = Object.prototype.hasOwnProperty.call(value, 'tagId') && !tagId;
    if (explicitClear) {
      const prevName = prevTag ? prevTag.name : '';
      return {
        ...value,
        tagId: '',
        categories: prevName
          ? categories.filter((item) => categoryTagName(item) !== prevName)
          : categories,
      };
    }
    if (tagId) {
      const tag = await tags.resolve(tagId);
      if (!tag) return value;
      const label = tagCategoryLabel(tag);
      const targets = new Set([tag.name]);
      if (prevTag && prevTag.name) targets.add(prevTag.name);
      // 换标签：命中「新标签名」或「原标签名」的那一条在原位换掉，其余分类与顺序不动。
      const next = [];
      let replaced = false;
      for (const item of categories) {
        if (targets.has(categoryTagName(item))) {
          if (!replaced) {
            next.push(label);
            replaced = true;
          }
          continue;
        }
        next.push(item);
      }
      if (!replaced) next.unshift(label);
      return { ...value, tagId: tag.id, categories: next };
    }
    const first = categories[0];
    if (!first) return value;
    // 保存路径不凭任意分类值新建标签：导入补标签放在回读路径，
    // 否则手工分类（如「部门活动」）会被误当成标签。
    const tag = await tags.resolve(first);
    if (!tag) return value;
    return { ...value, tagId: tag.id, categories: [tagCategoryLabel(tag), ...categories.slice(1)] };
  }

  /**
   * 0.7.1 H/I：回读时按 `CATEGORIES` 认标签。
   *
   * 外部客户端（CalDAV 直写、导入）只写 `CATEGORIES`，没有 `X-FNCAL-TAG`。
   * 这里按「`emoji 名称` / 只写名称」匹配已有标签；匹配不到就补一个
   * （开头能解析出 emoji 就带上），下次保存即按新规则写出。
   * 只认第一条分类，其余分类原样留在记录里。
   */
  async function tagFromCategories(value) {
    if (!tags || !value || typeof value !== 'object') return value;
    if (typeof value.tagId === 'string' && value.tagId.trim()) return value;
    const categories = Array.isArray(value.categories) ? value.categories.map(String) : [];
    const first = categories[0];
    if (first) {
      const tag = await tags.ensureForCategory(first);
      if (tag) return { ...value, tagId: tag.id };
    }
    // K.6：分类匹配不到时，再看标题首字素的 emoji 是否等于某个标签的 emoji。
    // 只挂标签，标题保持原样。
    const emoji = firstGrapheme(value.title);
    if (!emoji) return value;
    const byEmoji = await tags.findByEmoji(emoji);
    return byEmoji ? { ...value, tagId: byEmoji.id } : value;
  }

  /**
   * 0.7.1 K.2：保存前取「这条记录原来挂的标签」，用来判换标签/取消标签。
   * 事件与任务共用；读不到就按没有旧标签处理。
   */
  async function previousTagOf(calendarId, id, isTask) {
    if (!tags) return null;
    try {
      const current = await store.getEvent(calendarId, `${id}.ics`);
      if (!current) return null;
      const record = isTask ? taskFromIcs(current.content) : await eventFromIcs(current.content);
      const tagId = typeof record.tagId === 'string' ? record.tagId.trim() : '';
      return tagId ? tags.resolve(tagId) : null;
    } catch {
      return null;
    }
  }

  async function writeOne(key, value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      const err = new Error('value must be a JSON object');
      err.status = 400;
      throw err;
    }
    if (key === SETTINGS_KEY) {
      const previous = await store.readUserData('settings').catch(() => null);
      const before = folderRootsOf(previous).join('\n');
      // 0.9.1（B 项）：允许的文件夹改动时校验——路径长度、绝对路径由
      // normalizeRoots 把关；不存在/不可读在这里给明确错误码，不静默存坏值。
      let nextRoots;
      try {
        nextRoots = normalizeRoots(value.folderRoots);
      } catch (err) {
        const bad = new Error(err.message);
        bad.status = err.status || 400;
        bad.code = err.code || 'folder_root_invalid';
        throw bad;
      }
      if (nextRoots.join('\n') !== before) {
        for (const root of nextRoots) {
          // 任务书 §3.2.1：只允许 fnOS 已授权的目录（TRIM_DATA_ACCESSIBLE_PATHS /
          // TRIM_DATA_SHARE_PATHS 的启动快照），越界直接 400，不静默存坏值。
          if (!isAuthorisedFolder(root)) {
            const bad = new Error(
              '该目录不在 fnOS 授权范围内：请在 fnOS 的 FnCal 应用设置 →「可访问的文件」里添加，改完授权请重启 FnCal',
            );
            bad.status = 400;
            bad.code = 'folder_root_forbidden';
            throw bad;
          }
          const check = await resolveRoot(root).catch((err) => ({ error: err }));
          if (check.error) {
            const bad = new Error(`文件夹不可用：${root}`);
            bad.status = check.error.status || 400;
            bad.code = check.error.code || 'folder_root_unreadable';
            throw bad;
          }
        }
      }
      // 0.8.48（用户）：任务合并只允许并到「我的日历」；越界给明确错误码，不静默存坏值。
      const mergeCheck = await validateTasksMerge(store, value.tasksMerge);
      if (mergeCheck.error) {
        const bad = new Error(mergeCheck.error.message);
        bad.status = 400;
        bad.code = mergeCheck.error.code;
        throw bad;
      }
      const normalized = normalizeSettings({ ...value, tasksMerge: mergeCheck.value });
      await store.writeUserData('settings', normalized);
      // 关闭合并：清路由，不删任何事件/任务数据。
      const wasEnabled = previous && previous.tasksMerge && previous.tasksMerge.enabled === true;
      if (wasEnabled && normalized.tasksMerge.enabled !== true) {
        await clearMergeRoutes(store).catch(() => {});
      }
      return { etag: sha256(JSON.stringify(normalized)), created: false };
    }
    const target = await resolveKey(key);
    if (!target) {
      const map = (await store.readUserData(GENERIC_FILE)) || {};
      const created = !Object.prototype.hasOwnProperty.call(map, key);
      map[key] = value;
      await store.writeUserData(GENERIC_FILE, map);
      return { etag: sha256(JSON.stringify(value)), created };
    }
    const check = await checkTarget(target.calendarId, target.kind);
    if (!check.ok) {
      const err = new Error(check.message);
      err.status = check.status;
      err.code = check.code;
      throw err;
    }
    // 1.0.19（H2 / G2 / G4 / H1）；1.0.21 C1：共享日历写入统一走 share-policy.mjs 判定。
    {
      const viewer = currentContext()?.userId || '';
      const access = await store.resolveCalendarAccess(target.calendarId).catch(() => null);
      const role = calendarRole(viewer, access);
      if (access && role && role !== ROLE.OWNER) {
        const existing = await existingObject(target.calendarId, target.id);
        if (!existing) {
          const decision = decideCalendar({ viewerId: viewer, access, action: ACTION.CREATE });
          if (!decision.allowed) {
            throw shareForbidden('共享日历的读写成员不能新建日程或任务', 'shared_create_forbidden');
          }
        }
        const editDecision = decideCalendar({ viewerId: viewer, access, action: ACTION.EDIT });
        if (!editDecision.allowed) {
          throw shareForbidden('共享日历为只读，请向发起人申请编辑权限', 'calendar_read_only');
        }
        const oldRecord = target.kind === 'task'
          ? taskFromIcs(existing.content)
          : await eventFromIcs(existing.content);
        const changedSeries = seriesChanged(oldRecord, value);
        if (changedSeries) {
          const seriesDecision = decideEvent({
            viewerId: viewer,
            event: oldRecord,
            calendarAccess: access,
            action: ACTION.EDIT,
            changes: [changedSeries],
          });
          if (!seriesDecision.allowed) {
            throw shareForbidden('重复规则与系列设置只能由发起人修改', 'recurrence_owner_only');
          }
        }
        if (value.participants !== undefined
          && JSON.stringify(value.participants ?? []) !== JSON.stringify(oldRecord.participants ?? [])) {
          const participantDecision = decideEvent({
            viewerId: viewer,
            event: oldRecord,
            calendarAccess: access,
            action: ACTION.PARTICIPANTS,
          });
          if (!participantDecision.allowed) {
            throw shareForbidden('共享日历的成员以日历成员为准，不能单独修改参与者', 'participants_owner_only');
          }
        }
        if (value.calendarId !== undefined && String(value.calendarId) !== target.calendarId) {
          const moveDecision = decideMove({ viewerId: viewer, event: oldRecord, from: access, to: access });
          if (!moveDecision.allowed) {
            throw shareForbidden('共享日历的日程不能在日历之间移动', 'shared_calendar_move');
          }
        }
      }
    }
    if (target.kind === 'evt') {
      if (!Number.isFinite(Number(value.start)) || !Number.isFinite(Number(value.end))) {
        const err = new Error('event requires numeric start/end');
        err.status = 400;
        throw err;
      }
      const extras = await inheritedExtras(target.calendarId, target.id, value);
      // 0.9.16 B7：并存硬拒绝。显式带非空 `folder` 且该事件已有应用内附件 → 422。
      // 上传路径的 403（attachments.mjs）是另一向拦截，两边都不动语义。
      if (typeof value.folder === 'string' && value.folder.trim()) {
        const conflictCtx = currentContext();
        if (attachments && conflictCtx && conflictCtx.userId) {
          const attachKeys = await attachments.keysUnderUid(conflictCtx.userId, target.calendarId, target.id);
          let attached = 0;
          for (const attachKey of attachKeys) {
            const listed = await attachments.listAttachments({
              userId: conflictCtx.userId,
              calendarId: target.calendarId,
              key: attachKey,
            });
            attached += Array.isArray(listed.items) ? listed.items.length : 0;
          }
          if (attached > 0) {
            const conflict = new Error('已有应用内附件，不能同时绑定文件夹');
            conflict.status = 422;
            conflict.code = 'folder_attachment_conflict';
            throw conflict;
          }
        }
        // 0.9.26 R38：其他用户只能绑定管理员开放给他的目录；管理员不受该限制。
        const actor = currentContext();
        const restrictedActor = Boolean(actor && actor.role !== undefined && actor.role !== 'admin');
        if (restrictedActor && folderGrants) {
          const granted = await rootsForRequest({ store, folderGrants });
          if (!granted.roots.length) {
            const denied = new Error('管理员还没有给你开放文件夹');
            denied.status = 403;
            denied.code = 'folder_not_granted';
            throw denied;
          }
          try {
            await resolveInsideRoots(value.folder.trim(), granted.roots);
          } catch {
            const denied = new Error('该文件夹没有对你开放，请让管理员在「其他用户 → 文件夹访问权限」里添加');
            denied.status = 403;
            denied.code = 'folder_not_granted';
            throw denied;
          }
        }
      }
      const ctx = currentContext();
      // 0.2.0 预留：新建时写入创建者快照（uid + 用户名 + 显示名）；编辑时沿用原值。
      const createdBy = extras.createdBy
        || (value.createdBy && typeof value.createdBy === 'object' && value.createdBy.uid ? value.createdBy : null)
        || (ctx && ctx.userId
          ? { uid: ctx.userId, username: ctx.username || '', displayName: ctx.displayName || ctx.username || '' }
          : null);
      // 0.7.1 K：分类只写标签名；标题由 applyTagToSummary 同步 emoji 前缀。
      const prevTag = await previousTagOf(target.calendarId, target.id, false);
      const tagged = await applyTagFields({ ...extras, ...value }, prevTag);
      const nextTag = tagged.tagId ? await tags.resolve(tagged.tagId) : null;
      if (typeof tagged.title === 'string') {
        tagged.title = applyTagToSummary(tagged.title, nextTag, prevTag);
      }
      const ics = eventToIcs({ ...tagged, calendarId: undefined, createdBy, id: target.id, uid: undefined });
      const result = await store.putEvent(target.calendarId, `${target.id}.ics`, ics);
      return { etag: result.etag, created: result.created, calendarId: target.calendarId };
    }
    if (typeof value.title !== 'string' || !value.title.trim()) {
      const err = new Error('task requires a title');
      err.status = 400;
      throw err;
    }
    const ctx = currentContext();
    const createdBy = (value.createdBy && typeof value.createdBy === 'object' && value.createdBy.uid ? value.createdBy : null)
      || (ctx && ctx.userId
        ? { uid: ctx.userId, username: ctx.username || '', displayName: ctx.displayName || ctx.username || '' }
        : null);
    // 0.7.1 K：任务同事件——分类只写标签名，标题补/换/删 emoji 前缀。
    // 0.9.35 R66：手动色与事件同一继承口径（只传标题的外部保存不能丢颜色）。
    const taskExtras = await inheritedTaskExtras(target.calendarId, target.id, value);
    const prevTag = await previousTagOf(target.calendarId, target.id, true);
    const tagged = await applyTagFields({ ...taskExtras, ...value }, prevTag);
    const nextTag = tagged.tagId ? await tags.resolve(tagged.tagId) : null;
    if (typeof tagged.title === 'string') {
      tagged.title = applyTagToSummary(tagged.title, nextTag, prevTag);
    }
    const ics = taskToIcs({ ...tagged, calendarId: undefined, createdBy, id: target.id, uid: undefined });
    const result = await store.putEvent(target.calendarId, `${target.id}.ics`, ics);
    return { etag: result.etag, created: result.created, calendarId: target.calendarId };
  }

  async function deleteOne(key, viewerId = null) {
    if (key === SETTINGS_KEY) return store.deleteUserData('settings');
    const target = await resolveKey(key);
    if (!target) {
      const map = (await store.readUserData(GENERIC_FILE)) || {};
      if (!Object.prototype.hasOwnProperty.call(map, key)) return false;
      delete map[key];
      await store.writeUserData(GENERIC_FILE, map);
      return true;
    }
    // 1.0.19（A1 / H2）：共享日历不在自己的目录下，calendarExists 会返回 false；
    // 先用访问解析，再按统一规则判定（只有发起人能删除）。
    const access = await store.resolveCalendarAccess(target.calendarId, viewerId).catch(() => null);
    if (!access) return false;
    const viewer = viewerId || currentContext()?.userId || '';
    const role = calendarRole(viewer, access);
    if (role !== ROLE.OWNER) {
      const decision = decideCalendar({ viewerId: viewer, access, action: ACTION.DELETE });
      const readOnly = decision.reason === 'role_read';
      throw shareForbidden(
        readOnly ? '共享日历为只读，不能删除' : '只有发起人可以删除共享日历中的日程或任务',
        readOnly ? 'role_read' : 'delete_owner_only',
      );
    }
    const result = await store.deleteEvent(target.calendarId, `${target.id}.ics`);
    if (result && result.deleted) return true;
    // Legacy `cal:task:*` before the migration ran (or after a rollback).
    if (target.legacy && target.kind === 'task' && target.calendarId === TASKS_CALENDAR) {
      const fallback = await store.deleteEvent(DEFAULT_CALENDAR, `${target.id}.ics`);
      return Boolean(fallback && fallback.deleted);
    }
    return false;
  }

  /** Items of one calendar converted to KV keys (component decides evt vs task). */
  async function itemsOfCalendar(calendarId, kind) {
    // 1.0.0 P1（W18 验收 3）：共享日历不在当前用户目录下，calendarExists 会
    // 返回 false；必须用访问解析，否则 B 的月视图读到 0 条。
    if (!(await store.resolveCalendarAccess(calendarId))) return [];
    const items = [];
    for (const object of await store.listEvents(calendarId)) {
      const uid = object.file.replace(/\.ics$/i, '');
      const component = /BEGIN:VTODO/.test(object.content) ? 'task' : 'evt';
      if (component !== kind) continue;
      const value = kind === 'task'
        ? { ...taskFromIcs(object.content), id: uid, calendarId }
        : { ...(await eventFromIcs(object.content)), id: uid, calendarId };
      // 1.0.19 G6：列表项带 ETag，网页端保存时用 `If-Match` 做版本校验
      // （etag = 服务端对象内容哈希，readOne 与 PUT 的 If-Match 比对同一值）。
      items.push({ key: `cal:${calendarId}:${kind}:${uid}`, value, etag: object.etag });
    }
    return items;
  }

  async function legacyItems(calendarIds, kind) {
    const items = [];
    const seen = new Set();
    for (const calendarId of calendarIds) {
      for (const item of await itemsOfCalendar(calendarId, kind)) {
        const id = item.value.id;
        if (seen.has(id)) continue;
        seen.add(id);
        items.push({ key: `cal:${kind}:${id}`, value: item.value });
      }
    }
    return items;
  }

  async function listByPrefix(prefix) {
    const items = [];
    const modern = CAL_LIST_RE.exec(prefix);
    if (modern) {
      const calendarId = modern[1];
      const kind = modern[2];
      if (await store.resolveCalendarAccess(calendarId)) {
        items.push(...await itemsOfCalendar(calendarId, kind));
      }
    } else if (prefix.startsWith('cal:evt:')) {
      // Legacy 0.1.x client: only the default calendar existed for events.
      items.push(...await legacyItems([DEFAULT_CALENDAR], 'evt'));
    } else if (prefix.startsWith('cal:task:')) {
      // Tasks moved to the `tasks` calendar in 0.2.0; before the migration ran
      // they still live in `default`, so both are read during the transition.
      const calendars = [TASKS_CALENDAR];
      if (await store.calendarExists(DEFAULT_CALENDAR)) calendars.push(DEFAULT_CALENDAR);
      items.push(...await legacyItems(calendars, 'task'));
    } else if (prefix === 'cal' || prefix === 'cal:') {
      // Everything (new key shape), used by diagnostics and future clients.
      // 1.0.0 P1：自己的日历 + 已接受的共享日历都要列。
      const calendarIds = new Set(await store.listCalendars());
      for (const shared of await store.listSharedCalendars()) calendarIds.add(shared.meta.id);
      for (const calendarId of calendarIds) {
        items.push(...await itemsOfCalendar(calendarId, 'evt'));
        items.push(...await itemsOfCalendar(calendarId, 'task'));
      }
    } else {
      const map = (await store.readUserData(GENERIC_FILE)) || {};
      for (const [key, value] of Object.entries(map)) {
        if (key.startsWith(prefix)) items.push({ key, value, etag: sha256(JSON.stringify(value)) });
      }
    }
    if (SETTINGS_KEY.startsWith(prefix) || prefix.startsWith(SETTINGS_KEY)) {
      const settings = await store.readUserData('settings');
      if (settings != null) {
        items.push({
          key: SETTINGS_KEY,
          value: normalizeSettings(settings),
          etag: sha256(JSON.stringify(settings)),
        });
      }
    }
    items.sort((a, b) => a.key.localeCompare(b.key));
    return items;
  }

  /**
   * @param {object} req
   * @param {object} res
   * @param {URL} url
   * @param {{ authenticated: boolean, csrfOk?: boolean }} context
   */
  async function handle(req, res, url, context = {}) {
    if (!context.authenticated) return json(res, 401, { ok: false, code: 'unauthorized' });
    const pathname = url.pathname.replace(/\/+$/, '');
    const isWrite = ['POST', 'PUT', 'DELETE', 'PATCH'].includes(req.method);

    if (isWrite && !context.csrfOk) {
      return json(res, 403, { ok: false, code: 'csrf', message: 'CSRF 校验失败，请刷新后重试' });
    }

    // Batch set: POST /api/v1/kv — body is either a bare array
    // `[{key,value},…]` (what `kv-rest.js` sends for `kv.set([...])`) or
    // `{items:[{key,value},…]}` (M3.5 shape). Both are accepted.
    if (req.method === 'POST' && pathname === '/api/v1/kv') {
      let body;
      try {
        body = await readBody(req);
      } catch (err) {
        return json(res, err.status || 400, { ok: false, code: 'invalid_request', message: err.message });
      }
      const items = Array.isArray(body) ? body : (body && Array.isArray(body.items) ? body.items : null);
      if (!items) return json(res, 400, { ok: false, code: 'invalid_request' });
      // Validate every key/type before writing anything: a batch that spans
      // calendars must not half-succeed on a type mismatch.
      for (const item of items) {
        if (!item || typeof item.key !== 'string' || !keyAllowed(item.key)) {
          return json(res, 400, { ok: false, code: 'invalid_key', key: item && item.key });
        }
        const target = await resolveKey(item.key);
        if (!target || item.key === SETTINGS_KEY) continue;
        const check = await checkTarget(target.calendarId, target.kind);
        if (!check.ok) {
          return json(res, check.status, { ok: false, code: check.code, key: item.key, message: check.message });
        }
      }
      // 1.0.19 G6：批量写同样做版本校验。任一条 ifMatch（客户端据此发 If-Match
      // 头）过期则整批不写，返回 409 {code:'conflict'} 与当前版本 etag（与单键
      // PUT 同口径）；新建条目没有 ifMatch，不做比对。
      for (const item of items) {
        if (typeof item.ifMatch !== 'string' || !item.ifMatch) continue;
        const current = await readOne(item.key);
        if (!current || normalizeTag(item.ifMatch) !== normalizeTag(current.etag)) {
          return json(res, 409, {
            ok: false,
            code: 'conflict',
            key: item.key,
            message: '内容已被更新，请重新载入后保存',
            currentEtag: current ? `"${current.etag}"` : null,
          });
        }
      }
      const results = [];
      for (const item of items) {
        try {
          results.push({ key: item.key, ...(await writeOne(item.key, item.value)) });
        } catch (err) {
          return json(res, err.status || 400, { ok: false, code: err.code || 'invalid_value', key: item.key, message: err.message });
        }
      }
      return json(res, 200, { ok: true, items: results });
    }

    // List: GET /api/v1/kv?pattern=cal:default:evt:*  (prefix= also accepted)
    if (req.method === 'GET' && pathname === '/api/v1/kv') {
      const rawPattern = url.searchParams.get('pattern') || '';
      const prefix = (url.searchParams.get('prefix') || rawPattern.replace(/\*+$/, ''));
      // 0.6.13 B：事件读取（cal:<id>:evt: 前缀）走这里，支持条件请求。
      return sendJsonEtag(req, res, json, 200, { ok: true, items: await listByPrefix(prefix) });
    }

    const key = decodeURIComponent(pathname.slice('/api/v1/kv/'.length));
    if (!keyAllowed(key)) return json(res, 400, { ok: false, code: 'invalid_key' });

    if (req.method === 'GET') {
      const found = await readOne(key);
      if (!found) return json(res, 404, { ok: false, code: 'not_found' });
      // `kv-rest.js` treats a one-key `{value}` payload as the value itself
      // (M2 §6.1 contract: GET /kv/<key> -> value). Keep the ETag header for
      // optimistic writes.
      return json(res, 200, { value: found.value }, { ETag: `"${found.etag}"` });
    }

    if (req.method === 'PUT') {
      let body;
      try {
        body = await readBody(req);
      } catch (err) {
        return json(res, err.status || 400, { ok: false, code: 'invalid_request', message: err.message });
      }
      const current = await readOne(key);
      const ifMatch = req.headers['if-match'];
      if (ifMatch != null) {
        if (!current || normalizeTag(ifMatch) !== normalizeTag(current.etag)) {
          // 1.0.19 G6：REST KV 的版本冲突用 409（CalDAV 的 If-Match 仍是
          // RFC 要求的 412，由 dav 模块处理，不走这里）。
          return json(res, 409, {
            ok: false,
            code: 'conflict',
            message: '内容已被更新，请重新载入后保存',
            currentEtag: current ? `"${current.etag}"` : null,
          });
        }
      }
      let result;
      try {
        result = await writeOne(key, body);
      } catch (err) {
        return json(res, err.status || 400, { ok: false, code: err.code || 'invalid_value', message: err.message });
      }
      return json(res, result.created ? 201 : 200, { ok: true, key, etag: `"${result.etag}"`, calendarId: result.calendarId }, { ETag: `"${result.etag}"` });
    }

    if (req.method === 'DELETE') {
      const current = await readOne(key);
      const ifMatch = req.headers['if-match'];
      if (ifMatch != null && (!current || normalizeTag(ifMatch) !== normalizeTag(current.etag))) {
        return json(res, 409, { ok: false, code: 'conflict', message: '内容已被更新，请重新载入后保存' });
      }
      let deleted;
      try {
        deleted = await deleteOne(key, currentContext()?.userId || null);
      } catch (err) {
        return json(res, err.status || 400, { ok: false, code: err.code || 'invalid_value', message: err.message });
      }
      return deleted ? json(res, 200, { ok: true }) : json(res, 404, { ok: false, code: 'not_found' });
    }

    return json(res, 405, { ok: false, code: 'method_not_allowed' });
  }

  return { handle };
}
