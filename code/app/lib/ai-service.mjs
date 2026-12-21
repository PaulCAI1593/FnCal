// 0.3.0 P3：AI 侧服务层（REST `/api/ai/v1/*` 与 MCP `/mcp` **共用**）。
//
// 存在理由：P2 把「取日历 / 取事件 / 取单条 / 空闲 / 建改删 → 提案或直写」全写在
// `api/ai-rest.mjs` 里，P3 的 MCP 工具要一模一样的语义。如果再写一份，
// 授权判定会出现第二条路径（P1 定的硬线：三档比较只许在 `lib/ai-grants.mjs`）。
// 所以这里把**服务语义**抽出来：REST 与 MCP 都只做「解析输入 → 调这里 → 组装输出」，
// 本模块不碰 HTTP（不写 header、不读 req），也不做 JSON-RPC。
//
// 约定：
//   - `ctx = { userId, credential, nowMs, action }`，`ctx.action` 由本模块写入（审计用）；
//   - 「不可见 / 不存在 / 窗外 / 别人日历」一律返回 `null`，由调用方映射成
//     404（REST）或 `isError`（MCP）——本模块不返回「看起来像权限」的错误；
//   - 三档判定只调 `ai-grants` 的 `isReadable/isWritable/grantLevel/canDelete`，
//     本文件里没有 `'read'|'write'|'hidden'` 的比较。

import { randomUUID } from 'node:crypto';

import {
  DELETE_MODE_TRASH,
  NOT_FOUND_BODY,
  WRITE_MODE_DIRECT,
  canAgentApprove,
  canDelete,
  canTagWrite,
  deleteModeOf,
  fieldVisible,
  grantLevel,
  isReadable,
  isWritable,
  isWithinWindow,
  maskEventForCredential,
  proposalEffectiveStatus,
  windowBounds,
  writeModeOf,
} from './ai-grants.mjs';
import { tagErrorOf, tagProposalCard } from './ai-store.mjs';
import { busyIntervals, dateDigitsInZone, eventFromIcs, eventToIcs, eventsOf, lunarOccurrencesInRange, lunarSlotOccurrences, matchesTimeRange, proposalFieldsOfIcs, taskFromIcs, taskToIcs, uidOf } from './ical.mjs';
// 0.8.40：农历系列在 MCP 读端点要按区间逐次返回，判定规则与网页 lunar-repeat.js 同口径。
import { lunarInfoOf } from './lunar.mjs';
// 0.8.37（任务书 §A）：MCP 的「重复 + 农历」参数与对外形态只在这一层映射，
// REST 与 MCP 写出来的 ICS 必须与网页导出的一致。
import {
  AiInputError,
  applyLunarFields,
  lunarRuleViewOf,
  lunarViewOf,
  parseLunarRequest,
  parseRecurrenceRequest,
  recurrenceViewOf,
} from './ai-model.mjs';
// 0.8.37（任务书 §B）：任务「完成即推进」与网页 task-repeat.js 同口径。
import { nextTaskDue, taskRepeats } from './task-repeat.mjs';
import {
  archivedOccurrenceIcs,
  archivedOccurrenceRecord,
  completionStamp,
  nextOccurrenceRecord,
} from './task-archive.mjs';
// 0.8.0（任务书 §十）：年度总结与网页共用同一份统计与文案。
import { annualSummarySentence, buildAnnualReviewData } from './annual-review.mjs';
import { collectAnnualEvents, loadExpander, yearRange, YEAR_MAX, YEAR_MIN } from './annual-collect.mjs';
import {
  applyTagToSummary,
  categoryTagName,
  normalizeTagEmoji,
  normalizeTagName,
  tagCategoryLabel,
} from './tags.mjs';
import { EVENT_COLOR_KEYS, EVENT_COLOR_PALETTE, normalColorValue } from './colors.mjs';

export const DAY_MS = 24 * 60 * 60 * 1000;
/** 事件 UID：字母数字开头，允许 `._-@`，总长 ≤255（与 store 的文件名约束一致）。 */
export const UID_RE = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,254}$/;
/**
 * 1.0.18：MCP 搜索筛选用的调色板键（与网页 `web/src/js/colors.js` 的 EVENT_COLORS 同口径）。
 * `colors` 入参只收这 9 个键；记录自身的颜色（手动色或日历色）再反查成键。
 */
/** 1.0.22（E4）：色表统一到 colors.mjs，这里只导出键清单给调用方。 */
export const SEARCH_COLOR_KEYS = EVENT_COLOR_KEYS;
const SEARCH_HEX_TO_KEY = new Map(EVENT_COLOR_KEYS.map((key) => [EVENT_COLOR_PALETTE[key], key]));

/**
 * 把记录上的颜色值归一成调色板键：已是键（忽略大小写）返回键；是调色板色值（#rrggbb）返回键；
 * 其它（自定义色、8 位带透明度色值、空）返回 ''。与网页 `paletteKey` / `colorKeyOfHex` 一致。
 */
function searchColorKey(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw) return '';
  if (SEARCH_COLOR_KEYS.includes(raw)) return raw;
  if (!/^#[0-9a-f]{6}$/.test(raw)) return '';
  return SEARCH_HEX_TO_KEY.get(raw) || '';
}

/**
 * 1.0.22（E4）：MCP 写事件 / 任务时的手动颜色入参 → 模型字段。
 * - `undefined`：不改；
 * - `null` 或空串：清除手动色（colorOverride=false，去掉 color），恢复跟随日历色；
 * - 其它：必须是 9 个调色板键或 #RRGGBB / #RRGGBBAA，落盘时键名归一成 hex；非法值报参数错误。
 */
function applyColorParam(model, body) {
  if (!body || body.color === undefined) return;
  if (body.color === null || body.color === '') {
    model.colorOverride = false;
    delete model.color;
    return;
  }
  const value = normalColorValue(String(body.color));
  if (!value) {
    throw invalidError('color', 'color 只接受 9 个调色板键（blue / indigo / violet / pink / red / orange / green / teal / graphite）或 #RRGGBB / #RRGGBBAA');
  }
  model.color = value;
  model.colorOverride = true;
}
/** 事件写入允许的草稿字段（结构化写法）；缺 `ics` 时用它生成 iCalendar。 */
const DRAFT_FIELDS = Object.freeze([
  'uid', 'title', 'start', 'end', 'allDay', 'location', 'description', 'note', 'status', 'timezone',
]);

export function invalidError(field, message) {
  return Object.assign(new Error(message || '参数不合法'), { code: 'invalid', status: 400, field });
}

/* ------------------------------------------- 0.4.19：批量决策（REST 与 MCP 共用） */

/**
 * 0.4.12 / 0.4.19：批量决策一次最多 100 条（再多应分页，避免一个请求写太久）。
 * 网页端 `POST /api/v1/ai/proposals/batch` 与 MCP `decide_proposals` 用同一个上限。
 */
export const BATCH_MAX_IDS = 100;

/**
 * 0.4.12：把 store 单条决策抛出的错误映射成批量结果里的失败码。
 * 能对应的沿用既有语义（`not_found` / `expired` / `conflict` / `calendar_missing`），
 * 对不上的回 `failed`，并把原始 `message`/`reason` 带回去，便于前端汇总。
 */
export function decisionCodeOf(err) {
  if (!err) return 'failed';
  if (err.code === 'conflict') {
    return err.reason === 'expired' ? 'expired' : 'conflict';
  }
  if (err.code === 'missing_calendar') return 'calendar_missing';
  if (err.code === 'invalid') return 'invalid';
  if (err.code === 'forbidden') return 'forbidden';
  return 'failed';
}

/**
 * 0.4.19（M4 §1 S6 / §2 硬规则 3–5）：批量决策的**唯一**判定与循环。
 *
 * 抽到服务层的理由：网页端批量（`api/ai.mjs` 的 `proposals/batch`）与 MCP
 * `decide_proposals` 的 `all` 模式必须同一套「上限 / 非空 / 逐条不中断 / 部分失败汇总」，
 * 任何一处再写一遍就会分叉。本函数只负责批量层判定：**逐条怎么决策仍由 `decideOne` 提供**
 * （REST 用回收站感知的受理、MCP 用带凭据闸门的 agentDecide），它不是第二套授权判定。
 *
 * @param {(id: string) => Promise<object|null>} decideOne 单条决策；返回 `{missing:true}` 或结果
 * @param {(entry: object, action: string) => void} [onItem] 每条之后回调（逐条审计用）
 */
export async function runProposalBatch({ action, ids, decideOne, onItem = null } = {}) {
  if (action !== 'accept' && action !== 'reject') {
    throw invalidError('action', 'action 必须是 accept 或 reject');
  }
  if (!Array.isArray(ids) || ids.length === 0) {
    throw invalidError('ids', 'ids 必须是非空数组');
  }
  if (ids.length > BATCH_MAX_IDS) {
    throw invalidError('ids', `一次最多 ${BATCH_MAX_IDS} 条`);
  }
  const results = [];
  for (const rawId of ids) {
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    let entry;
    if (!id) {
      entry = { id: rawId === undefined ? null : rawId, ok: false, code: 'invalid', message: 'id 必须是非空字符串' };
    } else {
      try {
        const outcome = await decideOne(id);
        if (outcome && outcome.missing) {
          entry = { id, ok: false, code: 'not_found', message: '提案不存在' };
        } else {
          entry = { id, ok: true, status: outcome && outcome.status ? outcome.status : '' };
        }
      } catch (err) {
        entry = { id, ok: false, code: decisionCodeOf(err), message: (err && err.message) || '决策失败' };
        if (err && err.reason) entry.reason = err.reason;
        if (err && err.code === 'conflict' && err.details) entry.details = err.details;
      }
    }
    results.push(entry);
    if (typeof onItem === 'function') {
      try {
        onItem(entry, action);
      } catch {
        /* 逐条审计失败不能中断批量 */
      }
    }
  }
  const okCount = results.filter((item) => item.ok).length;
  return { total: results.length, ok: okCount, failed: results.length - okCount, results };
}

/**
 * 写请求被拒的四种原因，各给一句**可操作**的话（0.3.6 缺陷 1 的修复）。
 *
 * 修前三种原因共用一句「未找到该日历：它可能不存在、不在你的时间窗口内，或对你的凭据不可见」，
 * 于是「用户自己可见、只是档位为只读」的日历也会被告知「不存在/不可见」——用户无从下手。
 * 文案逐字定稿，`/mcp` 工具结果原样使用，`/api/ai/v1/*` 复用同一份常量。
 *
 * `not-found` 必须同时覆盖「不可见」与「不存在」：两者逐字相同，不向外证明存在性。
 */
export const WRITE_REJECT_TEXT = Object.freeze({
  'not-writable': '该日历只有「只读」权限：请在 FnCal 的 AI 凭据里把这个日历改成「读写」后再试。',
  'out-of-window': '这个时间在你的凭据时间窗外：请在 FnCal 里放宽这个凭据的时间窗，或换一个窗口内的时间。',
  'not-found': '未找到该日历：它可能不存在，或对你的凭据不可见。',
  'bad-range': '结束时间必须晚于开始时间。',
});

/** 结构化拒绝：带 `code: 'write_reject'` 与 `reason`，由 REST / MCP 各自映射。 */
export function writeReject(reason) {
  const key = Object.prototype.hasOwnProperty.call(WRITE_REJECT_TEXT, reason) ? reason : 'not-found';
  return Object.assign(new Error(WRITE_REJECT_TEXT[key]), { code: 'write_reject', reason: key, status: 400 });
}

/**
 * 结束时间早于开始时间 = 数据错误（0.3.6 缺陷 1 附带校验：此前 `end < start` 能生成提案）。
 * 全天事件的 `end` 是「次日零点」（exclusive），不适用此判定；零长事件（`end === start`）允许。
 */
export function isBadRange(event) {
  if (!event || event.allDay) return false;
  if (!Number.isFinite(event.start) || !Number.isFinite(event.end)) return false;
  return event.end < event.start;
}

export function isoOf(ms) {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** `Authorization: Bearer <token>` → token；不合法返回 ''（绝不回落到 cookie/Basic）。 */
export function parseBearer(headerValue) {
  if (typeof headerValue !== 'string') return '';
  const match = /^Bearer\s+(\S+)$/i.exec(headerValue.trim());
  return match ? match[1] : '';
}

/** 跨日历合并忙区间（半开、就地合并重叠/相邻）。 */
export function mergeBusy(intervals) {
  const sorted = intervals
    .filter((pair) => Array.isArray(pair) && Number.isFinite(pair[0]) && Number.isFinite(pair[1]) && pair[1] > pair[0])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out = [];
  for (const [start, end] of sorted) {
    const last = out[out.length - 1];
    if (last && start <= last[1]) {
      last[1] = Math.max(last[1], end);
    } else {
      out.push([start, end]);
    }
  }
  return out;
}

/**
 * 半开区间相交判定（与 `isWithinWindow` 同一口径，含零长事件例外）。
 * 列表/单取要同时满足「在请求范围内」与「在凭据窗内」，两个判定都保留：
 * 范围已收在窗内，但窗口语义（零长事件端点算可见）以 `isWithinWindow` 为准。
 */
function overlapsRange(start, end, rangeStart, rangeEnd) {
  if (!Number.isFinite(start)) return false;
  const e = Number.isFinite(end) ? end : start;
  if (e === start) return start >= rangeStart && start <= rangeEnd;
  return e > rangeStart && start < rangeEnd;
}

/** 生成 iCalendar 并**锁死 UID**（对象文件名 = UID，与 DAV PUT 同一约束）。 */
function icsForUid(draft, uid) {
  const text = eventToIcs({ ...draft, id: uid, uid });
  return text.replace(/^UID:[^\r\n]*/m, `UID:${uid}`);
}

export function createAiService({
  aiStore = null,
  trash = null,
  health = null,
  // 0.7.0：标签注册表（AI 侧读写同一份；未装配时 create/update 的 tag 入参直接报参数错误）。
  tags: tagStore = null,
  // 0.8.0：读用户的主题色（年度总结卡片的重点色）；未装配时回落默认色。
  readAccent = null,
  now = () => Date.now(),
} = {}) {
  if (!aiStore) throw new Error('createAiService 需要 aiStore');

  /* --------------------------------------------------------------- 实例开关 */

  /**
   * 实例是否对外提供 AI 能力。
   * `ai.status === 'failed'`（迁移里 AI 集合失败）或 `settings.enabled === false`
   * 都算「没有这个功能」——调用方据此回 404，不对外证明它存在。
   */
  async function availability() {
    const snapshot = typeof health === 'function' ? health() : null;
    const status = snapshot && snapshot.ai && snapshot.ai.status ? String(snapshot.ai.status) : 'unknown';
    if (status === 'failed') return { ok: false, reason: 'ai-failed' };
    let settings = null;
    try {
      settings = await aiStore.readSettings();
    } catch {
      // 设置读不出来 = 不对外承认有这功能（比 500 安全）。
      return { ok: false, reason: 'settings-unreadable' };
    }
    if (settings && settings.enabled === false) return { ok: false, reason: 'disabled' };
    return { ok: true };
  }

  /**
 * 0.8.28：年度总结要用、且**网页侧读同一份 settings** 的三项。
   *
   * - `weekStartsOn`：0 = 周日开头，1 = 周一开头；
   * - `visibleCalendarIds`：侧栏的显式可见清单（非空则只认这份，空则看每个日历自己的 `visible`）；
   * - `accentColor`：卡片重点色。
   *
   * 读不到/未装配 `readAccent` 一律回落「周日开头 + 无显式清单 + 默认色」，不抛错。
   */
  async function annualUserSettings(ctx) {
    const fallback = { accentColor: null, weekStartsOn: 0, visibleCalendarIds: [] };
    if (typeof readAccent !== 'function') return fallback;
    try {
      const settings = await readAccent(ctx.userId);
      if (!settings) return fallback;
      return {
        accentColor: typeof settings.accentColor === 'string' && settings.accentColor ? settings.accentColor : null,
        weekStartsOn: settings.weekStartsOn === 1 ? 1 : 0,
        visibleCalendarIds: Array.isArray(settings.visibleCalendarIds)
          ? settings.visibleCalendarIds.filter((id) => typeof id === 'string' && id !== '')
          : [],
      };
    } catch {
      return fallback;
    }
  }

  /**
   * 与网页 `store.isCalendarVisible` **同一条**规则（0.8.28）：显式清单非空 → 只认清单；
   * 空 → 看日历自己的开关（`visible !== false`）。
   */
  function calendarVisibleFor(meta, visibleCalendarIds) {
    const picked = Array.isArray(visibleCalendarIds) ? visibleCalendarIds : [];
    const id = meta && meta.id ? String(meta.id) : '';
    if (picked.length) return picked.includes(id);
    return !meta || meta.visible !== false;
  }

  /* ---------------------------------- 0.8.28：年度总结的点名日历 */

  /** `calendars` 最多 20 个（与 `list_events` 的 `tags` 同一个上限口径）。 */
  const ANNUAL_CALENDAR_MAX = 20;

  /**
   * 取出调用方点名的日历名称/id（`calendars` 数组优先，兼容单个 `calendar` 字符串）。
   * 只保留非空字符串；去首尾空白。参数没给 → 空数组（走默认口径）。
   */
  function requestedCalendarNames({ calendars, calendar } = {}) {
    const raw = calendars !== undefined && calendars !== null ? calendars : calendar;
    if (raw === undefined || raw === null) return [];
    const list = Array.isArray(raw) ? raw : [raw];
    const names = [];
    for (const item of list) {
      if (typeof item !== 'string') continue;
      const name = item.trim();
      if (name) names.push(name);
    }
    return names;
  }

  /**
   * 按「id 精确 → displayName 精确 → displayName 去空白/忽略大小写」解析点名日历。
   * 同名多个日历**全部计入**；一个都解析不到 → 记进 `missing`（不区分「不存在」与「无权限」）。
   */
  function resolveRequestedCalendars(readable, names) {
    if (names.length > ANNUAL_CALENDAR_MAX) {
      throw invalidError('calendars', `最多 ${ANNUAL_CALENDAR_MAX} 个日历`);
    }
    const picked = [];
    const seen = new Set();
    const missing = [];
    for (const name of names) {
      const lower = name.trim().toLowerCase();
      const byId = readable.filter((meta) => String(meta.id) === name);
      // `listCalendars` 对外统一用 `name`（= displayName || name || id），这里跟着它比。
      const byExactName = byId.length
        ? byId
        : readable.filter((meta) => String(meta.name || '') === name);
      const matched = byExactName.length
        ? byExactName
        : readable.filter((meta) => String(meta.name || '').trim().toLowerCase() === lower);
      if (!matched.length) {
        missing.push(name);
        continue;
      }
      for (const meta of matched) {
        if (seen.has(meta.id)) continue;
        seen.add(meta.id);
        picked.push(meta);
      }
    }
    return { picked, missing };
  }

  /* --------------------------------------------------------------- 读事件 */

  /**
   * 事件对外形态（先按字段掩码删键，再返回）。
   *
   * `uid` 必须由调用方传入：`parseICS()` 只用 UID 做分组键，**不会把 uid 放进事件对象**
   * （`app/vendor/ical/ics.js:388-445`），所以解析出来的 event 上没有 uid 可用。
   */
  function eventPayload(credential, event, calendarId, uid) {
    const payload = {
      uid: String(uid || event.uid || event.id || ''),
      calendarId,
      title: event.title || '',
      start: isoOf(event.start),
      end: isoOf(event.end),
      allDay: Boolean(event.allDay),
      allDayDate: event.allDay && event.startDate ? event.startDate : null,
      allDayEndDate: event.allDay && event.endDate ? event.endDate : null,
      status: event.status || 'CONFIRMED',
      // 0.8.40：农历重复也是重复系列（对外 recurring 必须为 true，否则客户端当成单次）。
      recurring: Boolean(event.recurrence || event.rruleRaw || event.lunarRule),
      busy: String(event.transp || '').toUpperCase() !== 'TRANSPARENT' && String(event.status || '').toUpperCase() !== 'CANCELLED',
    };
    // 0.8.40：农历各次的身份 = 该次开始毫秒（与 store.js 的 `<seriesId>::<ms>` 同口径）。
    if (Number.isFinite(event.recurrenceId)) payload.recurrenceId = event.recurrenceId;
    // 0.8.37（任务书 §A3）：每个实例都带自己的农历日；规则与公历重复没有时为 null。
    // 都是新增键：老客户端忽略未知键，字段掩码只裁 location/description/attendees。
    payload.lunar = lunarViewOf(event.start);
    payload.lunarRule = lunarRuleViewOf(event);
    payload.recurrence = recurrenceViewOf(event.recurrence);
    if (event.location) payload.location = event.location;
    if (event.description) payload.description = event.description;
    const guests = Array.isArray(event.guests) ? event.guests : [];
    if (guests.length) {
      payload.attendees = guests.map((guest) => {
        const entry = { name: String((guest && guest.name) || ''), email: String((guest && guest.email) || '') };
        if (guest && guest.status) entry.status = String(guest.status);
        return entry;
      });
    }
    return maskEventForCredential(credential, payload);
  }

  /**
   * 任务对外形态（0.8.37 §B）。与 `eventPayload` 同风格：日期一律 ISO，全天任务
   * 另给 `allDayDate`；`notes` 受凭据的「备注」字段掩码约束（与事件 description 同一条）。
   */
  function taskPayload(credential, task, calendarId, fileUid) {
    const due = Number.isFinite(task.due) ? task.due : null;
    // 对外 `uid` 一律用**文件 uid**（与 `eventPayload` 同源）：CalDAV 允许资源名与 ICS
    // UID 不同（外部客户端常写 `<name>@<host>`），若把 ICS 里的 UID 当 uid 返回，客户端
    // 拿它回头调 get_task / update_task 就会「未找到该任务」（存储层只认文件名）。
    // ICS 原始 UID 另给 `davUid`，不占用 `uid`。
    const davUid = String(task.uid || '').trim();
    const uid = String(fileUid || '').trim()
      || davUid.replace(/@[^@\s]+$/, '')
      || String(task.id || '').trim();
    const payload = {
      uid,
      calendarId,
      title: task.title || '',
      due: due === null ? null : isoOf(due),
      allDay: Boolean(task.allDay),
      allDayDate: task.allDay && task.dueDate ? task.dueDate : null,
      done: Boolean(task.done),
      status: task.done ? 'COMPLETED' : 'NEEDS-ACTION',
      recurring: taskRepeats(task),
      lunar: due === null ? null : lunarViewOf(due),
      lunarRule: lunarRuleViewOf(task),
      recurrence: recurrenceViewOf(task.recurrence),
    };
    // 客户端写的 UID 与 FnCal 的规范写法（`<文件 uid>@caldav.local`）不同时留下原值，
    // 便于客户端认回自己的任务；不参与定位。
    if (davUid && uid && davUid !== `${uid}@caldav.local`) payload.davUid = davUid;
    const masked = maskEventForCredential(credential, { description: task.notes || '' });
    if (masked.description) payload.notes = task.notes;
    return maskEventForCredential(credential, payload);
  }

  /* --------------------------------------------------------------- 标签 */

  /** CATEGORIES 值按未转义逗号拆分（iCal 用 `\,` 表示字面逗号）。 */
  function splitCategoryLine(value) {
    const out = [];
    let buf = '';
    const text = String(value || '');
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (ch === '\\' && i + 1 < text.length) {
        buf += text[i + 1];
        i += 1;
        continue;
      }
      if (ch === ',') {
        if (buf.trim()) out.push(buf.trim());
        buf = '';
        continue;
      }
      buf += ch;
    }
    if (buf.trim()) out.push(buf.trim());
    return out;
  }

  /**
   * 从 ICS 原文取标签字段。列表路径对每个对象都要跑一次，这里不整份解析，
   * 只展开折行后取 `X-FNCAL-TAG` 与第一行 `CATEGORIES`。
   */
  function tagFieldsOfText(text) {
    const unfolded = String(text || '').replace(/\r?\n[ \t]/g, '');
    const out = {};
    const tagLine = /^X-FNCAL-TAG:(.*)$/im.exec(unfolded);
    if (tagLine && tagLine[1].trim()) out.tagId = tagLine[1].trim();
    const catLine = /^CATEGORIES:(.*)$/im.exec(unfolded);
    if (catLine) {
      const names = splitCategoryLine(catLine[1]);
      if (names.length) out.categories = names;
    }
    return out;
  }

  /** 标签筛选：`wanted` 里任一项（id / 名称 / `emoji 名称`）命中即保留；空数组 = 不筛。 */
  function tagMatches(fields, wanted) {
    if (!Array.isArray(wanted) || !wanted.length) return true;
    const first = Array.isArray(fields.categories) ? fields.categories[0] : '';
    // 0.7.1 H/I：导出值可能是 `🎉 年会`，筛选按名称比较，emoji 不影响命中。
    const name = categoryTagName(first);
    return wanted.some((ref) => (fields.tagId && fields.tagId === ref) || (name && name === ref));
  }

  /* ------------------------------------------- 1.0.18：搜索筛选（与网页搜索框同口径） */

  /** `colors` 入参：调色板键数组；空/缺省 = 不筛；不认识的键报参数错误。 */
  function requestedColorKeys(input) {
    if (input === undefined || input === null) return [];
    const list = Array.isArray(input) ? input : [input];
    const keys = [];
    for (const item of list) {
      const raw = String(item ?? '').trim().toLowerCase();
      if (!raw) continue;
      if (!SEARCH_COLOR_KEYS.includes(raw)) {
        throw invalidError('colors', `colors 只接受调色板键：${SEARCH_COLOR_KEYS.join(' / ')}`);
      }
      if (!keys.includes(raw)) keys.push(raw);
    }
    return keys;
  }

  /**
   * 记录实际显示颜色对应的调色板键（网页 `effectiveColorKeys` 同口径）：
   * 手动指定颜色（colorOverride）时只算自己的；否则自己的颜色与日历颜色都算。
   */
  function searchColorKeysOf(record, calendarColor) {
    const own = searchColorKey(record && record.color);
    if (record && record.colorOverride) return own ? [own] : [];
    const keys = [];
    if (own) keys.push(own);
    const inherited = searchColorKey(calendarColor);
    if (inherited && !keys.includes(inherited)) keys.push(inherited);
    return keys;
  }

  function colorFilterMatches(keys, wanted) {
    if (!wanted.length) return true;
    return keys.some((key) => wanted.includes(key));
  }

  /* ------------------------------------------- 1.0.22：来源筛选（个人 / 共享） */

  /** `source` 入参：personal / shared；空/缺省 = 不筛；其它值报参数错误。 */
  function requestedSource(input) {
    if (input === undefined || input === null) return '';
    if (typeof input !== 'string') throw invalidError('source', 'source 只接受 personal 或 shared');
    const value = input.trim().toLowerCase();
    if (!value) return '';
    if (value !== 'personal' && value !== 'shared') {
      throw invalidError('source', 'source 只接受 personal 或 shared');
    }
    return value;
  }

  /** 日历算共享：已接受的共享日历，或自有日历带至少一个本地账号成员。 */
  function sourceCalendarIsShared(meta) {
    if (!meta) return false;
    if (meta.shared === true) return true;
    const shares = Array.isArray(meta.shares) ? meta.shares : [];
    return shares.some((item) => item && typeof item === 'object' && String(item.uid || '').trim());
  }

  /** 个人日历里的日程算共享：带其他本地账号参与人（pending / accepted；排除 declined、外部邮箱、灰名）。 */
  function sourceEventIsShared(record, selfUid = '') {
    const guests = Array.isArray(record && record.guests) ? record.guests : [];
    const organizerUid = record && record.organizer && typeof record.organizer.uid === 'string'
      ? record.organizer.uid.trim()
      : '';
    const ownUid = String(selfUid ?? '').trim();
    return guests.some((guest) => {
      if (!guest || typeof guest !== 'object') return false;
      const uid = typeof guest.uid === 'string' ? guest.uid.trim() : '';
      if (!uid) return false;
      if (typeof guest.email === 'string' && guest.email.trim()) return false;
      if (organizerUid && uid === organizerUid) return false;
      if (ownUid && uid === ownUid) return false;
      const status = guest.status || 'needs-action';
      return status === 'needs-action' || status === 'accepted';
    });
  }

  /**
   * 关键词匹配文本（网页 hay 同口径）：事件 = 标题 / 地点 / 描述，任务 = 标题 / 备注；
   * 但只拼入凭据字段掩码允许返回的字段，避免用关键词反推被掩码的内容。
   */
  function searchHayOf(credential, parts) {
    return parts
      .filter((part) => !part.field || fieldVisible(credential, part.field))
      .map((part) => String(part.text ?? ''))
      .join('\n')
      .toLowerCase();
  }

  /* ------------------------------------------- 1.0.18：搜索结果排序与前十条 */

  const LIST_DEFAULT_LIMIT = 10;
  const LIST_MAX_LIMIT = 100;

  /** `limit` 入参：1–100 的整数，缺省 10（返回前十条）。 */
  function listLimitOf(limit) {
    if (limit === undefined || limit === null) return LIST_DEFAULT_LIMIT;
    const n = Number(limit);
    if (!Number.isInteger(n) || n < 1 || n > LIST_MAX_LIMIT) {
      throw invalidError('limit', `limit 必须是 1–${LIST_MAX_LIMIT} 的整数`);
    }
    return n;
  }

  /** 关键词相关度（网页 `matchRank` 同口径）：标题前缀 0，标题包含 1，其余 2。 */
  function searchTitleRank(title, keyword) {
    const text = String(title ?? '').toLowerCase();
    if (text.startsWith(keyword)) return 0;
    if (text.includes(keyword)) return 1;
    return 2;
  }

  /**
   * 带关键词时的结果排序（网页搜索同口径）：相关度优先；同为「现在或未来」
   * （结束时刻 > 现在）的排在已过去之前；未来按时间正序，过去按时间倒序。
   */
  function sortSearchHits(items, keyword, nowMs, timeOf) {
    items.sort((a, b) => {
      const ra = searchTitleRank(a.title, keyword);
      const rb = searchTitleRank(b.title, keyword);
      if (ra !== rb) return ra - rb;
      const ta = timeOf(a);
      const tb = timeOf(b);
      const au = ta.end > nowMs;
      const bu = tb.end > nowMs;
      if (au !== bu) return au ? -1 : 1;
      const diff = au ? ta.start - tb.start : tb.start - ta.start;
      return (Number.isFinite(diff) ? diff : 0) || String(a.uid).localeCompare(String(b.uid));
    });
  }

  /**
   * 标签存在性判定（网页 `tagForRecord` 同口径）：ID 在注册表里，或首行分类名
   * 匹配注册表里的标签名，才算挂了标签；未登记的旧分类名不算。
   */
  async function tagPresenceMatcher(ctx) {
    if (!tagStore) return () => false;
    let rows = [];
    try {
      const data = await aiStore.withUser(ctx.userId, () => tagStore.list());
      rows = Array.isArray(data && data.tags) ? data.tags : [];
    } catch {
      rows = [];
    }
    const ids = new Set();
    const names = new Set();
    for (const tag of rows) {
      if (!tag) continue;
      if (tag.id) ids.add(String(tag.id));
      if (tag.name) names.add(String(tag.name));
    }
    return (fields) => {
      if (fields && fields.tagId && ids.has(String(fields.tagId))) return true;
      const first = fields && Array.isArray(fields.categories) ? fields.categories[0] : '';
      const name = categoryTagName(first);
      return Boolean(name && names.has(name));
    };
  }

  /**
   * `tag` 入参三种含义：`undefined` 未指定（不改）、空串 null（清空）、
   * 名称或 id（写成 CATEGORIES + X-FNCAL-TAG）。
   */
  async function resolveTagRef(ref, ctx) {
    if (ref === undefined) return undefined;
    if (!tagStore) throw invalidError('tag', '标签功能未启用');
    const raw = String(ref ?? '').trim();
    if (!raw) return null;
    // 0.7.0：注册表落在用户级 KV 里，读它需要请求上下文——MCP/REST 都从凭据拿 userId。
    const tag = await aiStore.withUser(ctx.userId, () => tagStore.resolve(raw));
    if (!tag) throw invalidError('tag', `标签「${raw}」不存在`);
    return tag;
  }

  /** 0.7.1 K.2：取记录原先挂的标签（换/取消标签时用来剥旧 emoji）。 */
  async function previousTagById(tagId, ctx) {
    const id = String(tagId ?? '').trim();
    if (!tagStore || !id) return null;
    try {
      return await aiStore.withUser(ctx.userId, () => tagStore.resolve(id));
    } catch {
      return null;
    }
  }

  async function withTag(ics, ref, ctx) {
    const tag = await resolveTagRef(ref, ctx);
    if (tag === undefined) return { ics, tag: undefined };
    // 0.7.0 标签写入对事件与任务都走这里：VTODO 必须用 taskFromIcs/taskToIcs
    // 往返，eventFromIcs 只解析 VEVENT，会把任务重写成空事件并丢掉到期日/备注。
    const isTask = /^BEGIN:VTODO\s*$/m.test(String(ics));
    const model = isTask ? taskFromIcs(ics) : await eventFromIcs(ics);
    const next = { ...model };
    // 0.7.1 K：分类只写标签名；标题补/换/删 emoji 前缀（AI 传纯名称即可）。
    const prevTag = await previousTagById(model.tagId, ctx);
    if (tag) {
      next.tagId = tag.id;
      next.categories = [tagCategoryLabel(tag)];
      next.title = applyTagToSummary(model.title, tag, prevTag);
    } else {
      next.tagId = '';
      next.categories = [];
      next.title = applyTagToSummary(model.title, null, prevTag);
    }
    // 0.7.0：改标签要重排 ICS，但 UID 必须**逐字**保留——`eventToIcs()` 会给裸 id
    // 补 `@caldav.local`（M3.9 导出规则），而对象文件名用的是裸 UID，补域名后 store 会拒绝
    // （`app/store/file-store.mjs:53` 的 UID_RE 不含 `@`）。这里把原文的 UID 行贴回去。
    const uidLine = /^UID:(.*)$/im.exec(String(ics));
    let out = isTask ? taskToIcs(next) : eventToIcs(next);
    if (uidLine) out = out.replace(/^UID:[^\r\n]*/m, `UID:${uidLine[1].trim()}`);
    return { ics: out, tag: tag || null };
  }

  /** 把标签写进对外 payload：显式设置时给 `tag` 对象，读路径给原文里的字段。 */
  function withTagPayload(payload, fields, tag) {
    if (tag) {
      payload.tagId = tag.id;
      payload.tag = { id: tag.id, name: tag.name, emoji: tag.emoji || '' };
      payload.categories = [tagCategoryLabel(tag)];
      return payload;
    }
    if (tag === null) {
      payload.categories = [];
      return payload;
    }
    if (fields && fields.tagId) payload.tagId = fields.tagId;
    if (fields && Array.isArray(fields.categories) && fields.categories.length) {
      payload.categories = fields.categories;
    }
    return payload;
  }

  /** 凭据可见范围内的标签与数量（`list_tags`；不可见日历不计数）。 */
  async function listTags(ctx) {
    if (!tagStore) return { tags: [] };
    const metas = await aiStore.listCalendarMetasFor(ctx.userId);
    const calendarIds = (Array.isArray(metas) ? metas : [])
      .filter((meta) => meta && isReadable(ctx.credential, meta.id))
      .map((meta) => meta.id);
    // 0.7.0：注册表在用户级 KV 里，必须带请求上下文读取（MCP 没有 HTTP 上下文）。
    // 0.7.1：注册表返回 `{ groups, tags }`；`list_tags` 每条带分组名。
    const data = await aiStore.withUser(ctx.userId, () => tagStore.list({ withCounts: true, calendarIds }));
    const groups = Array.isArray(data.groups) ? data.groups : [];
    const groupName = new Map(groups.map((group) => [group.id, group.name]));
    return {
      tags: data.tags.map((tag) => ({
        id: tag.id,
        name: tag.name,
        emoji: tag.emoji || '',
        group: groupName.get(tag.groupId) || '',
        count: tag.count || 0,
      })),
    };
  }

  /* ---------------------------------------------- 0.7.11 标签写（M6 §3 / §4） */

  /**
   * 标签注册表的读写都要带请求上下文（注册表在用户级 KV 里）。
   * 注册表抛的历史错误码在这里统一翻译成 `tag_exists` / `tag_not_found` / `invalid`。
   */
  async function tagStoreCall(ctx, fn) {
    if (!tagStore) throw Object.assign(new Error('标签功能未启用'), { code: 'tag_not_found', status: 404 });
    try {
      return await aiStore.withUser(ctx.userId, fn);
    } catch (err) {
      throw tagErrorOf(err);
    }
  }

  function tagViewOf(tag) {
    return { id: tag.id, name: tag.name, emoji: tag.emoji || '' };
  }

  /** `tag` 入参：id 或名称；找不到 → 404 `tag_not_found`（不区分「无权」与「不存在」）。 */
  async function tagTargetOf(ref, ctx) {
    const raw = String(ref ?? '').trim();
    if (!raw) throw Object.assign(new Error('缺少标签 id 或名称'), { code: 'invalid', status: 400 });
    const tag = await tagStoreCall(ctx, () => tagStore.resolve(raw));
    if (!tag) throw Object.assign(new Error(`标签「${raw}」不存在`), { code: 'tag_not_found', status: 404 });
    return tag;
  }

  /** 提案模式下的标签草稿先校验一遍（不写注册表），避免把非法值存成提案。 */
  async function prepareTagDraft(ctx, { emoji, name, groupId } = {}) {
    let cleanName;
    let cleanEmoji;
    try {
      cleanName = normalizeTagName(name);
      cleanEmoji = normalizeTagEmoji(emoji);
    } catch (err) {
      throw tagErrorOf(err);
    }
    const wantedGroup = String(groupId ?? '').trim();
    if (!wantedGroup) return { emoji: cleanEmoji, name: cleanName, groupId: '' };
    const data = await tagStoreCall(ctx, () => tagStore.list());
    const group = (Array.isArray(data.groups) ? data.groups : []).find((item) => item.id === wantedGroup);
    if (!group) throw Object.assign(new Error('分组不存在'), { code: 'tag_not_found', status: 404 });
    return { emoji: cleanEmoji, name: cleanName, groupId: group.id };
  }

  function tagProposalView(proposal, ctx) {
    return {
      id: proposal.id,
      action: proposal.action,
      status: proposalEffectiveStatus(proposal, ctx.nowMs),
      tagId: proposal.tagId || null,
      createdAt: proposal.createdAt || null,
      expiresAt: proposal.expiresAt || null,
    };
  }

  /** 0.7.11：三类标签提案的卡片数据（MCP list_proposals 与网页列表共用同形状）。 */
  function tagProposalCardOf(action, before = {}, after = {}) {
    return tagProposalCard(action, before, after);
  }

  /**
   * 三件套的公共分叉：按 `canTagWrite(credential, op)` 决定「直接通过」还是「提案」。
   * 直接通过走 `tagStore` 的 create/update/remove（无第二条写规则）；
   * 提案只落 `ai-store`，注册表不动（M6 §3）。
   */
  async function tagWriteOrPropose(ctx, op, { tagId = null, before = null, after = null }, apply) {
    const mode = canTagWrite(ctx.credential, op);
    if (mode !== WRITE_MODE_DIRECT) {
      const proposal = await aiStore.createProposal(ctx.userId, {
        action: `tag_${op}`,
        credentialId: ctx.credential.id,
        tagId,
        before,
        after,
      });
      ctx.action = `tag-${op}-proposal`;
      return { ok: true, mode: 'proposal', proposal: tagProposalView(proposal, ctx) };
    }
    ctx.action = `tag-${op}`;
    const applied = await apply();
    return { ok: true, mode: 'direct', ...applied };
  }

  async function createTag(ctx, { emoji = '', name, groupId = '' } = {}) {
    const draft = await prepareTagDraft(ctx, { emoji, name, groupId });
    return tagWriteOrPropose(ctx, 'create', { after: { tag: draft } }, async () => {
      const tag = await tagStoreCall(ctx, () => tagStore.create(draft));
      return { tag: tagViewOf(tag) };
    });
  }

  async function updateTag(ctx, { tag: ref, emoji, name, groupId } = {}) {
    const current = await tagTargetOf(ref, ctx);
    const patch = {};
    if (emoji !== undefined) patch.emoji = emoji;
    if (name !== undefined) patch.name = name;
    if (groupId !== undefined) patch.groupId = groupId;
    if (!Object.keys(patch).length) throw Object.assign(new Error('没有要修改的内容'), { code: 'invalid', status: 400 });
    if (patch.name !== undefined || patch.emoji !== undefined) {
      try {
        if (patch.name !== undefined) patch.name = normalizeTagName(patch.name);
        if (patch.emoji !== undefined) patch.emoji = normalizeTagEmoji(patch.emoji);
      } catch (err) {
        throw tagErrorOf(err);
      }
    }
    if (patch.groupId !== undefined) {
      const wanted = String(patch.groupId ?? '').trim();
      if (!wanted) {
        patch.groupId = '';
      } else {
        const data = await tagStoreCall(ctx, () => tagStore.list());
        const group = (Array.isArray(data.groups) ? data.groups : []).find((item) => item.id === wanted);
        if (!group) throw Object.assign(new Error('分组不存在'), { code: 'tag_not_found', status: 404 });
        patch.groupId = group.id;
      }
    }
    const before = { emoji: current.emoji || '', name: current.name };
    // 提案 payload 的 after 只带真正要改的键（M6 §4）。
    const after = { ...patch };
    return tagWriteOrPropose(ctx, 'update', { tagId: current.id, before, after }, async () => {
      const tag = await tagStoreCall(ctx, () => tagStore.update(current.id, patch));
      return { tag: tagViewOf(tag) };
    });
  }

  async function deleteTag(ctx, { tag: ref } = {}) {
    const current = await tagTargetOf(ref, ctx);
    // 影响条数按全局注册表统计（含该凭据不可见的日历，M6 §2.1）。
    const data = await tagStoreCall(ctx, () => tagStore.list({ withCounts: true }));
    const row = (Array.isArray(data.tags) ? data.tags : []).find((item) => item.id === current.id) || null;
    const affected = row ? Number(row.count) || 0 : 0;
    const before = { emoji: current.emoji || '', name: current.name, affected };
    return tagWriteOrPropose(ctx, 'delete', { tagId: current.id, before }, async () => {
      await tagStoreCall(ctx, () => tagStore.remove(current.id));
      return { removed: { id: current.id, name: current.name }, affected };
    });
  }

  /**
   * 这个 iCalendar 对象在「凭据时间窗」里有没有落点。
   * 非递归事件用 `isWithinWindow`（与 P1 口径一致：半开区间 + 零长事件例外）；
   * 递归事件用 DAV REPORT 同一套展开判定（`matchesTimeRange`），否则一个去年开始、
   * 每周重复到未来的事件会被误判成「窗外」。
   */
  async function objectInWindow(credential, content, parsedEvents, nowMs) {
    for (const event of parsedEvents) {
      if (!Number.isFinite(event.start)) continue;
      if (event.recurrence) continue;
      const end = Number.isFinite(event.end) ? event.end : event.start;
      if (isWithinWindow(credential, event.start, end, nowMs)) return true;
    }
    const bounds = windowBounds(credential, nowMs);
    try {
      return await matchesTimeRange(content, { start: bounds.startMs, end: bounds.endMs + 1 });
    } catch {
      return false;
    }
  }

  /* --------------------------------------------------------------- 写事件 */

  /**
   * 写入的时间窗口径（M8 §4.2 + P2 §3.1「起或止落在窗外 → 404」）。
   * 全天事件的 `end` 是「次日零点」（exclusive），窗口最后一天的全天事件天然越过
   * `endMs`，所以给全天事件 24h 的端点容差——否则窗口末日的全天事件永远写不进去。
   */
  function writeWithinWindow(credential, event, nowMs) {
    const bounds = windowBounds(credential, nowMs);
    const start = Number(event.start);
    if (!Number.isFinite(start) || start < bounds.startMs) return false;
    const end = Number.isFinite(event.end) ? event.end : start;
    const limit = event.allDay ? bounds.endMs + DAY_MS : bounds.endMs;
    return end <= limit;
  }

  function buildIcs(body) {
    if (typeof body.ics === 'string' && body.ics.trim()) return body.ics;
    const hasDraft = DRAFT_FIELDS.some((field) => body[field] !== undefined);
    if (!hasDraft) throw invalidError('ics', '需要 ics 或事件字段');
    const wantedUid = body.uid === undefined || body.uid === null ? '' : String(body.uid).trim();
    if (wantedUid && !UID_RE.test(wantedUid)) throw invalidError('uid', 'uid 只允许字母数字与 . _ - @，长度 ≤255');
    const start = body.start === undefined ? NaN : Date.parse(String(body.start));
    if (!Number.isFinite(start)) throw invalidError('start', 'start 必须是 ISO 时间');
    const end = body.end === undefined ? undefined : Date.parse(String(body.end));
    if (body.end !== undefined && !Number.isFinite(end)) throw invalidError('end', 'end 必须是 ISO 时间');
    const allDay = Boolean(body.allDay);
    const draft = {
      id: wantedUid || randomUUID(),
      uid: wantedUid || randomUUID(),
      title: body.title === undefined ? '' : String(body.title).slice(0, 500),
      description: body.description === undefined ? '' : String(body.description).slice(0, 8000),
      location: body.location === undefined ? '' : String(body.location).slice(0, 500),
      start,
      end: Number.isFinite(end) ? end : start + (allDay ? 0 : 60 * 60 * 1000),
      allDay,
      status: typeof body.status === 'string' ? body.status.toUpperCase() : '',
      timezone: typeof body.timezone === 'string' ? body.timezone : undefined,
    };
    if (allDay) {
      // 0.4.12：全天日期按事件自身时区取日历日，不能读服务器本地字段
      // （`TZ=UTC` 时同一输入会写成前一天）。缺省时区按 `+08:00`。
      const zone = typeof draft.timezone === 'string' && draft.timezone.trim() ? draft.timezone.trim() : '+08:00';
      draft.startDate = dateDigitsInZone(start, zone);
      const endMs = Number.isFinite(end) && end > start ? end : start + DAY_MS;
      draft.endDate = dateDigitsInZone(endMs, zone);
    }
    return icsForUid(draft, wantedUid || draft.uid);
  }

  /**
   * 0.8.37（任务书 §A）：把 `lunar` / `recurrence` 参数写进事件模型（新建与修改共用）。
   *
   *  - `ics` 与 `lunar` 同时给 → `lunar_conflicts_ics`，不静默取舍；
   *  - `ics` 与 `recurrence` 同时给 → `invalid`（ics 自带规则，叠一层会互相覆盖）；
   *  - `lunar` 与 `recurrence` 互斥：农历规则本身用 RDATE 展开，不再写公历 RRULE；
   *  - `lunar: null` / `recurrence: null` = 清除，退回单次。
   *
   * @returns {boolean} 是否动过模型（调用方据此决定要不要重新序列化 ICS）
   */
  function applyRuleParams(model, body, { hasIcs = false } = {}) {
    const wantsLunar = body.lunar !== undefined;
    const wantsRecurrence = body.recurrence !== undefined;
    if (!wantsLunar && !wantsRecurrence) return false;
    if (hasIcs && wantsLunar) {
      throw new AiInputError(
        'lunar_conflicts_ics',
        '同时给了 ics 与 lunar。ics 里已经有重复规则时不能再加农历规则；要农历重复就只给结构化字段',
      );
    }
    if (hasIcs && wantsRecurrence) {
      throw new AiInputError('invalid', '同时给了 ics 与 recurrence；请只给一个', 'recurrence');
    }
    if (wantsLunar && body.lunar !== null && wantsRecurrence && body.recurrence !== null) {
      throw new AiInputError('invalid', '农历规则与公历重复只能二选一', 'recurrence');
    }
    const anchor = Number.isFinite(model.start) ? model.start : Date.now();
    if (wantsRecurrence) {
      const recurrence = parseRecurrenceRequest(body.recurrence, anchor);
      model.recurrence = recurrence;
      if (!recurrence) model.rruleRaw = '';
    }
    if (wantsLunar) {
      const lunar = parseLunarRequest(body.lunar, { startMs: anchor });
      applyLunarFields(model, lunar);
      // 农历规则用 RDATE 展开，不能同时留公历 RRULE（会变成两套实例）。
      if (lunar) model.recurrence = null;
    }
    return true;
  }

  function proposalView(proposal, nowMs) {    return {
      id: proposal.id,
      action: proposal.action,
      status: proposalEffectiveStatus(proposal, nowMs),
      storedStatus: proposal.status,
      calendarId: proposal.calendarId,
      uid: proposal.uid,
      // 0.7.11（M6 §4）：标签提案带 tagId；事件提案为 null。
      tagId: proposal.tagId || null,
      createdAt: proposal.createdAt || null,
      expiresAt: proposal.expiresAt || null,
      decidedAt: proposal.decidedAt || null,
      decidedBy: proposal.decidedBy === 'agent' ? 'agent' : (proposal.decidedBy === 'user' ? 'user' : null),
    };
  }

  /* --------------------------------------------------------------- 日历 / 范围 */

  async function listCalendars(ctx, settings = null) {
    const resolved = settings || await annualUserSettings(ctx);
    const metas = await aiStore.listCalendarMetasFor(ctx.userId);
    const calendars = [];
    for (const meta of Array.isArray(metas) ? metas : []) {
      if (!isReadable(ctx.credential, meta.id)) continue;
      calendars.push({
        id: meta.id,
        name: meta.displayName || meta.name || meta.id,
        color: meta.color || null,
        access: grantLevel(ctx.credential, meta.id),
        // 0.8.37（任务书 §C）：日历类型 —— calendar（事件）或 vtodo（任务）。
        type: meta.type === 'vtodo' ? 'vtodo' : 'calendar',
        // 0.8.28（②）：`list_calendars` 仍返回全部可读日历，
        // 只多一个只读布尔 —— 该日历在网页侧栏是否**显示**（用户关掉的为 false）。
        // 授权仍是 hidden 优先：这里不会让 hidden 日历出现。
        visible: calendarVisibleFor(meta, resolved.visibleCalendarIds),
      });
    }
    return calendars;
  }

  /** 日历元信息（回收站条目要存日历名）；查不到返回 null。 */
  async function calendarMetaOf(userId, calendarId) {
    const metas = await aiStore.listCalendarMetasFor(userId);
    return (Array.isArray(metas) ? metas : []).find((meta) => meta && meta.id === calendarId) || null;
  }
  /** 凭据是否至少有一个**实际存在**的可写日历（决定 MCP 是否注册写工具）。 */
  async function hasWritableCalendar(ctx) {
    const metas = await aiStore.listCalendarMetasFor(ctx.userId);
    for (const meta of Array.isArray(metas) ? metas : []) {
      if (isWritable(ctx.credential, meta.id)) return true;
    }
    return false;
  }

  /** 有效范围 = 请求参数 ∩ 凭据时间窗。`fromMs`/`toMs` 为 null 表示没传。 */
  function effectiveRange(ctx, { fromMs = null, toMs = null } = {}) {
    const bounds = windowBounds(ctx.credential, ctx.nowMs);
    const startMs = fromMs === null ? bounds.startMs : Math.max(fromMs, bounds.startMs);
    const endMs = toMs === null ? bounds.endMs : Math.min(toMs, bounds.endMs);
    if (fromMs !== null && toMs !== null && fromMs >= toMs) {
      throw invalidError('from', 'from 必须早于 to');
    }
    return { startMs, endMs, empty: endMs <= startMs };
  }

  /** 请求里指定的日历（可选）；不可见 → 视作不存在（返回 null）。 */
  async function targetCalendars(ctx, wanted) {
    const metas = await aiStore.listCalendarMetasFor(ctx.userId);
    const ids = [];
    for (const meta of Array.isArray(metas) ? metas : []) {
      if (wanted && meta.id !== wanted) continue;
      if (!isReadable(ctx.credential, meta.id)) continue;
      ids.push(meta.id);
    }
    if (wanted && ids.length === 0) return null;
    return ids;
  }

  /**
   * 0.8.37：按日历**类型**取可读日历（任务工具只认 vtodo 日历）。
   * 返回 `{ ids, metas }`；`wanted` 不存在/不可见 → null（与 targetCalendars 同口径）。
   */
  async function targetCalendarsOfType(ctx, wanted, type) {
    const metas = await aiStore.listCalendarMetasFor(ctx.userId);
    const ids = [];
    const picked = [];
    for (const meta of Array.isArray(metas) ? metas : []) {
      if (!meta) continue;
      if (wanted && meta.id !== wanted) continue;
      if (!isReadable(ctx.credential, meta.id)) continue;
      if ((meta.type === 'vtodo' ? 'vtodo' : 'calendar') !== type) continue;
      ids.push(meta.id);
      picked.push(meta);
    }
    if (wanted && ids.length === 0) return null;
    return { ids, metas: picked };
  }

  /* --------------------------------------------------------------- 读端点 */

  async function listEvents(ctx, {
    fromMs = null,
    toMs = null,
    calendar = '',
    tags: tagFilter = [],
    q = '',
    noTag = false,
    colors: colorFilter = [],
    source: sourceFilter = '',
    limit = LIST_DEFAULT_LIMIT,
  } = {}) {
    const wanted = (Array.isArray(tagFilter) ? tagFilter : []).map((item) => String(item || '').trim()).filter(Boolean);
    const wantedColors = requestedColorKeys(colorFilter);
    const wantedSource = requestedSource(sourceFilter);
    const keyword = String(q ?? '').trim().toLowerCase();
    const max = listLimitOf(limit);
    if (noTag && wanted.length) throw invalidError('noTag', 'tags 与 noTag 不能同时使用');
    const range = effectiveRange(ctx, { fromMs, toMs });
    const ids = await targetCalendars(ctx, calendar);
    if (!ids) return null;
    const hasRegisteredTag = noTag ? await tagPresenceMatcher(ctx) : null;
    const calendarColors = new Map();
    const calendarShared = new Map();
    if (wantedColors.length || wantedSource) {
      const metas = await aiStore.listCalendarMetasFor(ctx.userId);
      for (const meta of Array.isArray(metas) ? metas : []) {
        if (meta && meta.id) {
          calendarColors.set(String(meta.id), meta.color || '');
          calendarShared.set(String(meta.id), sourceCalendarIsShared(meta));
        }
      }
    }
    const events = [];
    if (!range.empty) {
      for (const calendarId of ids) {
        const objects = await aiStore.listObjectsFor(ctx.userId, calendarId);
        for (const object of Array.isArray(objects) ? objects : []) {
          if (!object || typeof object.content !== 'string') continue;
          const tagFields = tagFieldsOfText(object.content);
          if (!tagMatches(tagFields, wanted)) continue;
          if (noTag && hasRegisteredTag(tagFields)) continue;
          let parsed = [];
          try {
            parsed = await eventsOf(object.content);
          } catch {
            continue;
          }
          const masterFields = await ruleFieldsOfText(object.content);
          if (wantedColors.length
            && !colorFilterMatches(searchColorKeysOf(masterFields, calendarColors.get(calendarId)), wantedColors)) {
            continue;
          }
          for (const event of parsed) {
            if (!Number.isFinite(event.start)) continue;
            if (wantedSource) {
              const shared = Boolean(calendarShared.get(calendarId))
                || sourceEventIsShared(masterFields || event, ctx.userId);
              if (wantedSource === 'shared' ? !shared : shared) continue;
            }
            if (keyword) {
              const hay = searchHayOf(ctx.credential, [
                { text: event.title, field: null },
                { text: event.location, field: 'location' },
                { text: event.description, field: 'description' },
              ]);
              if (!hay.includes(keyword)) continue;
            }
            attachRuleFields(event, masterFields);
            const end = Number.isFinite(event.end) ? event.end : event.start;
            // 0.8.40：农历重复不写 RRULE，`matchesTimeRange` 只回答「区间内有没有落点」，
            // 拿不到是哪几次。这里按同一套 lunar-core 逐次返回：主实例算第 1 次，
            // 其余每次一条，`recurrenceId` = 该次原规则槽位的开始毫秒。
            const lunarInfo = lunarInfoOf(event);
            if (lunarInfo.yearly || lunarInfo.monthly) {
              const shown = [];
              if (overlapsRange(event.start, end, range.startMs, range.endMs + 1)
                && isWithinWindow(ctx.credential, event.start, end, ctx.nowMs)) {
                shown.push(event);
              }
              for (const occ of lunarOccurrencesInRange(event, range.startMs, range.endMs + 1)) {
                if (!isWithinWindow(ctx.credential, occ.start, occ.end, ctx.nowMs)) continue;
                const instance = { ...event, start: occ.start, end: occ.end, recurrenceId: occ.recurrenceId };
                if (event.allDay) {
                  instance.startDate = dateDigitsInZone(occ.start, event.timezone);
                  instance.endDate = dateDigitsInZone(occ.end, event.timezone);
                }
                shown.push(instance);
              }
              for (const item of shown) {
                const payload = withTagPayload(eventPayload(ctx.credential, item, calendarId, object.uid), tagFields, undefined);
                events.push(payload);
              }
              continue;
            }
            // 递归事件：用 DAV REPORT 同一套展开判定，问「本区间内有没有落点」。
            // 有效区间本身已收在凭据时间窗内，所以这次判定同时回答了「在窗内吗」。
            const overlaps = event.recurrence
              ? await matchesTimeRange(object.content, { start: range.startMs, end: range.endMs + 1 })
              : overlapsRange(event.start, end, range.startMs, range.endMs + 1)
                && isWithinWindow(ctx.credential, event.start, end, ctx.nowMs);
            if (!overlaps) continue;
            const payload = withTagPayload(eventPayload(ctx.credential, event, calendarId, object.uid), tagFields, undefined);
            events.push(payload);
          }
        }
      }
    }
    if (keyword) {
      sortSearchHits(events, keyword, ctx.nowMs, (item) => {
        const start = Date.parse(item.start);
        const end = Date.parse(item.end);
        return {
          start: Number.isFinite(start) ? start : 0,
          end: Number.isFinite(end) ? end : (Number.isFinite(start) ? start : 0),
        };
      });
    } else {
      events.sort((a, b) => String(a.start).localeCompare(String(b.start)) || String(a.uid).localeCompare(String(b.uid)));
    }
    const total = events.length;
    const shown = events.slice(0, max);
    return { from: isoOf(range.startMs), to: isoOf(range.endMs), total, truncated: total > shown.length, events: shown };
  }

  /**
   * 0.8.37：`eventsOf` 走的是递归展开器，返回的实例不带 `X-FNCAL-LUNAR*` 字段，
   * 而农历规则只写在主实例上。这里用 `eventFromIcs` 读原文一次，把农历字段补回主实例；
   * 覆盖实例（RECURRENCE-ID）不动，避免把主实例的规则错挂到某一次改期上。
   */
  async function ruleFieldsOfText(text) {
    try {
      return await eventFromIcs(text);
    } catch {
      return null;
    }
  }

  const RULE_FIELD_KEYS = ['lunar', 'lunarMonth', 'lunarDay', 'lunarLeap', 'lunarRule', 'lunarInterval', 'lunarUntil'];

  function attachRuleFields(event, master) {
    if (!event || !master || event.recurrenceId) return event;
    for (const key of RULE_FIELD_KEYS) {
      if (master[key] !== undefined) event[key] = master[key];
    }
    return event;
  }

  /** 在可读日历里找某个 uid 的对象（多日历同名 uid 时只取可见那份）。 */
  async function locateEvent(ctx, uid, calendarId) {
    const ids = await targetCalendars(ctx, calendarId || '');
    if (!ids) return null;
    for (const id of ids) {
      // 0.8.41：存储层收到含 `::` 的 uid 会抛错（`::<ms>` 只是取单次的后缀，不是真 uid）。
      // 这里吞掉异常并继续找下一个日历，统一落「未找到」，不让它冒成 JSON-RPC -32603。
      try {
        const object = await aiStore.getObjectFor(ctx.userId, id, uid);
        if (object && typeof object.content === 'string') return { calendarId: id, object };
      } catch {
        continue;
      }
    }
    return null;
  }

  async function getEvent(ctx, uid, { calendarId = '' } = {}) {
    // 0.8.40：`<uid>::<ms>` 取农历系列的某一次（ms = 该次原规则槽位的开始时间，
    // 与 `list_events` 返回的 `recurrenceId` 同一个值）。裸 uid 仍取主实例。
    const rawUid = String(uid || '');
    // 后缀放宽到任意位数字：够不够长都按「未找到」处理，绝不把带 `::` 的整串交给存储层。
    const occurrenceMatch = /^(.*)::(\d{1,})$/.exec(rawUid);
    const baseUid = occurrenceMatch ? occurrenceMatch[1] : rawUid;
    const wantedSlot = occurrenceMatch ? Number(occurrenceMatch[2]) : null;
    if (!baseUid) return null;
    if (occurrenceMatch && (!Number.isSafeInteger(wantedSlot) || wantedSlot <= 0)) return null;
    const located = await locateEvent(ctx, baseUid, calendarId);
    if (!located) return null;
    let parsed = [];
    try {
      parsed = await eventsOf(located.object.content);
    } catch {
      return null;
    }
    const masterFields = await ruleFieldsOfText(located.object.content);
    for (const event of parsed) attachRuleFields(event, masterFields);

    if (wantedSlot !== null) {
      for (const event of parsed) {
        if (!Number.isFinite(event.start)) continue;
        const hit = lunarSlotOccurrences(event, wantedSlot, wantedSlot + 1)
          .find((occ) => occ.recurrenceId === wantedSlot);
        if (!hit) continue;
        if (!isWithinWindow(ctx.credential, hit.start, hit.end, ctx.nowMs)) continue;
        const instance = { ...event, start: hit.start, end: hit.end, recurrenceId: hit.recurrenceId };
        if (event.allDay) {
          instance.startDate = dateDigitsInZone(hit.start, event.timezone);
          instance.endDate = dateDigitsInZone(hit.end, event.timezone);
        }
        return {
          calendarId: located.calendarId,
          etag: located.object.etag || null,
          event: withTagPayload(
            eventPayload(ctx.credential, instance, located.calendarId, baseUid),
            tagFieldsOfText(located.object.content),
            undefined,
          ),
        };
      }
      return null;
    }

    const visible = [];
    for (const event of parsed) {
      if (!Number.isFinite(event.start)) continue;
      const end = Number.isFinite(event.end) ? event.end : event.start;
      const inside = event.recurrence
        ? await objectInWindow(ctx.credential, located.object.content, [event], ctx.nowMs)
        : isWithinWindow(ctx.credential, event.start, end, ctx.nowMs);
      if (inside) visible.push(event);
    }
    const master = visible.find((event) => !event.recurrenceId) || visible[0];
    if (!master) return null;
    return {
      calendarId: located.calendarId,
      etag: located.object.etag || null,
      event: withTagPayload(
        eventPayload(ctx.credential, master, located.calendarId, baseUid),
        tagFieldsOfText(located.object.content),
        undefined,
      ),
    };
  }

  async function freeBusy(ctx, { fromMs = null, toMs = null, calendar = '' } = {}) {
    const range = effectiveRange(ctx, { fromMs, toMs });
    const ids = await targetCalendars(ctx, calendar);
    if (!ids) return null;
    const busy = [];
    if (!range.empty) {
      for (const calendarId of ids) {
        const objects = await aiStore.listObjectsFor(ctx.userId, calendarId);
        for (const object of Array.isArray(objects) ? objects : []) {
          if (!object || typeof object.content !== 'string') continue;
          let parsed = [];
          try {
            parsed = await eventsOf(object.content);
          } catch {
            continue;
          }
          const inWindow = await objectInWindow(ctx.credential, object.content, parsed, ctx.nowMs);
          if (!inWindow) continue;
          const intervals = await busyIntervals(object.content, { start: range.startMs, end: range.endMs });
          for (const pair of intervals) busy.push(pair);
        }
      }
    }
    return {
      from: isoOf(range.startMs),
      to: isoOf(range.endMs),
      // 只有忙区间，没有标题、没有日历 id、没有任何不可见日历的痕迹。
      busy: mergeBusy(busy).map(([start, end]) => ({ start: isoOf(start), end: isoOf(end) })),
    };
  }

  /* --------------------------------------------------------------- 写端点 */

  /**
   * 0.8.47（任务书 §三·c）：写之前先判「是不是订阅日历」。
   * 订阅日历的凭据一律只有 read，若先判档位会回 write_reject（让用户去改读写），
   * 而订阅日历本来就不可能可写——必须先回 calendar_read_only「订阅日历只读」。
   */
  async function assertWritable(ctx, calendarId) {
    if (isWritable(ctx.credential, calendarId)) return;
    const meta = await aiStore.calendarMetaFor(ctx.userId, calendarId).catch(() => null);
    if (meta && meta.subscriptionUrl) {
      throw Object.assign(new Error('订阅日历只读'), { code: 'calendar_read_only', status: 403 });
    }
    throw writeReject('not-writable');
  }

  async function createEvent(ctx, body) {
    const calendarId = String((body && body.calendarId) || '').trim();
    if (!calendarId) throw invalidError('calendarId', '需要 calendarId');
    // 0.3.6：拒绝原因分开判、分开说。顺序 = 可见性 → 存在性 → 档位 → 数据 → 时间窗，
    // 用户先看到最根本的那一句（不可见 ≡ 不存在，逐字相同）。
    if (!isReadable(ctx.credential, calendarId)) throw writeReject('not-found');
    if (!(await aiStore.calendarExistsFor(ctx.userId, calendarId))) throw writeReject('not-found');
    await assertWritable(ctx, calendarId);
    const hasIcs = typeof body.ics === 'string' && body.ics.trim().length > 0;
    let baseIcs = buildIcs(body);
    // 0.8.37（§A）：先把结构化字段落成模型，再交给同一份 eventToIcs 写重复与农历行，
    // 这样 MCP 写出来的 RRULE / RDATE 与网页保存的完全一致。
    if (body.lunar !== undefined || body.recurrence !== undefined || body.color !== undefined) {
      const model = await eventFromIcs(baseIcs);
      let changed = applyRuleParams(model, body, { hasIcs });
      if (body.color !== undefined) {
        applyColorParam(model, body);
        changed = true;
      }
      if (changed) {
        const uidLine = /^UID:[^\r\n]*/m.exec(baseIcs);
        let next = eventToIcs(model);
        // eventToIcs 会给裸 uid 补 `@caldav.local`；文件名必须与请求里的 UID 逐字一致。
        if (uidLine) next = next.replace(/^UID:[^\r\n]*/m, uidLine[0]);
        baseIcs = next;
      }
    }
    const tagged = await withTag(baseIcs, body.tag, ctx);
    const ics = tagged.ics;
    const event = await eventFromIcs(ics);
    // 文件名必须与 ICS 里的 UID 一致（与 DAV PUT 同一约束），否则下次按 uid 取不到。
    const uid = String(event.uid || uidOf(ics) || '').trim();
    const requestedUid = body.uid === undefined || body.uid === null ? '' : String(body.uid).trim();
    if (!uid) throw invalidError('ics', 'ics 缺少 UID');
    if (requestedUid && requestedUid !== uid) throw invalidError('uid', 'body.uid 与 ics 里的 UID 不一致');
    if (!UID_RE.test(uid)) throw invalidError('uid', 'ics 里的 UID 含非法字符');
    if (isBadRange(event)) throw writeReject('bad-range');
    if (!writeWithinWindow(ctx.credential, event, ctx.nowMs)) throw writeReject('out-of-window');
    ctx.action = 'create';

    if (writeModeOf(ctx.credential) === WRITE_MODE_DIRECT) {
      const applied = await aiStore.applyChange(ctx.userId, {
        action: 'create',
        calendarId,
        uid,
        ics,
        expectEtag: null,
        source: ctx.source || 'ai',
        credentialId: ctx.credential.id,
      });
      return {
        applied: true,
        etag: applied.etag,
        calendarId,
        event: withTagPayload(eventPayload(ctx.credential, event, calendarId, uid), null, tagged.tag),
      };
    }

    const proposal = await aiStore.createProposal(ctx.userId, {
      action: 'create',
      calendarId,
      uid,
      credentialId: ctx.credential.id,
      before: null,
      // `title` 是 0.3.6 加的：用户侧提案队列要「一眼看出这条提案要干什么」，
      // 只存 ICS 时前端拿不到标题（旧接口只暴露 after.title/summary，恒为空）。
      after: { etag: null, ics, title: event.title || '' },
      note: typeof body.note === 'string' ? body.note : '',
    });
    return { applied: false, proposal: proposalView(proposal, ctx.nowMs) };
  }

  async function updateEvent(ctx, uid, body, { ifMatch = null } = {}) {
    const payload = body || {};
    const calendarId = String(payload.calendarId || '').trim();
    const located = await locateEvent(ctx, uid, calendarId);
    if (!located) return null;
    await assertWritable(ctx, located.calendarId);

    let current;
    try {
      current = await eventFromIcs(located.object.content);
    } catch {
      return null;
    }
    const currentEnd = Number.isFinite(current.end) ? current.end : current.start;
    if (!isWithinWindow(ctx.credential, current.start, currentEnd, ctx.nowMs)) throw writeReject('out-of-window');

    let ics;
    if (typeof payload.ics === 'string' && payload.ics.trim()) {
      ics = payload.ics;
      // 与新建同口径：`ics` 和 lunar 同时给就是冲突，不能一边解析一边覆盖。
      applyRuleParams(current, payload, { hasIcs: true });
    } else {
      const merged = { ...current, uid };
      if (payload.title !== undefined) merged.title = String(payload.title).slice(0, 500);
      if (payload.description !== undefined) merged.description = String(payload.description).slice(0, 8000);
      if (payload.location !== undefined) merged.location = String(payload.location).slice(0, 500);
      if (payload.allDay !== undefined) merged.allDay = Boolean(payload.allDay);
      if (payload.start !== undefined) {
        merged.start = Date.parse(String(payload.start));
        if (!Number.isFinite(merged.start)) throw invalidError('start', 'start 必须是 ISO 时间');
      }
      if (payload.end !== undefined) {
        merged.end = Date.parse(String(payload.end));
        if (!Number.isFinite(merged.end)) throw invalidError('end', 'end 必须是 ISO 时间');
      }
      // 0.8.37（§A）：重复与农历参数走同一份模型；序列化统一走 icsForUid，
      // 它会把 UID 行固定回原值（eventToIcs 会给裸 uid 补 @caldav.local）。
      applyRuleParams(merged, payload, { hasIcs: false });
      ics = icsForUid(merged, uid);
    }
    // 1.0.22（E4）：手动颜色（结构化字段或 ics 入参都允许同时给 color）；null/空串 = 清除手动色。
    if (payload.color !== undefined) {
      const model = await eventFromIcs(ics);
      applyColorParam(model, payload);
      ics = icsForUid(model, uid);
    }

    const tagged = await withTag(ics, payload.tag, ctx);
    ics = tagged.ics;
    const next = await eventFromIcs(ics);
    if (next.uid && String(next.uid).replace(/@caldav\.local$/, '') !== uid) throw invalidError('uid', 'UID 不可修改');
    if (isBadRange(next)) throw writeReject('bad-range');
    if (!writeWithinWindow(ctx.credential, next, ctx.nowMs)) throw writeReject('out-of-window');
    ctx.action = 'update';

    if (writeModeOf(ctx.credential) === WRITE_MODE_DIRECT) {
      const applied = await aiStore.applyChange(ctx.userId, {
        action: 'update',
        calendarId: located.calendarId,
        uid,
        ics,
        expectEtag: ifMatch || located.object.etag || null,
        source: ctx.source || 'ai',
        credentialId: ctx.credential.id,
      });
      return {
        applied: true,
        etag: applied.etag,
        calendarId: located.calendarId,
        event: withTagPayload(eventPayload(ctx.credential, next, located.calendarId, uid), null, tagged.tag),
      };
    }

    const proposal = await aiStore.createProposal(ctx.userId, {
      action: 'update',
      calendarId: located.calendarId,
      uid,
      credentialId: ctx.credential.id,
      before: { etag: located.object.etag || null, ics: located.object.content, title: current.title || '' },
      after: { etag: null, ics, title: next.title || '' },
      note: typeof payload.note === 'string' ? payload.note : '',
    });
    return { applied: false, proposal: proposalView(proposal, ctx.nowMs) };
  }

  async function deleteEvent(ctx, uid, { calendarId = '', note = '' } = {}) {
    const located = await locateEvent(ctx, uid, calendarId);
    if (!located) return null;
    await assertWritable(ctx, located.calendarId);
    let current;
    try {
      current = await eventFromIcs(located.object.content);
    } catch {
      return null;
    }
    const currentEnd = Number.isFinite(current.end) ? current.end : current.start;
    if (!isWithinWindow(ctx.credential, current.start, currentEnd, ctx.nowMs)) throw writeReject('out-of-window');
    ctx.action = 'delete';

    // 0.4.13（用户 2026-11-04 追加口径 + M4 §2）：删除双模式**按凭据**存，
    // 只看该凭据的 deleteMode，与 writeMode、与全局设置无关。
    //   提案模式（默认）→ 恒出提案（下面这支）；回收站模式 → 先写回收站、再删对象、立即生效。
    const settings = await aiStore.readSettings().catch(() => null);
    const retentionDays = settings ? settings.trashRetentionDays : undefined;
    const direct = canDelete(ctx.credential, located.calendarId);
    if (direct) {
      // 写不进来就不删（M4 §2 硬规则⑤：宁可不删，不丢数据）。
      if (!trash) {
        throw Object.assign(new Error('删除失败：回收站不可用，日程未删除'), { code: 'trash_unavailable', status: 500 });
      }
      const meta = await calendarMetaOf(ctx.userId, located.calendarId);
      let item = null;
      try {
        item = await trash.add(ctx.userId, {
          credentialId: ctx.credential.id,
          credentialLabel: ctx.credential.label || '',
          calendarId: located.calendarId,
          calendarName: meta ? (meta.displayName || meta.name || meta.id) : located.calendarId,
          uid,
          etag: located.object.etag || null,
          ics: located.object.content,
          title: current.title || '',
          retentionDays,
        });
      } catch {
        throw Object.assign(new Error('删除失败：回收站写入失败，日程未删除'), { code: 'trash_write_failed', status: 500 });
      }
      try {
        await aiStore.applyChange(ctx.userId, {
          action: 'delete',
          calendarId: located.calendarId,
          uid,
          expectEtag: located.object.etag || null,
          source: ctx.source || 'ai',
          credentialId: ctx.credential.id,
        });
      } catch (err) {
        // 对象没删成就回滚回收站条目，避免「能恢复一条其实还在的日程」。
        await Promise.resolve(trash.drop(ctx.userId, item.id, { restoreAttachments: true })).catch(() => {});
        throw err;
      }
      return { applied: true, deleted: true, calendarId: located.calendarId, trashId: item.id, via: 'delete-mode-trash' };
    }
    const proposal = await aiStore.createProposal(ctx.userId, {
      action: 'delete',
      calendarId: located.calendarId,
      uid,
      credentialId: ctx.credential.id,
      before: { etag: located.object.etag || null, ics: located.object.content, title: current.title || '' },
      after: null,
      note: note || 'AI 请求删除',
    });
    return { applied: false, proposal: proposalView(proposal, ctx.nowMs) };
  }

  /* ------------------------------------------------------- 0.8.37：任务（VTODO） */

  /** 对象里有没有 DUE 行（`taskFromIcs` 缺 DUE 时会回落成 now，读不回「没有到期日」）。 */
  function taskHasDue(content) {
    return /^DUE(?:;[^:\r\n]*)?:/im.test(String(content || ''));
  }

  /** 单次定位按 ICS UID 兜底扫描的对象上限（任务书 P4-2：只读、有界）。 */
  const LOCATE_TASK_SCAN_LIMIT = 500;

  /** 去掉 `@域名` 后缀：`x@caldav.local` 与外部客户端的 `x@fncal.test` 都是这个形状。 */
  function bareUid(value) {
    return String(value || '').trim().replace(/@[^@\s]+$/, '');
  }

  async function locateTask(ctx, uid, calendarId) {
    const targets = await targetCalendarsOfType(ctx, calendarId || '', 'vtodo');
    if (!targets) return null;
    const raw = String(uid || '').trim();
    if (!raw) return null;
    // 三种写法按序试：① 原串（文件 uid，或自家老写法 `x@caldav.local` 由 ② 兜住）
    // ② 去任意 `@域名` 后缀 ③ 扫该任务日历的 ICS UID（CalDAV 允许资源名 ≠ UID）。
    const candidates = [];
    for (const value of [raw, bareUid(raw)]) {
      const v = String(value || '').trim();
      if (v && !candidates.includes(v)) candidates.push(v);
    }
    for (const id of targets.ids) {
      for (const wanted of candidates) {
        // 与 locateEvent 同理：畸形 uid 不交给存储层，落「未找到」。
        try {
          const object = await aiStore.getObjectFor(ctx.userId, id, wanted);
          if (object && typeof object.content === 'string') {
            return { calendarId: id, object, uid: String(object.uid || wanted) };
          }
        } catch {
          continue;
        }
      }
    }
    for (const id of targets.ids) {
      let objects = [];
      try {
        objects = await aiStore.listObjectsFor(ctx.userId, id);
      } catch {
        continue;
      }
      const list = (Array.isArray(objects) ? objects : []).slice(0, LOCATE_TASK_SCAN_LIMIT);
      for (const object of list) {
        if (!object || typeof object.content !== 'string') continue;
        let task = null;
        try {
          task = await taskFromIcs(object.content);
        } catch {
          continue;
        }
        if (!task || !task.isTask) continue;
        const icsUid = String(task.uid || '').trim();
        if (!icsUid) continue;
        if (candidates.includes(icsUid) || candidates.includes(bareUid(icsUid))) {
          return { calendarId: id, object, uid: String(object.uid || '') };
        }
      }
    }
    return null;
  }

  /** 无到期日的任务不受时间窗限制（任务书 §B：list_tasks 始终返回）。 */
  function taskInWindow(ctx, task, content) {
    if (!taskHasDue(content)) return true;
    return isWithinWindow(ctx.credential, task.due, task.due, ctx.nowMs);
  }

  /**
   * 任务重复 / 农历参数（新建、修改共用）。农历与公历重复互斥；两种规则都必须
   * 有到期日当锚点 —— VTODO 没有 DTSTART，RDATE 只能从 DUE 展开。
   */
  function applyTaskRules(task, body) {
    const wantsLunar = body.lunar !== undefined;
    const wantsRecurrence = body.recurrence !== undefined;
    if (!wantsLunar && !wantsRecurrence) return false;
    if (!Number.isFinite(task.due)) {
      throw new AiInputError('task_due_required', '任务没有到期日，无法按重复规则展开；请先设置 due');
    }
    if (wantsLunar && body.lunar !== null && wantsRecurrence && body.recurrence !== null) {
      throw new AiInputError('invalid', '农历规则与公历重复只能二选一', 'recurrence');
    }
    if (wantsRecurrence) {
      const recurrence = parseRecurrenceRequest(body.recurrence, task.due);
      task.recurrence = recurrence;
      if (recurrence && !Number.isFinite(task.repeatAnchor)) task.repeatAnchor = task.due;
    }
    if (wantsLunar) {
      const lunar = parseLunarRequest(body.lunar, { startMs: task.due });
      applyLunarFields(task, lunar);
      if (lunar) {
        task.recurrence = null;
        task.repeatAnchor = task.due;
      }
    }
    return true;
  }

  async function listTasks(ctx, {
    fromMs = null,
    toMs = null,
    calendar = '',
    tags: tagFilter = [],
    done = null,
    q = '',
    noTag = false,
    colors: colorFilter = [],
    source: sourceFilter = '',
    limit = LIST_DEFAULT_LIMIT,
  } = {}) {
    const wantedTags = (Array.isArray(tagFilter) ? tagFilter : []).map((item) => String(item || '').trim()).filter(Boolean);
    const wantedColors = requestedColorKeys(colorFilter);
    const wantedSource = requestedSource(sourceFilter);
    const keyword = String(q ?? '').trim().toLowerCase();
    const max = listLimitOf(limit);
    if (noTag && wantedTags.length) throw invalidError('noTag', 'tags 与 noTag 不能同时使用');
    const range = effectiveRange(ctx, { fromMs, toMs });
    const targets = await targetCalendarsOfType(ctx, calendar, 'vtodo');
    if (!targets) return null;
    const hasRegisteredTag = noTag ? await tagPresenceMatcher(ctx) : null;
    const calendarColors = new Map();
    const calendarShared = new Map();
    if (wantedColors.length || wantedSource) {
      for (const meta of Array.isArray(targets.metas) ? targets.metas : []) {
        if (meta && meta.id) {
          calendarColors.set(String(meta.id), meta.color || '');
          calendarShared.set(String(meta.id), sourceCalendarIsShared(meta));
        }
      }
    }
    const tasks = [];
    for (const calendarId of targets.ids) {
      if (wantedSource) {
        const shared = Boolean(calendarShared.get(calendarId));
        if (wantedSource === 'shared' ? !shared : shared) continue;
      }
      const objects = await aiStore.listObjectsFor(ctx.userId, calendarId);
      for (const object of Array.isArray(objects) ? objects : []) {
        if (!object || typeof object.content !== 'string') continue;
        const tagFields = tagFieldsOfText(object.content);
        if (!tagMatches(tagFields, wantedTags)) continue;
        if (noTag && hasRegisteredTag(tagFields)) continue;
        let task = null;
        try {
          task = await taskFromIcs(object.content);
        } catch {
          continue;
        }
        if (!task || !task.isTask) continue;
        if (done !== null && Boolean(task.done) !== done) continue;
        if (wantedColors.length
          && !colorFilterMatches(searchColorKeysOf(task, calendarColors.get(calendarId)), wantedColors)) {
          continue;
        }
        if (keyword) {
          const hay = searchHayOf(ctx.credential, [
            { text: task.title, field: null },
            { text: task.notes, field: 'description' },
          ]);
          if (!hay.includes(keyword)) continue;
        }
        // 有到期日的落在范围内才算；没有到期日的任务始终返回（不进时间窗判定）。
        if (taskHasDue(object.content) && !range.empty && (task.due < range.startMs || task.due > range.endMs)) continue;
        const payload = withTagPayload(taskPayload(ctx.credential, task, calendarId, object.uid), tagFields, undefined);
        tasks.push(payload);
      }
    }
    if (keyword) {
      sortSearchHits(tasks, keyword, ctx.nowMs, (item) => {
        const at = item.due ? Date.parse(item.due) : Number.POSITIVE_INFINITY;
        const time = Number.isFinite(at) ? at : Number.POSITIVE_INFINITY;
        return { start: time, end: time };
      });
    } else {
      tasks.sort((a, b) => (a.due ? String(a.due) : '\uffff').localeCompare(b.due ? String(b.due) : '\uffff')
        || String(a.uid).localeCompare(String(b.uid)));
    }
    const total = tasks.length;
    const shown = tasks.slice(0, max);
    return { from: isoOf(range.startMs), to: isoOf(range.endMs), generatedAt: isoOf(ctx.nowMs), total, truncated: total > shown.length, tasks: shown };
  }

  async function getTask(ctx, uid, { calendarId = '' } = {}) {
    const located = await locateTask(ctx, uid, calendarId);
    if (!located) return null;
    let task = null;
    try {
      task = await taskFromIcs(located.object.content);
    } catch {
      return null;
    }
    if (!task || !task.isTask) return null;
    if (!taskInWindow(ctx, task, located.object.content)) return null;
    return {
      calendarId: located.calendarId,
      etag: located.object.etag || null,
      task: withTagPayload(
        taskPayload(ctx.credential, task, located.calendarId, located.uid),
        tagFieldsOfText(located.object.content),
        undefined,
      ),
    };
  }

  /** due 参数 → 任务模型（ISO 时间；全天任务取该日零点并写 dueDate）。 */
  function applyDueFields(task, body) {
    const due = Date.parse(String(body.due));
    if (!Number.isFinite(due)) throw invalidError('due', 'due 必须是 ISO 时间');
    task.due = due;
    const allDay = body.allDay === undefined ? Boolean(task.allDay) : Boolean(body.allDay);
    task.allDay = allDay;
    if (allDay) {
      const zone = typeof body.timezone === 'string' && body.timezone.trim() ? body.timezone.trim() : '+08:00';
      task.timezone = zone;
      task.dueDate = dateDigitsInZone(due, zone);
    }
  }

  async function createTask(ctx, body) {
    const payload = body || {};
    const calendarId = String(payload.calendarId || '').trim();
    if (!calendarId) throw invalidError('calendarId', '需要 calendarId');
    if (!isReadable(ctx.credential, calendarId)) throw writeReject('not-found');
    if (!(await aiStore.calendarExistsFor(ctx.userId, calendarId))) throw writeReject('not-found');
    await assertWritable(ctx, calendarId);
    const targets = await targetCalendarsOfType(ctx, calendarId, 'vtodo');
    if (!targets) throw invalidError('calendarId', '该日历不是任务日历：任务只能建在「任务」类型的日历里');
    const uid = payload.uid === undefined || payload.uid === null ? randomUUID() : String(payload.uid).trim();
    if (!UID_RE.test(uid)) throw invalidError('uid', 'uid 只允许字母数字与 . _ - @，长度 ≤255');
    if (payload.due === undefined || payload.due === null) {
      throw invalidError('due', 'due 必填：任务需要到期日（重复规则也从它展开）');
    }
    const nowMs = ctx.nowMs;
    const task = {
      id: uid,
      uid,
      title: payload.title === undefined ? '' : String(payload.title).slice(0, 500),
      notes: payload.notes === undefined ? '' : String(payload.notes).slice(0, 8000),
      done: false,
      status: 'NEEDS-ACTION',
      isTask: true,
      createdAt: nowMs,
      updatedAt: nowMs,
    };
    applyDueFields(task, payload);
    applyTaskRules(task, payload);
    applyColorParam(task, payload);
    if (!isWithinWindow(ctx.credential, task.due, task.due, nowMs)) throw writeReject('out-of-window');
    const tagged = await withTag(taskToIcs(task), payload.tag, ctx);
    const saved = await taskFromIcs(tagged.ics);
    if (!saved || !saved.isTask) throw invalidError('ics', '生成的任务对象不合法');
    ctx.action = 'create';

    if (writeModeOf(ctx.credential) === WRITE_MODE_DIRECT) {
      const applied = await aiStore.applyChange(ctx.userId, {
        action: 'create',
        calendarId,
        uid,
        ics: tagged.ics,
        expectEtag: null,
        source: ctx.source || 'ai',
        credentialId: ctx.credential.id,
      });
      return {
        applied: true,
        etag: applied.etag,
        calendarId,
        task: withTagPayload(taskPayload(ctx.credential, saved, calendarId, uid), null, tagged.tag),
      };
    }
    const proposal = await aiStore.createProposal(ctx.userId, {
      action: 'create',
      calendarId,
      uid,
      credentialId: ctx.credential.id,
      before: null,
      after: { etag: null, ics: tagged.ics, title: saved.title || '' },
      note: typeof payload.note === 'string' ? payload.note : '',
    });
    return { applied: false, proposal: proposalView(proposal, ctx.nowMs) };
  }

  async function updateTask(ctx, uid, body, { ifMatch = null } = {}) {
    const payload = body || {};
    // 定位容错在 locateTask 里统一做（原串 → 去任意 `@域名` → ICS UID 比对）；
    // 命中的**文件 uid** 才是存储层与后续写入用的 uid。
    const located = await locateTask(ctx, uid, payload.calendarId || '');
    if (!located) return null;
    uid = String(located.uid || '').trim() || bareUid(uid);
    await assertWritable(ctx, located.calendarId);
    let current = null;
    try {
      current = await taskFromIcs(located.object.content);
    } catch {
      return null;
    }
    if (!taskInWindow(ctx, current, located.object.content)) throw writeReject('out-of-window');

    const hadDue = taskHasDue(located.object.content);
    const merged = { ...current, uid, id: uid };
    if (payload.title !== undefined) merged.title = String(payload.title).slice(0, 500);
    if (payload.notes !== undefined) merged.notes = String(payload.notes).slice(0, 8000);
    if (payload.due !== undefined) applyDueFields(merged, payload);
    else if (!hadDue) throw new AiInputError('task_due_required', '任务没有到期日，请先设置 due');
    if (payload.done !== undefined) merged.done = Boolean(payload.done);
    applyTaskRules(merged, payload);
    applyColorParam(merged, payload);
    merged.status = merged.done ? 'COMPLETED' : 'NEEDS-ACTION';
    merged.updatedAt = ctx.nowMs;
    if (!isWithinWindow(ctx.credential, merged.due, merged.due, ctx.nowMs)) throw writeReject('out-of-window');

    const tagged = await withTag(taskToIcs(merged), payload.tag, ctx);
    const next = await taskFromIcs(tagged.ics);
    if (next.uid && String(next.uid).replace(/@caldav\.local$/, '') !== uid) throw invalidError('uid', 'UID 不可修改');
    ctx.action = 'update';

    if (writeModeOf(ctx.credential) === WRITE_MODE_DIRECT) {
      const applied = await aiStore.applyChange(ctx.userId, {
        action: 'update',
        calendarId: located.calendarId,
        uid,
        ics: tagged.ics,
        expectEtag: ifMatch || located.object.etag || null,
        source: ctx.source || 'ai',
        credentialId: ctx.credential.id,
      });
      return {
        applied: true,
        etag: applied.etag,
        calendarId: located.calendarId,
        task: withTagPayload(taskPayload(ctx.credential, next, located.calendarId, uid), null, tagged.tag),
      };
    }
    const proposal = await aiStore.createProposal(ctx.userId, {
      action: 'update',
      calendarId: located.calendarId,
      uid,
      credentialId: ctx.credential.id,
      before: { etag: located.object.etag || null, ics: located.object.content, title: current.title || '' },
      after: { etag: null, ics: tagged.ics, title: next.title || '' },
      note: typeof payload.note === 'string' ? payload.note : '',
    });
    return { applied: false, proposal: proposalView(proposal, ctx.nowMs) };
  }

  /**
   * `complete_task`：勾完成并按 0.8.36 口径推进到下一个实例。
   * 用尽（count / until / 农历表到头）→ 变成已完成，不再推进。
   */
  async function completeTask(ctx, uid, { calendarId = '', note = '' } = {}) {
    // 定位容错在 locateTask 里统一做；写入用命中的文件 uid。
    const located = await locateTask(ctx, uid, calendarId);
    if (!located) return null;
    uid = String(located.uid || '').trim() || bareUid(uid);
    await assertWritable(ctx, located.calendarId);
    let current = null;
    try {
      current = await taskFromIcs(located.object.content);
    } catch {
      return null;
    }
    if (!taskInWindow(ctx, current, located.object.content)) throw writeReject('out-of-window');
    if (!taskHasDue(located.object.content)) {
      throw new AiInputError('task_due_required', '任务没有到期日；先在 update_task 里设置 due，再完成');
    }

    const merged = { ...current, uid, id: uid };
    const next = current.done ? null : nextTaskDue(current, ctx.nowMs);
    const stamp = completionStamp(ctx.nowMs);
    // 0.9.38：还有下一期时，原 UID 继续作为下一期待办，另建一条新 UID 的已完成
    // 历史实例（原到期日、画横线）；最终一期或已完成任务仍原地更新。
    let archive = null;
    if (next !== null) {
      const active = nextOccurrenceRecord(merged, stamp, next);
      active.uid = uid;
      active.id = uid;
      archive = archivedOccurrenceRecord(merged, stamp, next);
      Object.assign(merged, active);
    } else {
      merged.done = true;
      merged.status = 'COMPLETED';
      merged.updatedAt = stamp;
    }
    const ics = taskToIcs(merged);
    const archiveIcs = archive ? taskToIcs(archive) : '';
    const archiveUid = archive ? archive.id : '';
    ctx.action = 'update';

    if (writeModeOf(ctx.credential) === WRITE_MODE_DIRECT) {
      if (archive) {
        await aiStore.applyChange(ctx.userId, {
          action: 'create',
          calendarId: located.calendarId,
          uid: archiveUid,
          ics: archiveIcs,
          source: 'ai-archive',
          credentialId: ctx.credential.id,
        });
      }
      let applied;
      try {
        applied = await aiStore.applyChange(ctx.userId, {
          action: 'update',
          calendarId: located.calendarId,
          uid,
          ics,
          expectEtag: located.object.etag || null,
          source: ctx.source || 'ai',
          credentialId: ctx.credential.id,
        });
      } catch (err) {
        if (archive) {
          await aiStore.applyChange(ctx.userId, {
            action: 'delete',
            calendarId: located.calendarId,
            uid: archiveUid,
            source: 'ai-archive-rollback',
            credentialId: ctx.credential.id,
          }).catch(() => {});
        }
        throw err;
      }
      return {
        applied: true,
        etag: applied.etag,
        calendarId: located.calendarId,
        completed: merged.done,
        advanced: next !== null,
        archivedUid: archive ? archiveUid : null,
        task: taskPayload(ctx.credential, merged, located.calendarId, uid),
      };
    }
    const proposal = await aiStore.createProposal(ctx.userId, {
      action: 'update',
      calendarId: located.calendarId,
      uid,
      credentialId: ctx.credential.id,
      before: { etag: located.object.etag || null, ics: located.object.content, title: current.title || '' },
      after: {
        etag: null,
        ics,
        title: merged.title || '',
        ...(archive ? { archive: { uid: archiveUid, ics: archiveIcs } } : {}),
      },
      note: note || 'AI 请求完成任务',
    });
    return { applied: false, proposal: proposalView(proposal, ctx.nowMs) };
  }

  async function deleteTask(ctx, uid, { calendarId = '', note = '' } = {}) {
    // 定位容错在 locateTask 里统一做；回收站与删除写用命中的文件 uid。
    const located = await locateTask(ctx, uid, calendarId);
    if (!located) return null;
    uid = String(located.uid || '').trim() || bareUid(uid);
    await assertWritable(ctx, located.calendarId);
    let current = null;
    try {
      current = await taskFromIcs(located.object.content);
    } catch {
      return null;
    }
    if (!taskInWindow(ctx, current, located.object.content)) throw writeReject('out-of-window');
    ctx.action = 'delete';

    const direct = canDelete(ctx.credential, located.calendarId);
    if (direct) {
      if (!trash) {
        throw Object.assign(new Error('删除失败：回收站不可用，任务未删除'), { code: 'trash_unavailable', status: 500 });
      }
      const meta = await calendarMetaOf(ctx.userId, located.calendarId);
      let item = null;
      try {
        item = await trash.add(ctx.userId, {
          credentialId: ctx.credential.id,
          credentialLabel: ctx.credential.label || '',
          calendarId: located.calendarId,
          calendarName: meta ? (meta.displayName || meta.name || meta.id) : located.calendarId,
          uid,
          etag: located.object.etag || null,
          ics: located.object.content,
          title: current.title || '',
          retentionDays: (await aiStore.readSettings().catch(() => null))?.trashRetentionDays,
        });
      } catch {
        throw Object.assign(new Error('删除失败：回收站写入失败，任务未删除'), { code: 'trash_write_failed', status: 500 });
      }
      try {
        await aiStore.applyChange(ctx.userId, {
          action: 'delete',
          calendarId: located.calendarId,
          uid,
          expectEtag: located.object.etag || null,
          source: ctx.source || 'ai',
          credentialId: ctx.credential.id,
        });
      } catch (err) {
        await Promise.resolve(trash.drop(ctx.userId, item.id, { restoreAttachments: true })).catch(() => {});
        throw err;
      }
      return { applied: true, deleted: true, calendarId: located.calendarId, trashId: item.id, via: 'delete-mode-trash' };
    }
    const proposal = await aiStore.createProposal(ctx.userId, {
      action: 'delete',
      calendarId: located.calendarId,
      uid,
      credentialId: ctx.credential.id,
      before: { etag: located.object.etag || null, ics: located.object.content, title: current.title || '' },
      after: null,
      note: note || 'AI 请求删除任务',
    });
    return { applied: false, proposal: proposalView(proposal, ctx.nowMs) };
  }

  async function listProposals(ctx, status = '') {
    const list = await aiStore.listProposals(ctx.userId);
    const mine = [];
    for (const proposal of Array.isArray(list) ? list : []) {
      if (!proposal || proposal.credentialId !== ctx.credential.id) continue;
      const view = proposalView(proposal, ctx.nowMs);
      if (status && view.status !== status) continue;
      mine.push(view);
    }
    mine.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return mine;
  }

  /* ---------------------------------------------- MCP：AI 端代办批准（0.4.13 / M4 §4） */

  function agentApprovalDisabled() {
    return Object.assign(new Error('凭据未开启 AI 端代办批准，请到 FnCal 设置里打开，或在日历界面批准'), {
      code: 'agent_approval_disabled',
      status: 403,
    });
  }

  /**
   * MCP list_proposals：只列**本凭据自己产生的**、pending、且所属日历仍可读的提案。
   * 不返回 ICS、不返回别家凭据的提案；卡片用的时间/地点沿用 0.4.10 的
   * proposalFieldsOfIcs（只在服务端解析，前端拿不到整份 ICS）。
   */
  async function listAgentProposals(ctx, { ids = null } = {}) {
    if (!canAgentApprove(ctx.credential)) throw agentApprovalDisabled();
    const mine = await listProposals(ctx, 'pending');
    // 0.4.22（M4 §S3）：审批链接只展示自己绑定的那几条；ids 为空仍按全部处理。
    const wanted = Array.isArray(ids) && ids.length ? new Set(ids.map((id) => String(id))) : null;
    const metas = await aiStore.listCalendarMetasFor(ctx.userId);
    const names = new Map((Array.isArray(metas) ? metas : []).map((meta) => [meta.id, meta.displayName || meta.name || meta.id]));
    const rows = [];
    for (const proposal of mine) {
      if (wanted && !wanted.has(String(proposal.id))) continue;
      const stored = (await aiStore.getProposal(ctx.userId, proposal.id)) || {};
      const before = stored.before && typeof stored.before === 'object' ? stored.before : {};
      const after = stored.after && typeof stored.after === 'object' ? stored.after : {};
      // 0.7.11（M6 §4）：标签提案不看 calendarId（标签全局可见）；只有事件提案才按日历可读性过滤。
      const tagProposal = String(proposal.action || '').startsWith('tag_');
      if (!tagProposal && !isReadable(ctx.credential, proposal.calendarId)) continue;
      if (tagProposal) {
        rows.push({
          id: proposal.id,
          action: proposal.action,
          tagId: proposal.tagId || null,
          tag: tagProposalCardOf(proposal.action, before, after),
          calendarId: null,
          calendarName: '',
          uid: null,
          title: '',
          summary: '',
          description: '',
          note: typeof stored.note === 'string' ? stored.note : '',
          start: null,
          end: null,
          allDay: false,
          location: '',
          expiresAt: proposal.expiresAt || null,
          createdAt: proposal.createdAt || null,
          writable: true,
        });
        continue;
      }
      const ics = after.ics || before.ics || '';
      const fields = ics ? proposalFieldsOfIcs(ics) : { start: null, end: null, allDay: false, location: '', description: '' };
      rows.push({
        id: proposal.id,
        action: proposal.action,
        calendarId: proposal.calendarId,
        calendarName: names.get(proposal.calendarId) || proposal.calendarId,
        uid: proposal.uid,
        title: String(after.title || before.title || '').slice(0, 500),
        summary: typeof after.summary === 'string' ? after.summary : '',
        // 0.5.2：审批页与提案队列同款——正文一行显示日程描述，AI 备注只作 title。
        description: fields.description || '',
        note: typeof stored.note === 'string' ? stored.note : '',
        start: fields.start,
        end: fields.end,
        allDay: fields.allDay === true,
        location: fields.location,
        expiresAt: proposal.expiresAt || null,
        createdAt: proposal.createdAt || null,
        writable: isWritable(ctx.credential, proposal.calendarId),
      });
    }
    return rows;
  }

  /**
   * MCP approve_proposal / reject_proposal：
   *   ① 凭据必须显式打开 agentApproval（关闭时任何路径都拒绝）；
   *   ② 只处理本凭据自己的 pending 提案，别家凭据 / 不存在一律 missing（不证明存在性）；
   *   ③ 批准前**再校验**提案所属日历仍可见且是写档（防改权限后越权）。
   */
  /**
   * 0.4.19（M4 §1 S5 的回收站口径）：AI 端受理「删除类」提案时，若该凭据**当前**
   * deleteMode 是回收站，先写回收站再受理；写失败不删、受理失败回滚条目。
   * 与 0.4.15 网页端 `acceptProposalSafely` 同一顺序（先写回收站 → 再受理 → 失败回滚），
   * 只是这里的决策来源是 AI（`decidedBy:'agent'`），所以留在服务层而不是 REST 路由里。
   * 提案模式（默认）行为不变：不写回收站、直接 applyChange。
   */
  async function acceptProposalForAgent(ctx, proposal) {
    let item = null;
    if (
      proposal
      && proposal.action === 'delete'
      && trash
      && typeof trash.add === 'function'
      && deleteModeOf(ctx.credential) === DELETE_MODE_TRASH
    ) {
      const snapshot = proposal.before && typeof proposal.before === 'object' ? proposal.before : {};
      const settings = await aiStore.readSettings().catch(() => null);
      const meta = await calendarMetaOf(ctx.userId, proposal.calendarId).catch(() => null);
      try {
        item = await trash.add(ctx.userId, {
          credentialId: ctx.credential.id,
          credentialLabel: ctx.credential.label || '',
          calendarId: proposal.calendarId,
          calendarName: meta ? (meta.displayName || meta.name || meta.id) : proposal.calendarId,
          uid: proposal.uid,
          etag: snapshot.etag || null,
          ics: snapshot.ics || '',
          title: snapshot.title || '',
          retentionDays: settings ? settings.trashRetentionDays : undefined,
        });
      } catch {
        // 硬规则：回收站写不进来就不删。
        throw Object.assign(new Error('删除失败：回收站写入失败，日程未删除'), {
          code: 'trash_write_failed',
          status: 500,
        });
      }
    }
    try {
      const saved = await aiStore.acceptProposal(ctx.userId, proposal.id, { decidedBy: 'agent' });
      if (item && saved && saved.missing) {
        await Promise.resolve(trash.drop(ctx.userId, item.id, { restoreAttachments: true })).catch(() => {});
      }
      return saved;
    } catch (err) {
      if (item) await Promise.resolve(trash.drop(ctx.userId, item.id, { restoreAttachments: true })).catch(() => {});
      throw err;
    }
  }

  async function agentDecide(ctx, id, action, { reason = '' } = {}) {
    if (!canAgentApprove(ctx.credential)) throw agentApprovalDisabled();
    const proposal = await aiStore.getProposal(ctx.userId, id);
    if (!proposal || proposal.credentialId !== ctx.credential.id) return { missing: true };
    // 0.7.11（M6 §4）：标签提案不受日历可见性 / 写档约束（标签是全局注册表）。
    const tagProposal = String(proposal.action || '').startsWith('tag_');
    if (!tagProposal) {
      if (!isReadable(ctx.credential, proposal.calendarId)) return { missing: true };
      if (action === 'accept') {
        if (!isWritable(ctx.credential, proposal.calendarId)) return { missing: true };
        if (!(await aiStore.calendarExistsFor(ctx.userId, proposal.calendarId))) return { missing: true };
      }
    }
    if (action === 'accept') {
      ctx.action = 'proposal-accept';
      const saved = await acceptProposalForAgent(ctx, proposal);
      if (saved && saved.missing) return { missing: true };
      return { proposal: proposalView(saved, ctx.nowMs) };
    }
    ctx.action = 'proposal-reject';
    const saved = await aiStore.rejectProposal(ctx.userId, id, { reason, decidedBy: 'agent' });
    if (saved && saved.missing) return { missing: true };
    return { proposal: proposalView(saved, ctx.nowMs) };
  }
  /**
   * 0.8.0（任务书 §十）：年度总结数据（MCP `generate_annual_review` 用）。
   * 只统计凭据可读的日历；范围收在凭据时间窗与目标年份的交集里。
   * 返回 `{ model, range, clipped }`；`clipped` = 年份范围被时间窗裁过（要在返回文案里说）。
   */
  async function annualReview(ctx, { year, calendars: calendarsArg, calendar: calendarArg } = {}) {
    const nowMs = typeof ctx.nowMs === 'number' ? ctx.nowMs : now();
    const currentYear = new Date(nowMs).getFullYear();
    let targetYear = currentYear;
    if (year !== undefined && year !== null && String(year).trim() !== '') {
      const parsed = Number(String(year).trim());
      if (!Number.isInteger(parsed) || parsed < YEAR_MIN || parsed > YEAR_MAX) {
        throw invalidError('year', `年份需在 ${YEAR_MIN}–${YEAR_MAX} 之间`);
      }
      targetYear = parsed;
    }
    const yearBounds = yearRange(targetYear);
    const bounds = windowBounds(ctx.credential, nowMs);
    const from = Math.max(yearBounds.from, bounds.startMs);
    const to = Math.min(yearBounds.to, bounds.endMs);
    const clipped = from > yearBounds.from || to < yearBounds.to;

    // 0.8.28（②）：MCP 的年度总结与网页接口同口径——只统计「显示中」的日历。
    // 网页侧 `web/src/js/annual-summary.js` 只把当前开启的日历传给 `/api/v1/annual-summary`；
    // 这里按同一条规则（显式清单优先，否则看每个日历的 visible）在统计前过滤。
    const settings = await annualUserSettings(ctx);
    const readableCalendars = await listCalendars(ctx, settings);
    // 0.8.28：调用方点名日历 → 统计范围 = 点名 ∩ 凭据可读，**点名优先于网页开关**。
    // 没点名 → 走默认口径（可读 ∩ 开关）。点名里有解析不到的 → 结构化失败、零渲染。
    const requested = requestedCalendarNames({ calendars: calendarsArg, calendar: calendarArg });
    let calendars;
    let scopedToNamed = false;
    if (requested.length) {
      const { picked, missing } = resolveRequestedCalendars(readableCalendars, requested);
      if (missing.length) {
        const available = readableCalendars.map((meta) => String(meta.name || meta.id));
        const names = missing.map((name) => `「${name}」`).join('');
        throw Object.assign(
          new Error(`没找到这个日历${names}。可用日历：${available.length ? available.join('、') : '（暂无）'}`),
          { code: 'calendar_not_found', field: 'calendars', missing, available },
        );
      }
      calendars = picked;
      scopedToNamed = true;
    } else {
      calendars = readableCalendars.filter((meta) => meta.visible);
    }
    const calendarIds = calendars.map((meta) => meta.id);
    let events = [];
    if (calendarIds.length && from < to) {
      const expander = await loadExpander();
      const collected = await collectAnnualEvents({
        calendarIds,
        listObjects: (calendarId) => aiStore.listObjectsFor(ctx.userId, calendarId),
        expand: (event, rangeFrom, rangeTo) => (typeof expander === 'function'
          ? expander(event, rangeFrom, rangeTo)
          : []),
        from,
        to,
      });
      events = collected.events;
    }

    // 标签解析与网页 `tagForRecord` 同序：先 tagId，再 categories[0] 按名称查。
    // 分组名与组序决定条形图的组色（设计稿 §六），所以直接读注册表（含 groups）。
    const registry = tagStore
      ? await aiStore.withUser(ctx.userId, () => tagStore.list())
      : { tags: [] };
    const groupById = new Map();
    (Array.isArray(registry.groups) ? registry.groups : []).forEach((group, index) => {
      groupById.set(group.id, {
        name: group.name || '',
        order: Number.isInteger(group.order) ? group.order : index,
      });
    });
    const shapeTag = (tag) => {
      const group = groupById.get(tag.groupId) || null;
      return {
        name: tag.name,
        emoji: tag.emoji || '',
        group: group ? group.name : '',
        groupOrder: group ? group.order : -1,
      };
    };
    const byId = new Map();
    const byName = new Map();
    for (const tag of Array.isArray(registry.tags) ? registry.tags : []) {
      byId.set(tag.id, tag);
      if (tag.name) byName.set(tag.name, tag);
    }
    const tagOf = (record) => {
      if (!record) return null;
      if (record.tagId && byId.has(record.tagId)) return shapeTag(byId.get(record.tagId));
      const first = Array.isArray(record.categories) ? record.categories[0] : null;
      if (first && byName.has(first)) return shapeTag(byName.get(first));
      return null;
    };

    // 0.8.28（①）：重点色与「一周从哪天开始」都取自同一份 settings（已在上方读过）。
    const accent = settings.accentColor;
    const weekStartsOn = settings.weekStartsOn;

    const model = buildAnnualReviewData({
      events,
      calendars,
      tagOf,
      groups: [...groupById.values()].map((group) => ({ name: group.name, order: group.order })),
      year: targetYear,
      now: nowMs,
      accent: accent || undefined,
      weekStartsOn,
    });
    return {
      model,
      range: { from, to },
      clipped,
      // 点名时把要写进文案的日历名带上（多个用「、」连接）；没点名就是空数组。
      scopedCalendars: scopedToNamed ? calendars.map((meta) => String(meta.name || meta.id)) : [],
    };
  }

  return {
    availability,
    listCalendars,
    listTags,
    // 0.7.11（M6 §3）：标签三件套（提案 / 直接由 canTagWrite 决定）
    createTag,
    updateTag,
    deleteTag,
    hasWritableCalendar,
    effectiveRange,
    targetCalendars,
    listEvents,
    annualReview,
    locateEvent,
    getEvent,
    freeBusy,
    createEvent,
    updateEvent,
    deleteEvent,
    // 0.8.37（任务书 §B）：任务五件套（列表 / 单条 / 新建 / 修改 / 完成推进 / 删除）
    listTasks,
    getTask,
    // 0.9.9（P5）：附件删除预检要拿到任务对象本身（内容里有 DUE 与绑定目录），
    // 与四个任务写工具共用同一套 uid 容错规则，不另写一份定位逻辑。
    locateTaskObject: locateTask,
    createTask,
    updateTask,
    completeTask,
    deleteTask,
    listProposals,
    listAgentProposals,
    agentDecide,
    objectInWindow,
    writeWithinWindow,
    buildIcs,
    proposalView,
    eventPayload,
    taskPayload,
    notFoundBody: () => ({ ...NOT_FOUND_BODY }),
  };
}
