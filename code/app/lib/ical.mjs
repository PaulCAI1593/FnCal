// iCalendar helpers (product backend).
//
// Parsing and recurrence expansion are delegated to **vendored** copies of the
// modules the frontend used (app/vendor/ical/, MIT, copied read-only from
// HeyPuter/everything @ 1781457). The product package must not depend on the
// `.refs` checkout, so the vendor copies are the default; the env overrides are
// only for local experiments.
//   ics.js        -> parseICS(text)          : VEVENT blocks, RRULE, RECURRENCE-ID,
//                                              EXDATE, folded into the app's event model
//   recurrence.js -> expandOccurrences(...)   : occurrences of a series in a range,
//                                              overrides applied and exdates skipped
//
// We only *read* them; what the server stores is always the client's raw bytes.
// VTODO is not modelled by the app parser, so it gets a small line-level reader
// here (DTSTART/DUE only — enough for RFC 4791 time-range filtering).

import { randomUUID } from 'node:crypto';

import { uidOf } from '../store/file-store.mjs';
import {
  LUNAR_RULE_MONTHLY,
  LUNAR_RULE_YEARLY,
  dateDigitsOf,
  lunarInfoOf,
  lunarOfInstant,
  lunarRepeatDates,
  parseLunarMonthDay,
} from './lunar.mjs';
import {
  dateDigits,
  isIanaTimeZone,
  offsetMsAt,
  utcDateDigits,
  utcDigits,
  vtimezoneLines,
  wallDigits,
} from './vtimezone.mjs';
import { COLOR_HEX_RE, COLOR_PALETTE_KEYS, normalColorValue } from './colors.mjs';

const MODULE_BASE = new URL('../vendor/ical/', import.meta.url);

const icsModuleUrl = process.env.CALDAV_ICS_MODULE || new URL('ics.js', MODULE_BASE).href;
const recurrenceModuleUrl = process.env.CALDAV_RECURRENCE_MODULE || new URL('recurrence.js', MODULE_BASE).href;

const YEAR_MS = 365 * 24 * 60 * 60 * 1000;
const MIN_TIME = -8.64e15;
const MAX_TIME = 8.64e15;

let parseICS = null;
let expandOccurrences = null;
let loadError = null;

export async function loadIcsParser() {
  if (parseICS || loadError) return parseICS;
  try {
    const [icsMod, recMod] = await Promise.all([import(icsModuleUrl), import(recurrenceModuleUrl)]);
    parseICS = icsMod.parseICS;
    expandOccurrences = recMod.expandOccurrences;
  } catch (err) {
    loadError = err;
    console.warn('[ical] falling back to line-level parsing:', err.message);
  }
  return parseICS;
}

export function icsLoadError() {
  return loadError;
}

/* --------------------------------------------------------------- components */

function unfold(text) {
  // RFC 5545 §3.1: CRLF followed by space/tab continues the previous line.
  return String(text || '').replace(/\r?\n[ \t]/g, '');
}

function lines(text) {
  return unfold(text).split(/\r?\n/);
}

/** Component kinds present in the payload ('VEVENT', 'VTODO'). */
export function componentsOf(text) {
  const out = new Set();
  for (const line of lines(text)) {
    const m = /^BEGIN:(VEVENT|VTODO)\s*$/i.exec(line.trim());
    if (m) out.add(m[1].toUpperCase());
  }
  return out;
}

/** The component a resource holds; VEVENT wins if a payload mixes them. */
export function componentOf(text) {
  const kinds = componentsOf(text);
  if (kinds.has('VEVENT')) return 'VEVENT';
  if (kinds.has('VTODO')) return 'VTODO';
  return '';
}

/** True for a well-formed VCALENDAR carrying at least one VEVENT or VTODO. */
export function looksLikeCalendar(text) {
  const s = String(text || '');
  return /BEGIN:VCALENDAR/i.test(s)
    && (componentsOf(s).size > 0)
    && /END:VCALENDAR/i.test(s);
}

/* ------------------------------------------------------------------ helpers */

function lineValue(text, name) {
  const re = new RegExp(`^${name}(?:;[^:\\r\\n]*)?:(.*)$`, 'im');
  const m = re.exec(unfold(text));
  return m ? m[1].trim() : '';
}

/** `20261101T090000Z` / `20261101T090000` / `20261101` -> epoch ms (UTC for Z). */
export function parseIcsDate(value) {
  if (!value) return NaN;
  const v = String(value).trim();
  let m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/.exec(v);
  if (m) return Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${m[7] ? 'Z' : ''}`);
  m = /^(\d{4})(\d{2})(\d{2})$/.exec(v);
  if (m) return Date.parse(`${m[1]}-${m[2]}-${m[3]}T00:00:00Z`);
  return Date.parse(v);
}

/** Line-level VTODO times: DTSTART and DUE (RFC 5545 §3.8.2.2 / §3.8.2.3). */
function vtodoWindow(text) {
  const start = parseIcsDate(lineValue(text, 'DTSTART'));
  const due = parseIcsDate(lineValue(text, 'DUE'));
  return { start, due };
}

function overlaps(start, end, rangeStart, rangeEnd) {
  const s = Number.isFinite(start) ? start : rangeStart;
  const e = Number.isFinite(end) ? end : (Number.isFinite(start) ? start : rangeEnd);
  return e > rangeStart && s < rangeEnd;
}

/* ------------------------------------------------------- 农历重复（0.8.40） */

// 农历年表到 2100 年；聚合窗口不能越过它，否则 lunar-core 只能返回 null。
const LUNAR_SERIES_END = Date.UTC(2099, 11, 1);
const DAY_MS = 24 * 60 * 60 * 1000;

/** 某次农历落在公历哪一天，再套上主事件的时分秒（全天取本地零点）。 */
function lunarSlotStart(ev, date) {
  if (ev && ev.allDay) return new Date(date.y, date.m - 1, date.d).getTime();
  const base = new Date(Number(ev && ev.start));
  return new Date(
    date.y,
    date.m - 1,
    date.d,
    base.getHours(),
    base.getMinutes(),
    base.getSeconds(),
    base.getMilliseconds(),
  ).getTime();
}

/**
 * 农历重复（每年 / 每月）系列在 `[rangeStart, rangeEnd)` 内的各次。
 *
 * 0.8.40：农历系列不写 RRULE（0.2.12 口径），`expandOccurrences` 看不见它，所以
 * `matchesTimeRange` / `occurrencesInRange` / MCP 的 `list_events` 都只能用
 * `overlaps(ev.start, …)` 判主事件——主事件不在区间时整条丢，区间内的各次也读不回来。
 * 这里用与 RDATE 同一套 `lunar-core` 展开，按调用方给的区间算跨度（不是「现在 + 24 个月」）。
 *
 * 返回 `[{ start, end, recurrenceId }]`，升序；不含 DTSTART 当天（它由主事件自己承担），
 * 已跳过 EXDATE，单次覆盖按它自己的时间算、`recurrenceId` 仍是原规则槽位。
 */
export function lunarOccurrencesInRange(ev, rangeStart, rangeEnd) {
  const from = Number.isFinite(rangeStart) ? rangeStart : MIN_TIME;
  const to = Number.isFinite(rangeEnd) ? Math.min(rangeEnd, LUNAR_SERIES_END) : LUNAR_SERIES_END;
  return lunarSlotOccurrences(ev, from, to)
    .filter((occ) => occ.end > from && occ.start < to)
    .map(({ start, end, recurrenceId }) => ({ start, end, recurrenceId }));
}

/**
 * 按**规则槽位**取各次（槽位落在 `[spanStart, spanEnd)`），不看覆盖挪到哪一天。
 * 单次覆盖的时间照它自己的算，`recurrenceId` 仍是原槽位；EXDATE 与 DTSTART 当天跳过。
 */
export function lunarSlotOccurrences(ev, spanStart, spanEnd) {
  if (!ev) return [];
  const info = lunarInfoOf(ev);
  if (!info.yearly && !info.monthly) return [];
  const masterStart = Number(ev.start);
  if (!Number.isFinite(masterStart) || !info.month || !info.day) return [];
  const from = Number.isFinite(spanStart) ? spanStart : MIN_TIME;
  const to = Number.isFinite(spanEnd) ? Math.min(spanEnd, LUNAR_SERIES_END) : LUNAR_SERIES_END;
  if (!(to > from)) return [];
  const startLunar = lunarOfInstant(masterStart);
  if (!startLunar) return [];

  const endLunar = lunarOfInstant(to);
  const endYear = endLunar ? endLunar.year : startLunar.year + 200;
  const endMonth = endLunar ? endLunar.month : startLunar.month;
  const years = Math.max(0, endYear - startLunar.year) + 1;
  const months = Math.max(0, (endYear - startLunar.year) * 12 + (endMonth - startLunar.month)) + 1;

  // 0.2.12 的老系列可能只有 X-FNCAL-LUNAR-RULE/-DATE、没有 MARK，lunarRepeatDates 会因
  // `info.mark` 为空直接返回空表；这里补上标记，字段本身仍取事件上的值。
  const record = { ...ev, lunar: true };
  let dates = [];
  try {
    dates = lunarRepeatDates(record, { now: masterStart, years, months }).dates;
  } catch {
    return [];
  }

  const exdates = new Set((Array.isArray(ev.exdates) ? ev.exdates : []).map(Number));
  const overrides = ev.overrides && typeof ev.overrides === 'object' ? ev.overrides : {};
  const duration = Number.isFinite(ev.end) && ev.end > masterStart
    ? ev.end - masterStart
    : (ev.allDay ? DAY_MS : 0);

  const out = [];
  const seen = new Set();
  for (const date of dates) {
    const slot = lunarSlotStart(ev, date);
    if (!Number.isFinite(slot) || slot <= masterStart) continue;
    if (slot < from || slot >= to) continue;
    if (exdates.has(slot)) continue;
    const override = overrides[slot] || overrides[String(slot)] || null;
    const startMs = override && Number.isFinite(override.start) ? override.start : slot;
    const endMs = override && Number.isFinite(override.end) ? override.end : startMs + duration;
    if (seen.has(slot)) continue;
    seen.add(slot);
    out.push({ start: startMs, end: endMs, recurrenceId: slot });
  }
  out.sort((a, b) => a.start - b.start);
  return out;
}

/* -------------------------------------------------------------- time ranges */

/**
 * Events in one iCalendar object (recurrence overrides are folded into
 * `overrides` by parseICS). Returns the app-model events, or a line-level
 * fallback when the app parser is unavailable.
 */
export async function eventsOf(text) {
  const parser = await loadIcsParser();
  if (parser) {
    try {
      const parsed = parser(text);
      if (Array.isArray(parsed)) {
        return withLunarFields(parsed.filter((e) => e && Number.isFinite(e.start)), text);
      }
    } catch {
      /* fall through to the line-level reader */
    }
  }
  const start = parseIcsDate(lineValue(text, 'DTSTART'));
  const end = parseIcsDate(lineValue(text, 'DTEND'));
  return withLunarFields(
    [{ start, end, allDay: !/T/.test(lineValue(text, 'DTSTART')), recurrence: null }],
    text,
  );
}

/**
 * 0.8.40：农历标记只写在 `X-FNCAL-LUNAR*` 属性上，vendored 解析器不认识它们，
 * 所以 `eventsOf` 出来的实例没有 `lunarRule` / `lunarMonth` / `lunarDay`。
 * 这里把主实例的农历字段补回（覆盖实例不动，与 ai-service 的 `attachRuleFields` 同口径），
 * 让 DAV 时间范围判定、忙碌区间、MCP 读端点都能认农历重复。
 */
function withLunarFields(events, text) {
  const list = Array.isArray(events) ? events : [];
  if (!list.length || !/X-FNCAL-LUNAR/i.test(String(text || ''))) return list;
  let master = null;
  try {
    master = lunarOfBlock(childComponents(calendarTree(text), 'VEVENT')[0] || null);
  } catch {
    master = null;
  }
  if (!master) return list;
  for (const ev of list) {
    if (!ev || ev.recurrenceId) continue;
    for (const key of Object.keys(master)) {
      if (ev[key] === undefined || ev[key] === null) ev[key] = master[key];
    }
  }
  return list;
}

/**
 * RFC 4791 §9.9 time-range test.
 *
 * - Non-recurring VEVENT: plain overlap test.
 * - Recurring VEVENT: `expandOccurrences` expands the rule inside the window,
 *   applies RECURRENCE-ID overrides (including ones moved into the window from
 *   outside) and skips EXDATEs. This is what makes a calendar-query for "next
 *   month" return a weekly series whose master started last year.
 * - VTODO: overlap on DTSTART/DUE; a VTODO with neither is always returned.
 * - No time-range at all: everything matches.
 */
export async function matchesTimeRange(text, timeRange) {
  const hasRange = timeRange && (Number.isFinite(timeRange.start) || Number.isFinite(timeRange.end));
  if (!hasRange) return true;

  let rangeStart = Number.isFinite(timeRange.start) ? timeRange.start : MIN_TIME;
  let rangeEnd = Number.isFinite(timeRange.end) ? timeRange.end : MAX_TIME;
  // Bound an open-ended window so a daily rule does not try to enumerate
  // centuries; clients normally send both bounds (window is then exact).
  if (!Number.isFinite(rangeEnd)) rangeEnd = Math.min(MAX_TIME, rangeStart + 10 * YEAR_MS);
  if (!Number.isFinite(rangeStart)) rangeStart = Math.max(MIN_TIME, rangeEnd - 10 * YEAR_MS);

  const events = await eventsOf(text);
  const expander = expandOccurrences;

  for (const ev of events) {
    const start = ev.start;
    const end = Number.isFinite(ev.end) ? ev.end : start;
    if (!Number.isFinite(start)) continue;

    if (ev.recurrence && typeof expander === 'function') {
      try {
        if (expander(ev, rangeStart, rangeEnd).length > 0) return true;
      } catch {
        /* malformed rule: fall back to the master's own window */
      }
      // The master itself can overlap even when expansion produced nothing
      // (e.g. an unusual rule shape): do not hide the resource from the client.
      if (overlaps(start, end, rangeStart, rangeEnd)) return true;
      continue;
    }
    // 0.8.40：农历重复没有 RRULE，按区间自己展开，否则起始日不在区间就整条漏。
    if (lunarOccurrencesInRange(ev, rangeStart, rangeEnd).length > 0) return true;
    if (overlaps(start, end, rangeStart, rangeEnd)) return true;
  }

  // VTODO-only payloads: the app parser yields no VEVENT.
  if (events.length === 0) {
    const kinds = componentsOf(text);
    if (kinds.has('VTODO')) {
      const { start, due } = vtodoWindow(text);
      if (!Number.isFinite(start) && !Number.isFinite(due)) return true; // undated todo
      const todoEnd = Number.isFinite(due) ? due : start;
      return overlaps(start, todoEnd, rangeStart, rangeEnd);
    }
  }
  return false;
}

/** Occurrence count inside a window — used by the conformance output only. */
export async function occurrencesInRange(text, timeRange) {
  const events = await eventsOf(text);
  const expander = expandOccurrences;
  const rangeStart = Number.isFinite(timeRange && timeRange.start) ? timeRange.start : MIN_TIME;
  const rangeEnd = Number.isFinite(timeRange && timeRange.end) ? timeRange.end : MAX_TIME;
  let count = 0;
  for (const ev of events) {
    if (ev.recurrence && typeof expander === 'function') {
      try {
        count += expander(ev, rangeStart, rangeEnd).length;
        continue;
      } catch {
        /* fall through */
      }
    }
    // 0.8.40：农历各次不算进主事件那一条，要单独计数。
    count += lunarOccurrencesInRange(ev, rangeStart, rangeEnd).length;
    if (overlaps(ev.start, Number.isFinite(ev.end) ? ev.end : ev.start, rangeStart, rangeEnd)) count += 1;
  }
  return count;
}

/** Convenience summary used by the report/debug endpoint. */
export async function summarize(text) {
  const events = await eventsOf(text);
  return {
    uid: uidOf(text),
    component: componentOf(text),
    events: events.length,
    recurring: Boolean(events[0] && events[0].recurrence),
    overrides: events[0] && events[0].overrides ? Object.keys(events[0].overrides).length : 0,
    start: events[0] && Number.isFinite(events[0].start) ? new Date(events[0].start).toISOString() : null,
    end: events[0] && Number.isFinite(events[0].end) ? new Date(events[0].end).toISOString() : null,
    allDay: events[0] ? events[0].allDay : null,
  };
}

export { uidOf };

/**
 * 从 iCalendar 文本里**同步**取首个 VEVENT 的 SUMMARY（0.3.6）。
 *
 * 用途：旧提案只存了 `{etag, ics}`，用户侧提案队列要显示标题，缺 `title` 字段时
 * 用它从 ICS 兜底。刻意不依赖 `parseICS`（那是异步、还要加载 vendor 解析器，
 * 而这里只需要一行文本）；RFC 5545 的折行（CRLF + 单个空格/Tab 续行）与 TEXT
 * 转义（`\\n` `\\,` `\\;` `\\\\`）都必须处理。**解析失败返回空串，绝不抛错**——
 * 列表接口不能因为一条坏提案整页 500。
 */
export function summaryOfIcs(text) {
  if (typeof text !== 'string' || !text) return '';
  try {
    // 先解 CRLF 折行，再解 LF 折行（两种都可能有）；行首的续行标记只有空格或 Tab。
    const unfolded = text.replace(/\r\n[ \t]/g, '').replace(/\n[ \t]/g, '').replace(/\r\n?/g, '\n');
    let inEvent = false;
    for (const line of unfolded.split('\n')) {
      const name = line.slice(0, 64).toUpperCase();
      if (name.startsWith('BEGIN:VEVENT')) {
        inEvent = true;
        continue;
      }
      if (name.startsWith('END:VEVENT')) {
        inEvent = false;
        continue;
      }
      if (!inEvent) continue;
      if (!/^SUMMARY(?:[;:])/i.test(line)) continue;
      return unescapeIcsText(icsPropertyValue(line));
    }
    return '';
  } catch {
    return '';
  }
}

/** 取属性值：第一个不在双引号里的 `:` 之后的部分（参数里的 `:` 不能当分隔符）。 */
function icsPropertyValue(line) {
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === '"') quoted = !quoted;
    else if (char === ':' && !quoted) return line.slice(index + 1);
  }
  return '';
}

/* ============================ 0.4.10 提案卡片字段 ============================ */
/* 用户侧提案队列要显示「时间」与「地点」；这两个字段只从**该快照自己的 ICS** 里取， */
/* 不回整份 ICS。解析失败一律给空值（null / false / ''），绝不让列表接口 500。 */

const PROPOSAL_LOCATION_MAX = 200;
// 0.5.2：日程描述与提案卡片同一行口径，截断 400 字符（比地点长，仍单行省略）。
const PROPOSAL_DESCRIPTION_MAX = 400;

/** DTSTART/DTEND 的原始值 -> epoch ms（TZID 按该时区换算；floating 按 UTC 解释）。 */
function instantOfDateProp(info) {
  if (!info || !info.raw) return NaN;
  if (info.kind === 'DATE') {
    // 0.4.12：兼容 `20261121` 与 `2026-11-21`（旧包 / 外部导入可能带连字符）。
    const m = /^(\d{4})-?(\d{2})-?(\d{2})$/.exec(info.raw);
    return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : NaN;
  }
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/i.exec(info.raw);
  if (!m) return parseIcsDate(info.raw);
  const wall = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
  if (m[7]) return wall;
  const zone = info.tzid;
  if (!zone || !isIanaTimeZone(zone)) return wall; // floating：按 UTC 解释，与服务器 TZ 无关
  // 墙上时间 -> 瞬时：先按猜测的偏移算一次，再按落点所在偏移校正一次（跨越 DST 边界也对）。
  let offset = offsetMsAt(wall, zone);
  let candidate = wall - offset;
  const corrected = offsetMsAt(candidate, zone);
  if (corrected !== offset) {
    offset = corrected;
    candidate = wall - offset;
  }
  return candidate;
}

/** epoch ms -> ISO 8601（带该时区偏移；无时区/全天用 UTC 的 `Z`）。 */
function isoOfInstant(ms, zone) {
  if (!Number.isFinite(ms)) return null;
  if (!zone || zone === 'UTC' || zone === 'floating' || !isIanaTimeZone(zone)) {
    return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
  }
  const offset = offsetMsAt(ms, zone);
  const wall = new Date(ms + offset);
  const sign = offset < 0 ? '-' : '+';
  const abs = Math.abs(offset);
  const hh = pad2(Math.floor(abs / 3_600_000));
  const mm = pad2(Math.floor((abs % 3_600_000) / 60_000));
  return `${wall.getUTCFullYear()}-${pad2(wall.getUTCMonth() + 1)}-${pad2(wall.getUTCDate())}`
    + `T${pad2(wall.getUTCHours())}:${pad2(wall.getUTCMinutes())}:${pad2(wall.getUTCSeconds())}${sign}${hh}:${mm}`;
}

const EMPTY_PROPOSAL_FIELDS = Object.freeze({ start: null, end: null, allDay: false, location: '', description: '' });

/**
 * 提案快照的卡片字段（0.4.10）：`{ start, end, allDay, location, description }`。
 *
 * - `start` / `end`：ISO 8601；定时事件用 ICS 的 TZID 换算成带偏移的本地时间，
 *   无时区（floating）与全天事件用 UTC 的 `Z`。
 * - `allDay`：DTSTART 是 `VALUE=DATE`（或 8 位日期）时为 true。
 * - `end`：无 DTEND 时——全天按 RFC 5545 默认 1 天（次日 00:00Z）；定时按同一瞬时。
 * - `location`：解 ICS 转义（`\\,` `\\n` `\\;` `\\\\`），截断 200 字符；没有则空串。
 * - `description`（0.5.2）：同日历转义口径，截断 400 字符；没有则空串。
 * - 坏 ICS / 没有 VEVENT / DTSTART 解析不出：返回全空值，不抛错。
 */
export function proposalFieldsOfIcs(text) {
  if (typeof text !== 'string' || !text.trim()) return { ...EMPTY_PROPOSAL_FIELDS };
  try {
    const block = childComponents(calendarTree(text), 'VEVENT')[0] || null;
    if (!block) return { ...EMPTY_PROPOSAL_FIELDS };
    const startProp = propNamed(block, 'DTSTART');
    if (!startProp) return { ...EMPTY_PROPOSAL_FIELDS };
    const startInfo = datePropInfo(startProp);
    const startMs = instantOfDateProp(startInfo);
    if (!Number.isFinite(startMs)) return { ...EMPTY_PROPOSAL_FIELDS };

    const allDay = Boolean(startInfo && startInfo.kind === 'DATE');
    const startZone = allDay ? null : zoneOfDateProp(startProp);
    const endProp = propNamed(block, 'DTEND');
    const endInfo = datePropInfo(endProp);
    const endMsRaw = instantOfDateProp(endInfo);
    // 无 DTEND：全天按 1 天（RFC 5545 §3.8.2.2），定时按 duration 0（同刻）。
    const endMs = Number.isFinite(endMsRaw) ? endMsRaw : (allDay ? startMs + 86_400_000 : startMs);
    const endZone = allDay ? null : zoneOfDateProp(endProp) || startZone;

    const locationProp = propNamed(block, 'LOCATION');
    const location = locationProp
      ? unescapeIcsText(String(locationProp.value ?? '')).slice(0, PROPOSAL_LOCATION_MAX)
      : '';

    const descriptionProp = propNamed(block, 'DESCRIPTION');
    const description = descriptionProp
      ? unescapeIcsText(String(descriptionProp.value ?? '')).slice(0, PROPOSAL_DESCRIPTION_MAX)
      : '';

    return {
      start: isoOfInstant(startMs, startZone),
      end: isoOfInstant(endMs, endZone),
      allDay,
      location,
      description,
    };
  } catch {
    return { ...EMPTY_PROPOSAL_FIELDS };
  }
}

/* ======================================================================== */
/* M3.4/M3.5 additions: free-busy, recurrence expand, JSON <-> iCal mapping  */
/* ======================================================================== */

function pad2(value) {
  return String(value).padStart(2, '0');
}

/** epoch ms -> `YYYYMMDDTHHMMSSZ` (UTC). */
export function formatUtc(ms) {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}T`
    + `${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}${pad2(d.getUTCSeconds())}Z`;
}

/** epoch ms -> `YYYYMMDD` (all-day DATE value). */
export function formatDateUtc(ms) {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}`;
}

function escapeIcsText(value) {
  return String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/\r?\n/g, '\\n')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,');
}

function unescapeIcsText(value) {
  // Single pass: a literal `\n` in the text arrives as `\\n` and must not be
  // turned into a newline by a later replace (the old chained version did).
  const text = String(value ?? '');
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch !== '\\' || i + 1 >= text.length) {
      out += ch;
      continue;
    }
    const next = text[++i];
    if (next === 'n' || next === 'N') out += '\n';
    else if (next === 't' || next === 'T') out += '\t';
    else out += next;
  }
  return out;
}

function icsLine(name, value) {
  return `${name}:${value}`;
}

/* ======================================================================== */
/* M3.9: VTIMEZONE-aware export/import + store.js model field mapping       */
/* ======================================================================== */

/* ------------------------------------------------------------- raw scanner */

/**
 * Unfolded, tree-shaped view of an iCalendar payload with property parameters
 * preserved. `parseICS` gives semantic fields but drops TZID params, STATUS,
 * TRANSP, CATEGORIES and VALARM descriptions — exactly what a lossless export
 * needs, so the two readers are combined (this one never invents dates).
 */
function scanCalendar(text) {
  const root = { name: 'ROOT', props: [], children: [] };
  const stack = [root];
  for (const rawLine of unfold(text).split(/\r?\n/)) {
    if (!rawLine) continue;
    const line = rawLine.replace(/\s+$/, '');
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const head = line.slice(0, colon);
    const value = line.slice(colon + 1);
    const segments = head.split(';');
    const name = segments[0].trim().toUpperCase();
    if (name === 'BEGIN') {
      const component = { name: value.trim().toUpperCase(), props: [], children: [] };
      stack[stack.length - 1].children.push(component);
      stack.push(component);
      continue;
    }
    if (name === 'END') {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const params = {};
    for (const segment of segments.slice(1)) {
      const eq = segment.indexOf('=');
      if (eq < 0) {
        params[segment.trim().toUpperCase()] = '';
      } else {
        let paramValue = segment.slice(eq + 1).trim();
        if (paramValue.length >= 2 && paramValue[0] === '"' && paramValue[paramValue.length - 1] === '"') {
          paramValue = paramValue.slice(1, -1);
        }
        params[segment.slice(0, eq).trim().toUpperCase()] = paramValue;
      }
    }
    stack[stack.length - 1].props.push({ name, params, value });
  }
  return root;
}

const childComponents = (component, name) => (component.children || []).filter((c) => c.name === name);
const propsNamed = (component, name) => (component.props || []).filter((p) => p.name === name);
const propNamed = (component, name) => propsNamed(component, name)[0] || null;

function calendarTree(text) {
  const root = scanCalendar(text);
  return childComponents(root, 'VCALENDAR')[0] || { name: 'VCALENDAR', props: [], children: [] };
}

/** Split on an unescaped delimiter (RFC 5545 §3.4 TEXT escaping). */
function splitUnescaped(value, delimiter = ',') {
  const out = [];
  let current = '';
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === '\\' && i + 1 < value.length) {
      current += ch + value[++i];
      continue;
    }
    if (ch === delimiter) {
      out.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  out.push(current);
  return out;
}

function datePropInfo(prop) {
  if (!prop) return null;
  const raw = String(prop.value || '').trim();
  const tzid = prop.params && prop.params.TZID ? String(prop.params.TZID) : '';
  const valueType = prop.params && prop.params.VALUE ? String(prop.params.VALUE).toUpperCase() : '';
  // 0.4.12：`VALUE=DATE` 之外，`20261121` 与历史/外部数据里的 `2026-11-21` 都算全天。
  const kind = valueType === 'DATE' || /^\d{4}-?\d{2}-?\d{2}$/.test(raw) ? 'DATE' : 'DATE-TIME';
  return { raw, tzid, kind, hasZ: /z$/i.test(raw), allDay: kind === 'DATE' };
}

/** IANA zone a date property is authored in: TZID | 'UTC' | 'floating'. */
function zoneOfDateProp(prop) {
  const info = datePropInfo(prop);
  if (!info) return undefined;
  if (info.kind === 'DATE') return undefined;
  if (info.tzid) return info.tzid;
  return info.hasZ ? 'UTC' : 'floating';
}

/** `-PT15M` / `-P1D` -> minutes before start (positive, absolute). */
function triggerMinutes(raw) {
  const text = String(raw || '').trim().toUpperCase();
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(text);
  if (!m) return null;
  const sign = m[1] === '-' ? -1 : 1;
  const minutes = Number(m[2] || 0) * 7 * 24 * 60
    + Number(m[3] || 0) * 24 * 60
    + Number(m[4] || 0) * 60
    + Number(m[5] || 0)
    + Math.round(Number(m[6] || 0) / 60);
  return Math.abs(sign * minutes);
}

function alarmsOf(component) {
  return childComponents(component, 'VALARM').map((alarm) => {
    const trigger = propNamed(alarm, 'TRIGGER');
    const action = propNamed(alarm, 'ACTION');
    const description = propNamed(alarm, 'DESCRIPTION');
    const raw = trigger ? String(trigger.value || '').trim() : '';
    return {
      trigger: raw,
      minutes: triggerMinutes(raw),
      action: action ? String(action.value || '').trim().toUpperCase() : 'DISPLAY',
      description: description ? unescapeIcsText(description.value) : '',
      related: trigger && trigger.params && trigger.params.RELATED ? String(trigger.params.RELATED).toUpperCase() : 'START',
    };
  });
}

const localDateDigits = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;
};

/** 本地当天最后一毫秒（`UNTIL;VALUE=DATE` 读回用）。 */
const endOfLocalDay = (ms) => {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999).getTime();
};

/**
 * 0.4.12：`YYYYMMDD` / `YYYY-MM-DD` -> RFC 5545 要求的压缩 8 位 `YYYYMMDD`。
 * 无法识别返回空串（调用方据此回退）。写 ICS 前必须过这一步：`startDate`/`endDate`
 * 可能来自旧包或外部导入，不能假定已经是 8 位。
 */
export function compactDate(value) {
  const m = /^(\d{4})-?(\d{2})-?(\d{2})$/.exec(String(value === undefined || value === null ? '' : value).trim());
  return m ? `${m[1]}${m[2]}${m[3]}` : '';
}

/**
 * 0.4.12：瞬时 -> 某个时区里的日历日期 `YYYYMMDD`（全天事件不能依赖服务器 TZ）。
 *
 * - `zone` 是 IANA 名称（`Asia/Shanghai` / `UTC`）时按其墙上日期取；
 * - 是固定偏移（`+08:00` / `-05:00`）时按该偏移换算；
 * - 缺省或无法识别时按 `+08:00`（用户默认时区），绝不回落到 `new Date()` 的本地字段。
 */
export function dateDigitsInZone(ms, zone) {
  if (!Number.isFinite(ms)) return '';
  const name = String(zone || '').trim();
  if (name === 'UTC') return utcDateDigits(ms);
  if (name && isIanaTimeZone(name)) return dateDigits(ms, name);
  const offset = /^([+-])(\d{2}):?(\d{2})$/.exec(name);
  const offsetMs = offset
    ? (offset[1] === '-' ? -1 : 1) * (Number(offset[2]) * 60 + Number(offset[3])) * 60_000
    : 8 * 60 * 60_000;
  const shifted = new Date(ms + offsetMs);
  return `${shifted.getUTCFullYear()}${pad2(shifted.getUTCMonth() + 1)}${pad2(shifted.getUTCDate())}`;
}

function addDaysToDateDigits(digits, days) {
  const compact = compactDate(digits);
  const m = /^(\d{4})(\d{2})(\d{2})$/.exec(compact);
  if (!m) return '';
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days));
  return `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}`;
}

/* ------------------------------------------------------------------- UID */

export function uidDomain() {
  const value = String(globalThis.__FNCAL_UID_DOMAIN__ || 'caldav.local').trim().replace(/^@+/, '');
  return value || 'caldav.local';
}

/**
 * UID for an exported record (M3.9 rule).
 * A UID that already carries a domain (`local@domain`) is preserved verbatim —
 * UIDs written by a client through DAV are never rewritten. A bare id from the
 * web model gets `@<uidDomain>`; a missing id is generated.
 */
export function uidFor(record = {}) {
  const raw = String(record.uid || record.id || '').trim();
  if (!raw) return `${randomUUID()}@${uidDomain()}`;
  return raw.includes('@') ? raw : `${raw}@${uidDomain()}`;
}

/* -------------------------------------------------------------- VTIMEZONE */

const PRODID = '-//FnCal//FnCal//EN';
const WEEKDAY_TOKENS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

/** Emit one VTIMEZONE per referenced IANA zone; UTC/floating need none. */
function pushVtimezones(lines, zones, aroundMs, log) {
  const emitted = new Set();
  for (const zone of zones) {
    if (!zone || zone === 'UTC' || zone === 'floating' || emitted.has(zone)) continue;
    if (!isIanaTimeZone(zone)) continue;
    emitted.add(zone);
    const block = vtimezoneLines(zone, aroundMs);
    if (block) lines.push(...block);
    else log(`无法为时区 ${zone} 生成 VTIMEZONE（Intl 不可用），按 UTC 导出`);
  }
  return emitted;
}

/* --------------------------------------------------------------- folding */

/** RFC 5545 §3.1 folding: ≤75 octets per physical line, never split UTF-8. */
function foldLine(line) {
  if (Buffer.byteLength(line, 'utf8') <= 75) return line;
  const out = [];
  let current = '';
  let size = 0;
  for (const ch of line) {
    const bytes = Buffer.byteLength(ch, 'utf8');
    if (size + bytes > 75) {
      out.push(current);
      current = ` ${ch}`; // continuation lines start with one space
      size = 1 + bytes;
    } else {
      current += ch;
      size += bytes;
    }
  }
  out.push(current);
  return out.join('\r\n');
}

const serialize = (lines) => `${lines.map(foldLine).join('\r\n')}\r\n`;

function dateTimeLines(name, ms, { allDay, dateValue, zone, wallValue, usableZone, log }) {
  if (allDay) return [`${name};VALUE=DATE:${dateValue}`];
  if (!Number.isFinite(ms)) return [];
  if (zone === 'floating' && wallValue) return [`${name}:${wallValue}`];
  if (!zone || zone === 'UTC' || zone === 'floating' || !usableZone) {
    if (zone && zone !== 'UTC' && zone !== 'floating' && !usableZone && log) {
      log(`时区 ${zone} 无法生成 VTIMEZONE，已退化为 UTC 输出`);
    }
    return [`${name}:${utcDigits(ms)}`];
  }
  return [`${name};TZID=${zone}:${wallDigits(ms, zone)}`];
}

function propertyLines(record, titleFallback = '') {
  const lines = [];
  const push = (name, value) => lines.push(icsLine(name, value));
  push('SUMMARY', escapeIcsText(record.title || ''));
  if (record.description) push('DESCRIPTION', escapeIcsText(record.description));
  if (record.location) push('LOCATION', escapeIcsText(record.location));
  if (record.status) push('STATUS', String(record.status).toUpperCase());
  if (String(record.transp || '').toUpperCase() === 'TRANSPARENT') push('TRANSP', 'TRANSPARENT');
  if (Array.isArray(record.categories) && record.categories.length) {
    push('CATEGORIES', record.categories.map((name) => escapeIcsText(name)).join(','));
  }
  // 0.7.0：标签 id 只在本机有意义（emoji 也只存在本地注册表），放 X- 属性里，
  // 外部客户端会忽略；标签名仍然写在 CATEGORIES 里，导出与互通不受影响。
  if (record.tagId) push('X-FNCAL-TAG', escapeIcsText(String(record.tagId)));
  // 0.9.1（D 项）：绑定的 NAS 文件夹（绝对路径，固定只读）。
  if (record.folder) push('X-FNCAL-FOLDER', escapeIcsText(String(record.folder)));
  // 0.9.35 R66：手动色（见 colorOfRecord 注释）。
  const color = colorOfRecord(record);
  if (color) push(COLOR_PROP, color);
  if (record.organizer && record.organizer.email) {
    const cn = record.organizer.name ? `;CN=${escapeIcsText(record.organizer.name)}` : '';
    push(`ORGANIZER${cn}`, `mailto:${record.organizer.email}`);
  }
  if (Array.isArray(record.guests)) {
    for (const guest of record.guests) {
      if (!guest || !guest.email) continue;
      const cn = guest.name ? `;CN=${escapeIcsText(guest.name)}` : '';
      const status = String(guest.status || 'needs-action').toLowerCase();
      const partstat = {
        accepted: 'ACCEPTED',
        declined: 'DECLINED',
        tentative: 'TENTATIVE',
        'needs-action': 'NEEDS-ACTION',
      }[status] || 'NEEDS-ACTION';
      push(`ATTENDEE${cn};PARTSTAT=${partstat};ROLE=REQ-PARTICIPANT;RSVP=TRUE`, `mailto:${guest.email}`);
    }
  }
  // 1.0.19（A2/R3）：本地账号发起人（uid / 名称）与无 email 的本地账号参与人。
  // 外部客户端会原样保留 X- 属性；读回见 organizerUidOf / localGuestsOf。
  for (const [name, value] of organizerIdLines(record)) push(name, value);
  for (const [name, value] of localGuestLines(record)) push(name, value);
  if (Number.isFinite(record.createdAt)) push('CREATED', utcDigits(record.createdAt));
  if (Number.isFinite(record.updatedAt)) push('LAST-MODIFIED', utcDigits(record.updatedAt));
  void titleFallback;
  return lines;
}

/** VALARM block for an event/task: lossless `alarms` first, `reminders` fallback. */
function alarmLines(record) {
  const out = [];
  const source = Array.isArray(record.alarms) && record.alarms.length
    ? record.alarms
    : (Array.isArray(record.reminders) ? record.reminders : []).map((minutes) => ({ minutes }));
  for (const alarm of source) {
    const minutes = Number.isFinite(Number(alarm.minutes)) ? Math.abs(Number(alarm.minutes)) : null;
    const rawTrigger = String(alarm.trigger || '').trim();
    const trigger = rawTrigger || `-PT${minutes == null ? 0 : minutes}M`;
    const related = String(alarm.related || 'START').toUpperCase();
    out.push(
      'BEGIN:VALARM',
      `ACTION:${alarm.action || 'DISPLAY'}`,
      `TRIGGER${related === 'END' ? ';RELATED=END' : ''}:${trigger}`,
      `DESCRIPTION:${escapeIcsText(alarm.description || `提醒：${record.title || ''}`.trim())}`,
      'END:VALARM',
    );
  }
  return out;
}

/** RRULE from a store.js recurrence rule (or the preserved raw rule). */
export function rruleText(record) {
  if (record.rruleRaw) return String(record.rruleRaw).trim();
  const rule = record.recurrence;
  if (!rule || !rule.freq) return '';
  const freq = String(rule.freq).toLowerCase();
  const parts = [`FREQ=${freq.toUpperCase()}`];
  if (Number(rule.interval) > 1) parts.push(`INTERVAL=${Number(rule.interval)}`);
  if (freq === 'weekly') {
    let indexes = (Array.isArray(rule.byWeekday) ? rule.byWeekday : [])
      .map((n) => Math.trunc(Number(n)))
      .filter((n) => Number.isInteger(n) && n >= 0 && n <= 6);
    const startMs = Number.isFinite(record.start) ? Number(record.start) : NaN;
    if (indexes.length && Number.isFinite(startMs) && !record.allDay) {
      // BYDAY 的星期名属于 DTSTART 自己的时区。DTSTART 无可用 TZID 时按 UTC
      // 写出，东八区的 16:26Z 已经是次日——不先反向旋转，导出再读回时整条
      // 星期的序列会漂一天（解析器 `vendor/ical/ics.js:610-628` 会正向旋转）。
      const zone = record.timezone && record.timezone !== 'UTC' && isIanaTimeZone(record.timezone)
        ? record.timezone
        : '';
      const digits = zone ? wallDigits(startMs, zone) : utcDigits(startMs);
      const digitDay = new Date(Date.UTC(
        Number(digits.slice(0, 4)),
        Number(digits.slice(4, 6)) - 1,
        Number(digits.slice(6, 8)),
      )).getUTCDay();
      const rot = (new Date(startMs).getDay() - digitDay + 7) % 7;
      if (rot) indexes = indexes.map((d) => (d - rot + 7) % 7);
    }
    const days = indexes.map((n) => WEEKDAY_TOKENS[n]).filter(Boolean);
    if (days.length) parts.push(`BYDAY=${days.join(',')}`);
  } else if (freq === 'monthly' && rule.monthlyMode === 'weekday') {
    const start = new Date(Number.isFinite(record.start) ? record.start : Date.now());
    const nth = rule.monthlyNth != null && Number.isFinite(Number(rule.monthlyNth))
      ? Number(rule.monthlyNth)
      : Math.ceil(start.getDate() / 7);
    parts.push(`BYDAY=${nth}${WEEKDAY_TOKENS[start.getDay()]}`);
  }
  if (rule.count != null && Number.isFinite(Number(rule.count))) {
    parts.push(`COUNT=${Math.trunc(Number(rule.count))}`);
  } else if (rule.until != null && Number.isFinite(Number(rule.until))) {
    parts.push(`UNTIL=${record.allDay ? utcDateDigits(Number(rule.until)) : utcDigits(Number(rule.until))}`);
  }
  return parts.join(';');
}

/**
 * 0.8.36：VTODO 的 RRULE → store.js recurrence 规则。
 *
 * `taskFromIcs` 是同步函数，而仓库里的 VEVENT 解析器是异步加载的，所以这里自己
 * 解析（只认 FREQ / INTERVAL / BYDAY / COUNT / UNTIL，其余片段忽略，第三方规则
 * 退化成 FnCal 能表达的那部分，绝不抛错——老任务读回必须稳）。
 *
 * @param {string} text RRULE 的值（不含 `RRULE:`）
 * @param {{start?: number, allDay?: boolean}} [anchor] 规则锚点（任务的到期时刻）
 */
export function rruleToRecurrence(text, { start = Date.now(), allDay = false } = {}) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const parts = new Map();
  for (const chunk of raw.split(';')) {
    const i = chunk.indexOf('=');
    if (i < 0) continue;
    parts.set(chunk.slice(0, i).trim().toUpperCase(), chunk.slice(i + 1).trim());
  }
  const freq = String(parts.get('FREQ') || '').toLowerCase();
  if (!['daily', 'weekly', 'monthly', 'yearly'].includes(freq)) return null;
  const out = {
    freq,
    interval: 1,
    byWeekday: null,
    wkst: null,
    monthlyMode: null,
    monthlyNth: null,
    count: null,
    until: null,
  };
  const interval = Math.round(Number(parts.get('INTERVAL')));
  if (Number.isFinite(interval) && interval >= 1) out.interval = Math.min(interval, 999);
  const byday = String(parts.get('BYDAY') || '')
    .toUpperCase()
    .split(',')
    .map((token) => token.trim())
    .filter(Boolean);
  if (freq === 'weekly') {
    const days = byday.map((token) => WEEKDAY_TOKENS.indexOf(token)).filter((n) => n >= 0);
    out.byWeekday = days.length ? [...new Set(days)].sort((a, b) => a - b) : [new Date(start).getDay()];
    out.wkst = 0;
  } else if (freq === 'monthly') {
    const m = /^([+-]?\d)(SU|MO|TU|WE|TH|FR|SA)$/.exec(byday[0] || '');
    const nth = m ? Math.trunc(Number(m[1])) : NaN;
    if (nth === -1 || (nth >= 1 && nth <= 5)) {
      out.monthlyMode = 'weekday';
      out.monthlyNth = nth;
    }
  }
  const count = Math.round(Number(parts.get('COUNT')));
  if (Number.isFinite(count) && count >= 1) out.count = Math.min(count, 999);
  const untilMs = parseIcsDate(parts.get('UNTIL'));
  if (Number.isFinite(untilMs)) {
    // 全天任务的 UNTIL 是 `YYYYMMDD` 浮点日期，读回按本地当天末刻算，否则 GMT+8
    // 下会把最后一个实例切掉。
    out.until = allDay ? endOfLocalDay(untilMs) : untilMs;
  }
  return out;
}

/* ------------------------------------------------------- 0.2.12 农历（C11-4） */

const LUNAR_MARK = 'X-FNCAL-LUNAR';
const LUNAR_DATE = 'X-FNCAL-LUNAR-DATE';
const LUNAR_LEAP = 'X-FNCAL-LUNAR-LEAP';
const LUNAR_RULE = 'X-FNCAL-LUNAR-RULE';
// 0.8.35：农历「自定义」只在间隔 >1 时写 INTERVAL，只有设了结束日期才写 UNTIL；
// 默认（每 1 年/月、不结束）不写，两个属性都不影响不认识的客户端。
const LUNAR_INTERVAL = 'X-FNCAL-LUNAR-INTERVAL';
const LUNAR_UNTIL = 'X-FNCAL-LUNAR-UNTIL';

/** 一个时间戳在本地日历上的 `YYYYMMDD`（农历 UNTIL 用，边界按本地日算）。 */
function lunarUntilDigits(ms) {
  const d = new Date(Number(ms));
  return Number.isFinite(d.getTime()) ? dateDigitsOf({ y: d.getFullYear(), m: d.getMonth() + 1, d: d.getDate() }) : '';
}

/** `YYYYMMDD` → UTC 毫秒（与 shared 侧 `solarMs` 同口径，只用于比较）。 */
function lunarUntilMs(text) {
  const s = String(text || '').trim();
  if (!/^\d{8}$/.test(s)) return null;
  const ms = Date.UTC(Number(s.slice(0, 4)), Number(s.slice(4, 6)) - 1, Number(s.slice(6, 8)));
  return Number.isFinite(ms) ? ms : null;
}

/**
 * 农历事件/任务的 `X-FNCAL-LUNAR*` 属性行。
 *
 * 单次：`X-FNCAL-LUNAR:1` + `X-FNCAL-LUNAR-DATE:M-D`（闰月再加 `-LEAP:1`）。
 * 农历重复：再加 `X-FNCAL-LUNAR-RULE:YEARLY-LUNAR|MONTHLY-LUNAR` + 动态算出的 `RDATE`
 * 列表；「自定义」的间隔与结束日期写成 `-INTERVAL` / `-UNTIL`（默认不写）。
 * 公历 `DTSTART/DTEND` 一律不动，普通客户端不认识 X- 属性也会原样保留。
 */
function lunarPropertyLines(record, { allDay = Boolean((record || {}).allDay), log = null } = {}) {
  const info = lunarInfoOf(record);
  if (!info.mark) return [];
  let month = info.month;
  let day = info.day;
  let leap = info.leap;
  if (!month || !day) {
    // 只勾了开关、没带农历字段（老数据/手工补的）→ 由 DTSTART 反推。
    const startMs = Number.isFinite(record.start) ? record.start : record.due;
    const lunar = lunarOfInstant(startMs);
    if (!lunar) return [`${LUNAR_MARK}:1`];
    month = lunar.month;
    day = lunar.day;
    leap = leap || lunar.leap;
  }
  const out = [`${LUNAR_MARK}:1`, `${LUNAR_DATE}:${month}-${day}`];
  if (leap) out.push(`${LUNAR_LEAP}:1`);
  const rule = info.yearly ? LUNAR_RULE_YEARLY : (info.monthly ? LUNAR_RULE_MONTHLY : '');
  if (rule) {
    out.push(`${LUNAR_RULE}:${rule}`);
    if (info.interval > 1) out.push(`${LUNAR_INTERVAL}:${info.interval}`);
    const untilDigits = info.until ? lunarUntilDigits(info.until) : '';
    if (untilDigits) out.push(`${LUNAR_UNTIL}:${untilDigits}`);
    const rdate = lunarRdateLine({
      ...record,
      lunarMonth: month,
      lunarDay: day,
      lunarLeap: leap,
      lunarRule: rule,
      lunarInterval: info.interval,
      lunarUntil: info.until,
    }, allDay, log);
    if (rdate) out.push(rdate);
  }
  return out;
}

/**
 * 每年农历重复的 RDATE 行（一次响应重算一次）。
 *
 * 全天事件：`RDATE;VALUE=DATE:YYYYMMDD,…`（任务书口径）；
 * 定时事件：保留原事件的钟点，带 TZID 的用 `RDATE;TZID=<zone>:YYYYMMDDTHHMMSS`，
 * 否则用 UTC 形式（普通客户端都能正确展开，且不会像 `RRULE:FREQ=YEARLY` 那样漂）。
 */
function lunarRdateLine(record, allDay, log, now = Date.now()) {
  const { dates } = lunarRepeatDates(record, { log, now });
  if (!dates.length) return '';
  if (allDay) return `RDATE;VALUE=DATE:${dates.map(dateDigitsOf).join(',')}`;
  const start = Number(record.start);
  if (!Number.isFinite(start)) return '';
  const zone = record.timezone && record.timezone !== 'UTC' && isIanaTimeZone(record.timezone) ? record.timezone : '';
  const stamp = zone ? wallDigits(start, zone) : utcDigits(start);
  const timePart = stamp.slice(9); // 'T090000' / 'T090000Z'
  if (zone) return `RDATE;TZID=${zone}:${dates.map((d) => `${dateDigitsOf(d)}${timePart}`).join(',')}`;
  return `RDATE:${dates.map((d) => `${dateDigitsOf(d)}${timePart}`).join(',')}`;
}

/** 从 VEVENT/VTODO 块里读回农历标记（无标记返回 null）。 */
function lunarOfBlock(block) {
  if (!block) return null;
  if (!propNamed(block, LUNAR_MARK)) return null;
  const out = { lunar: true };
  const md = parseLunarMonthDay(String((propNamed(block, LUNAR_DATE) || {}).value || ''));
  if (md) {
    out.lunarMonth = md.month;
    out.lunarDay = md.day;
  }
  const leapProp = propNamed(block, LUNAR_LEAP);
  if (leapProp && /^(1|TRUE)$/i.test(String(leapProp.value || '').trim())) out.lunarLeap = true;
  const ruleProp = propNamed(block, LUNAR_RULE);
  const rule = String((ruleProp || {}).value || '').trim().toUpperCase();
  if (rule === LUNAR_RULE_YEARLY || rule === LUNAR_RULE_MONTHLY) out.lunarRule = rule;
  const intervalProp = propNamed(block, LUNAR_INTERVAL);
  const interval = Number(String((intervalProp || {}).value || '').trim());
  if (Number.isInteger(interval) && interval > 1) out.lunarInterval = interval;
  const until = lunarUntilMs((propNamed(block, LUNAR_UNTIL) || {}).value);
  if (until != null) out.lunarUntil = until;
  return out;
}

/**
 * 把已落库的 .ics 里的 RDATE 列表按「当前年份 + 20 年」重算。
 *
 * 存储里的 ICS 是写库那一刻算出来的；农历重复（每年 / 每月）的展开结果会随时间推进，
 * 所以**对外提供内容时**（DAV GET / REPORT calendar-data / 导出）都要过一次这里。
 * 没有 `X-FNCAL-LUNAR-RULE` 的对象原样返回（零开销）。
 */
export function refreshLunarRdates(text, now = Date.now()) {
  const source = String(text || '');
  if (!source) return source;
  const unfolded = unfold(source);
  const ruleHit = unfolded.match(/^X-FNCAL-LUNAR-RULE:\s*(YEARLY-LUNAR|MONTHLY-LUNAR)\s*$/im);
  if (!ruleHit) return source;
  const rule = ruleHit[1].toUpperCase();
  const sourceLines = unfolded.split(/\r?\n/);
  // 0.8.36：VTODO 没有 DTSTART，农历重复的锚点落在 DUE 上。
  const startLine = sourceLines.find((line) => /^DTSTART/i.test(line))
    || sourceLines.find((line) => /^DUE(?=[;:])/i.test(line));
  if (!startLine) return source;
  const colon = startLine.indexOf(':');
  if (colon < 0) return source;
  const params = startLine.slice(0, colon).toUpperCase();
  const value = startLine.slice(colon + 1).trim();
  const allDay = params.includes('VALUE=DATE');
  const start = parseIcsDate(value);
  if (!Number.isFinite(start)) return source;
  const lunarDate = parseLunarMonthDay(fieldValue(sourceLines, LUNAR_DATE));
  if (!lunarDate) return source;
  const leap = /^X-FNCAL-LUNAR-LEAP:\s*(1|TRUE)\s*$/im.test(unfolded);
  const record = {
    start,
    allDay,
    lunar: true,
    lunarMonth: lunarDate.month,
    lunarDay: lunarDate.day,
    lunarLeap: leap,
    lunarRule: rule,
  };
  const interval = Number(fieldValue(sourceLines, LUNAR_INTERVAL));
  if (Number.isInteger(interval) && interval > 1) record.lunarInterval = interval;
  const until = lunarUntilMs(fieldValue(sourceLines, LUNAR_UNTIL));
  if (until != null) record.lunarUntil = until;
  const rdate = lunarRdateLine(record, allDay, null, now);
  if (!rdate) return source;
  const kept = sourceLines.filter((line) => !/^RDATE(?=[;:])/i.test(line));
  const anchor = kept.findIndex((line) => new RegExp(`^${LUNAR_RULE}\\b`, 'i').test(line));
  const insertAt = anchor >= 0 ? anchor + 1 : kept.findIndex((line) => /^END:(VEVENT|VTODO)/i.test(line));
  const at = insertAt >= 0 ? insertAt : kept.length;
  kept.splice(at, 0, rdate);
  return serialize(kept.filter((line) => line.length > 0));
}

function fieldValue(sourceLines, name) {
  const prefix = `${name}:`;
  const line = sourceLines.find((item) => item.toUpperCase().startsWith(prefix));
  return line ? line.slice(prefix.length).trim() : '';
}

/**
 * Export a store.js-shaped event to a lossless .ics (M3.9).
 *
 * - timed event with an IANA `timezone` -> `DTSTART;TZID=<zone>` + generated
 *   VTIMEZONE (Intl); if Intl cannot model the zone the event falls back to UTC
 *   and the reason is logged — never silently wrong wall time;
 * - `timezone: 'UTC'` or no timezone -> `…Z`;
 * - all-day -> `VALUE=DATE` with the exclusive `DTEND` (store.js keeps the last
 *   instant of the last day; `startDate`/`endDate` carry the original literals);
 * - full mapping: RRULE / INTERVAL / BYDAY / COUNT / UNTIL, EXDATE, per-occurrence
 *   overrides (RECURRENCE-ID), VALARM, CATEGORIES, ORGANIZER/ATTENDEE, STATUS,
 *   TRANSP, CREATED/LAST-MODIFIED.
 *
 * @param {object} event store.js event model (+ lossless extras from eventFromIcs)
 * @param {{log?: (message: string) => void}} [options]
 */
export function eventToIcs(event = {}, options = {}) {
  const log = typeof options.log === 'function' ? options.log : (message) => console.warn(`[ical] ${message}`);
  const uid = uidFor(event);
  const allDay = Boolean(event.allDay);
  const start = Number.isFinite(event.start) ? event.start : Date.now();
  const end = Number.isFinite(event.end) ? event.end
    : (allDay ? start : start + 60 * 60 * 1000);

  const masterTz = allDay ? null : (event.timezone === undefined || event.timezone === null ? 'UTC' : event.timezone);
  const endTz = allDay ? null : (event.endTimezone || masterTz);
  const header = ['BEGIN:VCALENDAR', 'VERSION:2.0', `PRODID:${PRODID}`, 'CALSCALE:GREGORIAN'];
  const usableZones = pushVtimezones(header, [masterTz, endTz], start, log);
  const usable = (zone) => zone === 'UTC' || zone === 'floating' || usableZones.has(zone);

  const body = ['BEGIN:VEVENT', `UID:${uid}`, `DTSTAMP:${utcDigits(Date.now())}`];
  if (allDay) {
    // 0.4.12：`VALUE=DATE` 必须是 RFC 5545 的 8 位 `YYYYMMDD`；入参可能来自旧包/外部导入，
    // 可能是 `2026-11-21`，写出前统一规范化（不能只信任 `event.startDate`）。
    const startDate = compactDate(event.startDate) || localDateDigits(start);
    const endDate = compactDate(event.endDate) || addDaysToDateDigits(localDateDigits(end), 1);
    body.push(`DTSTART;VALUE=DATE:${startDate}`, `DTEND;VALUE=DATE:${endDate}`);
  } else {
    body.push(...dateTimeLines('DTSTART', start, {
      allDay: false, zone: masterTz, wallValue: event.startWall, usableZone: usable(masterTz), log,
    }));
    body.push(...dateTimeLines('DTEND', end, {
      allDay: false, zone: endTz, wallValue: event.endWall, usableZone: usable(endTz), log,
    }));
  }
  const rrule = rruleText(event);
  if (rrule) body.push(`RRULE:${rrule}`);
  for (const exdate of Array.isArray(event.exdates) ? event.exdates : []) {
    if (!Number.isFinite(Number(exdate))) continue;
    body.push(recordAllDay(event, masterTz)
      ? `EXDATE;VALUE=DATE:${allDayDateOf(event, Number(exdate))}`
      : `EXDATE:${utcDigits(Number(exdate))}`);
  }
  body.push(...lunarPropertyLines(event, { allDay, log }));
  body.push(...propertyLines(event));
  body.push(...createdByLines(event));
  body.push(...alarmLines(event));
  body.push('END:VEVENT');

  // Per-occurrence overrides (RECURRENCE-ID) — one whole VEVENT each, carrying
  // only the fields the exception actually changed.
  const masterDuration = Math.max(0, end - start);
  for (const [key, patchRaw] of Object.entries(event.overrides || {})) {
    const rid = Number(key);
    if (!Number.isFinite(rid)) continue;
    const patch = patchRaw && typeof patchRaw === 'object' ? patchRaw : {};
    const occStart = Number.isFinite(patch.start) ? patch.start : rid;
    const occEnd = Number.isFinite(patch.end) ? patch.end : occStart + masterDuration;
    const ridAllDay = recordAllDay(event, masterTz);
    const occ = {
      ...event,
      ...patch,
      id: uid,
      uid,
      title: patch.title !== undefined ? patch.title : event.title,
      description: patch.description !== undefined ? patch.description : event.description,
      location: patch.location !== undefined ? patch.location : event.location,
      categories: patch.categories !== undefined ? patch.categories : event.categories,
      guests: patch.guests !== undefined ? patch.guests : event.guests,
      organizer: patch.organizer !== undefined ? patch.organizer : event.organizer,
      alarms: patch.reminders !== undefined ? [] : event.alarms,
      reminders: patch.reminders !== undefined ? patch.reminders : event.reminders,
      recurrence: null,
      rruleRaw: '',
      exdates: [],
      overrides: {},
    };
    const occBody = ['BEGIN:VEVENT', `UID:${uid}`, `DTSTAMP:${utcDigits(Date.now())}`];
    occBody.push(ridAllDay
      ? `RECURRENCE-ID;VALUE=DATE:${allDayDateOf(event, rid)}`
      : `RECURRENCE-ID:${utcDigits(rid)}`);
    occBody.push(...dateTimeLines('DTSTART', occStart, {
      allDay: ridAllDay, dateValue: ridAllDay ? allDayDateOf(occ, occStart) : '',
      zone: masterTz, wallValue: occ.startWall, usableZone: usable(masterTz), log,
    }));
    occBody.push(...dateTimeLines('DTEND', occEnd, {
      allDay: ridAllDay, dateValue: ridAllDay ? addDaysToDateDigits(allDayDateOf(occ, occStart), 1) : '',
      zone: endTz, wallValue: occ.endWall, usableZone: usable(endTz), log,
    }));
    occBody.push(...propertyLines(occ));
    occBody.push(...alarmLines(occ));
    occBody.push('END:VEVENT');
    body.push(...occBody);
  }

  header.push(...body, 'END:VCALENDAR');
  return serialize(header);
}

function recordAllDay(event) {
  return Boolean(event.allDay);
}

/**
 * 0.9.35 R66 / 0.9.37 R66b：事件/任务的手动颜色（`colorOverride:true` + `color`）。
 *
 * 写成 `X-FNCAL-COLOR:<值>`，外部客户端会原样保留、也不认识它。
 * 只有显式「手动改过色」的项才写；跟随日历色的项不写，旧数据零变化（升级不产生 diff）。
 * 值不合法（长度/字符/未知键名）一律当作没有，不写也不读，不抛错。
 *
 * 0.9.37 R66b（用户真机第三次复现）：界面里 `color` 存的是调色板键名（`teal`、
 * `indigo`…，见 `web/src/js/colors.js:20-29`），不是 HEX；只认 HEX 会把键名当非法
 * 值丢掉，刷新后 `colorOverride` 消失。现在键名与 HEX 都收，且**原样写、原样读**——
 * 键名写 `teal`，HEX 写 `#RRGGBB`。绝不能把键名转成 HEX：编辑器调色板选中态按
 * `dataset.color === color` 比对键名（`web/src/js/modal.js` 的 `syncSwatches`）。
 */
const COLOR_PROP = 'X-FNCAL-COLOR';
// 1.0.22（E4）：颜色表与 normalColorValue 从 `colors.mjs` 导入（唯一权威表，与
// `web/src/js/colors.js` 一一对应）；这里保留 `COLOR_HEX_RE`/`COLOR_PALETTE_KEYS` 同名引用。

/** 写出端：只有 `colorOverride === true` 且颜色合法才返回值，否则空串。 */
function colorOfRecord(record) {
  if (!record || record.colorOverride !== true) return '';
  return normalColorValue(record.color);
}

/** 读入端：`X-FNCAL-COLOR` 存在且合法才返回值（键名小写 / HEX 大写），否则空串（= 继承日历色）。 */
function colorOfBlock(block) {
  if (!block) return '';
  const prop = propNamed(block, COLOR_PROP);
  if (!prop) return '';
  return normalColorValue(String(prop.value || ''));
}

/**
 * 0.2.0 预留：事件/任务的创建者（0.2.1 共享日历的显示字段）。
 * 写成两条 X- 属性，DAV 客户端不认识但会原样保留，也不会改变未设置创建者的
 * 旧对象的字节（升级不产生额外 diff）。
 */
const CREATED_BY_UID = 'X-FNCAL-CREATED-BY-UID';
const CREATED_BY_NAME = 'X-FNCAL-CREATED-BY-NAME';
const CREATED_BY_DISPLAY = 'X-FNCAL-CREATED-BY-DISPLAY';

function createdByLines(record) {
  const by = record && record.createdBy;
  if (!by || typeof by !== 'object' || !by.uid) return [];
  const uid = String(by.uid).replace(/[\r\n]/g, '').slice(0, 128);
  if (!uid) return [];
  const lines = [`${CREATED_BY_UID}:${uid}`];
  const name = String(by.username || '').replace(/[\r\n]/g, '').slice(0, 64);
  if (name) lines.push(`${CREATED_BY_NAME}:${escapeIcsText(name)}`);
  const display = String(by.displayName || '').replace(/[\r\n]/g, '').slice(0, 100);
  if (display) lines.push(`${CREATED_BY_DISPLAY}:${escapeIcsText(display)}`);
  return lines;
}

function createdByOf(block) {
  if (!block) return null;
  const uid = propNamed(block, CREATED_BY_UID);
  if (!uid) return null;
  const value = String(uid.value || '').trim();
  if (!value) return null;
  const name = propNamed(block, CREATED_BY_NAME);
  const display = propNamed(block, CREATED_BY_DISPLAY);
  return {
    uid: value,
    username: unescapeIcsText(String((name || {}).value || '').trim()),
    displayName: unescapeIcsText(String((display || {}).value || '').trim()),
  };
}

/**
 * 1.0.19（A2 / R3）：本地账号发起人与无 email 的本地账号参与人。
 *
 * 写出：发起人 `X-FNCAL-ORGANIZER-UID` / `-NAME`；参与人
 * `X-FNCAL-PARTICIPANT;UID=..;ROLE=write|read;STATUS=<guest.status>:<显示名>`。
 * 没有这些属性的旧数据仍按「仅记录」处理（没有 uid 就不是本地账号）。
 */
const PARTICIPANT_PROP = 'X-FNCAL-PARTICIPANT';
const ORGANIZER_UID_PROP = 'X-FNCAL-ORGANIZER-UID';
const ORGANIZER_NAME_PROP = 'X-FNCAL-ORGANIZER-NAME';
const LOCAL_GUEST_STATUS = new Set(['needs-action', 'accepted', 'declined', 'tentative']);

/** 属性参数值：去引号与控制字符；空值给空串。 */
function icsParamValue(raw) {
  const s = String(raw == null ? '' : raw).replace(/["\u0000-\u001f\u007f]/g, ' ').trim();
  return s ? `"${s}"` : '';
}

function organizerIdLines(record) {
  const org = record && record.organizer;
  if (!org || typeof org !== 'object') return [];
  const uid = String(org.uid || '').trim();
  if (!uid) return [];
  const name = String(org.name || '').trim();
  const out = [[ORGANIZER_UID_PROP, escapeIcsText(uid)]];
  if (name) out.push([ORGANIZER_NAME_PROP, escapeIcsText(name)]);
  return out;
}

function localGuestLines(record) {
  const out = [];
  for (const g of (Array.isArray(record && record.guests) ? record.guests : [])) {
    if (!g || g.email) continue;
    const uid = String(g.uid || '').trim();
    const name = String(g.name || '').trim();
    if (!uid && !name) continue;
    const role = g.role === 'read' ? 'read' : 'write';
    const rawStatus = String(g.status || 'needs-action');
    const status = LOCAL_GUEST_STATUS.has(rawStatus) ? rawStatus : 'needs-action';
    out.push([
      `${PARTICIPANT_PROP};UID=${icsParamValue(uid)};ROLE=${role};STATUS=${status}`,
      escapeIcsText(name),
    ]);
  }
  return out;
}

function organizerUidOf(block) {
  if (!block) return '';
  const prop = propNamed(block, ORGANIZER_UID_PROP);
  return prop ? unescapeIcsText(String(prop.value || '').trim()) : '';
}

function organizerNamePropOf(block) {
  if (!block) return '';
  const prop = propNamed(block, ORGANIZER_NAME_PROP);
  return prop ? unescapeIcsText(String(prop.value || '').trim()) : '';
}

function localGuestsOf(block) {
  const out = [];
  if (!block) return out;
  for (const prop of propsNamed(block, PARTICIPANT_PROP)) {
    const params = prop.params || {};
    const uid = String(params.UID || '').trim();
    const name = unescapeIcsText(String(prop.value || '').trim());
    if (!uid && !name) continue;
    const role = String(params.ROLE || 'write').toLowerCase() === 'read' ? 'read' : 'write';
    const rawStatus = String(params.STATUS || 'needs-action').toLowerCase();
    const status = LOCAL_GUEST_STATUS.has(rawStatus) ? rawStatus : 'needs-action';
    const guest = { email: '', name, status, role };
    if (uid) guest.uid = uid;
    out.push(guest);
  }
  return out;
}

/** 0.7.0：本机标签 id（`X-FNCAL-TAG`），没有就返回空串。 */
function tagIdOf(block) {
  if (!block) return '';
  const prop = propNamed(block, 'X-FNCAL-TAG');
  if (!prop) return '';
  return unescapeIcsText(String(prop.value || '').trim()).trim();
}

/** 0.9.1（D 项）：绑定的 NAS 文件夹路径（`X-FNCAL-FOLDER`），没有就返回空串。 */
function folderOfBlock(block) {
  if (!block) return '';
  const prop = propNamed(block, 'X-FNCAL-FOLDER');
  if (!prop) return '';
  return unescapeIcsText(String(prop.value || '').trim()).trim();
}

/** Date digits (local) of an instant that belongs to an all-day record. */
function allDayDateOf(event, ms) {
  // Imported all-day records may carry the zone the file used; otherwise the
  // server-local calendar day is the only meaningful interpretation.
  const zone = event.timezone && isIanaTimeZone(event.timezone) ? event.timezone : '';
  if (zone) return dateDigits(ms, zone);
  return localDateDigits(ms);
}

/**
 * Parse a VEVENT resource into the store.js event model plus lossless extras
 * (`timezone`, `startDate`/`endDate`, `alarms`, `rruleRaw`, `status`, `transp`,
 * `categories`, `uid`, `createdAt`/`updatedAt`).
 */
export async function eventFromIcs(text) {
  const parser = await loadIcsParser();
  let parsedEvents = [];
  if (parser) {
    try {
      parsedEvents = parser(text) || [];
    } catch {
      parsedEvents = [];
    }
  }
  const master = parsedEvents[0] || null;
  const tree = calendarTree(text);
  const blocks = childComponents(tree, 'VEVENT');
  const masterBlock = blocks.find((b) => !propNamed(b, 'RECURRENCE-ID')) || blocks[0] || null;
  const uid = uidOf(text);
  const allDay = Boolean(master && master.allDay);
  const start = master && Number.isFinite(master.start) ? master.start : Date.now();
  const end = master && Number.isFinite(master.end) ? master.end : start;
  const startInfo = masterBlock ? datePropInfo(propNamed(masterBlock, 'DTSTART')) : null;
  const endInfo = masterBlock ? datePropInfo(propNamed(masterBlock, 'DTEND')) : null;
  const zone = masterBlock ? zoneOfDateProp(propNamed(masterBlock, 'DTSTART')) : undefined;
  const endZone = masterBlock ? zoneOfDateProp(propNamed(masterBlock, 'DTEND')) : undefined;

  const model = {
    id: uid,
    uid,
    title: (master && master.title) || '',
    description: (master && master.description) || '',
    location: (master && master.location) || '',
    start,
    end,
    allDay,
    status: masterBlock ? String((propNamed(masterBlock, 'STATUS') || {}).value || '').trim().toUpperCase() : '',
    transp: masterBlock ? String((propNamed(masterBlock, 'TRANSP') || {}).value || '').trim().toUpperCase() : '',
    categories: masterBlock
      ? propsNamed(masterBlock, 'CATEGORIES')
        .flatMap((prop) => splitUnescaped(String(prop.value || '')))
        .map((name) => unescapeIcsText(name).trim())
        .filter(Boolean)
      : [],
    reminders: Array.isArray(master && master.reminders) ? master.reminders : [],
    alarms: masterBlock ? alarmsOf(masterBlock) : [],
    organizer: (master && master.organizer) || null,
    guests: (master && master.guests) || [],
    createdAt: parseIcsDate((propNamed(masterBlock || {}, 'CREATED') || {}).value)
      || parseIcsDate((propNamed(masterBlock || {}, 'DTSTAMP') || {}).value)
      || Date.now(),
    updatedAt: parseIcsDate((propNamed(masterBlock || {}, 'LAST-MODIFIED') || {}).value) || Date.now(),
  };
  // 1.0.19（A2/R3）：本地账号发起人与无 email 参与人从 X- 属性读回。
  const orgUid = organizerUidOf(masterBlock);
  if (orgUid) {
    const orgName = organizerNamePropOf(masterBlock);
    const merged = { ...(model.organizer || {}), uid: orgUid };
    if (!merged.name && orgName) merged.name = orgName;
    model.organizer = merged;
  }
  const localGuests = localGuestsOf(masterBlock);
  if (localGuests.length) model.guests = [...(model.guests || []), ...localGuests];
  if (allDay) {
    // 0.4.12：读入也统一成 8 位，旧数据/外部 ICS 的 `2026-11-21` 不会再流进写出端。
    model.startDate = (startInfo && startInfo.kind === 'DATE' ? compactDate(startInfo.raw) : '')
      || localDateDigits(start);
    model.endDate = endInfo && endInfo.kind === 'DATE'
      ? compactDate(endInfo.raw) || addDaysToDateDigits(localDateDigits(end), 1)
      : addDaysToDateDigits(localDateDigits(end), 1);
  } else {
    model.timezone = zone;
    model.endTimezone = endZone;
    if (zone === 'floating' && startInfo) model.startWall = startInfo.raw;
    if (endZone === 'floating' && endInfo) model.endWall = endInfo.raw;
  }
  if (master && master.recurrence) {
    model.recurrence = master.recurrence;
    const ruleProp = propNamed(masterBlock || {}, 'RRULE');
    if (ruleProp) model.rruleRaw = String(ruleProp.value || '').trim();
  }
  const createdBy = createdByOf(masterBlock);
  if (createdBy) model.createdBy = createdBy;
  const tagId = tagIdOf(masterBlock);
  if (tagId) model.tagId = tagId;
  // 0.9.35 R66 / 0.9.37 R66b：手动色（键名或 HEX）。没有这个属性就不带
  // color/colorOverride，继续继承日历色。
  const color = colorOfBlock(masterBlock);
  if (color) {
    model.color = color;
    model.colorOverride = true;
  }
  const folder = folderOfBlock(masterBlock);
  if (folder) model.folder = folder;
  const lunar = lunarOfBlock(masterBlock);
  if (lunar) Object.assign(model, lunar);
  if (master && Array.isArray(master.exdates) && master.exdates.length) model.exdates = master.exdates;
  if (master && master.overrides && Object.keys(master.overrides).length) model.overrides = master.overrides;
  return model;
}

/** 0.8.29：只取首个 VEVENT 的标签 id（摘要接口用，省一次完整解析）。 */
export function tagIdOfIcs(text) {
  if (typeof text !== 'string' || !text.trim()) return '';
  try {
    const block = childComponents(calendarTree(text), 'VEVENT')[0] || null;
    return tagIdOf(block);
  } catch {
    return '';
  }
}

/** Export a store.js-shaped task as a VTODO resource. */
export function taskToIcs(task = {}) {
  const uid = uidFor(task);
  const allDay = Boolean(task.allDay);
  const due = Number.isFinite(task.due) ? task.due : Date.now();
  const header = ['BEGIN:VCALENDAR', 'VERSION:2.0', `PRODID:${PRODID}`, 'CALSCALE:GREGORIAN'];
  const usableZones = pushVtimezones(
    header,
    allDay ? [] : [task.timezone && task.timezone !== 'UTC' ? task.timezone : ''],
    due,
    (message) => console.warn(`[ical] ${message}`),
  );
  const body = ['BEGIN:VTODO', `UID:${uid}`, `DTSTAMP:${utcDigits(Date.now())}`];
  body.push(`SUMMARY:${escapeIcsText(task.title || '')}`);
  if (task.notes) body.push(`DESCRIPTION:${escapeIcsText(task.notes)}`);
  body.push(`STATUS:${task.done ? 'COMPLETED' : (task.status ? String(task.status).toUpperCase() : 'NEEDS-ACTION')}`);
  if (task.done) {
    // 已完成任务补齐 CalDAV / RFC 5545 的完成进度与完成时刻。重复任务的归档实例
    // 也走这里，普通任务恢复待办时下面不会再写这两个属性。
    body.push(`PERCENT-COMPLETE:${Number.isFinite(task.percentComplete) ? Math.max(0, Math.min(100, Math.round(task.percentComplete))) : 100}`);
    const completedAt = Number.isFinite(task.completedAt) ? task.completedAt
      : (Number.isFinite(task.updatedAt) ? task.updatedAt : Date.now());
    body.push(`COMPLETED:${utcDigits(completedAt)}`);
  }
  if (allDay) {
    body.push(`DUE;VALUE=DATE:${task.dueDate || localDateDigits(due)}`);
    // The task model has no VTODO VTIMEZONE; DATE values stay floating.
  } else if (task.timezone && task.timezone !== 'UTC' && usableZones.has(task.timezone)) {
    body.push(`DUE;TZID=${task.timezone}:${wallDigits(due, task.timezone)}`);
  } else {
    body.push(`DUE:${utcDigits(due)}`);
  }
  // 0.8.36：任务重复。公历写 RRULE；农历重复由 lunarPropertyLines 写
  // X-FNCAL-LUNAR-RULE + RDATE（锚点必须是到期时刻，不是开始时刻——VTODO 没有
  // DTSTART）。锚点与上次完成时间落在 X- 属性里，读回不丢。
  // 已完成的历史实例是独立的 VTODO：保留原到期日，不再带活动 RRULE/RDATE，
  // 原重复规则存到 X-FNCAL-ARCHIVED-*，恢复待办时再写回 RRULE。
  const archivedOccurrence = task.archivedOccurrence === true;
  if (!archivedOccurrence && !task.lunar && task.recurrence) {
    const rule = rruleText({ ...task, start: due, allDay });
    if (rule) body.push(`RRULE:${rule}`);
  }
  if (Number.isFinite(task.repeatAnchor)) body.push(`X-FNCAL-REPEAT-ANCHOR:${utcDigits(task.repeatAnchor)}`);
  if (Number.isFinite(task.lastCompleted)) body.push(`X-FNCAL-LAST-COMPLETED:${utcDigits(task.lastCompleted)}`);
  if (archivedOccurrence) {
    body.push('X-FNCAL-ARCHIVED-OCCURRENCE:1');
    if (typeof task.nextOccurrenceId === 'string' && task.nextOccurrenceId) {
      body.push(`X-FNCAL-NEXT-OCCURRENCE-ID:${escapeIcsText(task.nextOccurrenceId)}`);
    }
    if (Number.isFinite(task.nextOccurrenceAt)) body.push(`X-FNCAL-NEXT-OCCURRENCE-AT:${utcDigits(task.nextOccurrenceAt)}`);
    if (task.archivedRecurrence) {
      const archivedRule = rruleText({ ...task, recurrence: task.archivedRecurrence, start: due, allDay });
      if (archivedRule) body.push(`X-FNCAL-ARCHIVED-RRULE:${archivedRule}`);
    }
    if (task.archivedLunarRule === LUNAR_RULE_YEARLY || task.archivedLunarRule === LUNAR_RULE_MONTHLY) {
      body.push(`X-FNCAL-ARCHIVED-LUNAR-RULE:${task.archivedLunarRule}`);
      const archivedInterval = Math.round(Number(task.archivedLunarInterval));
      if (Number.isInteger(archivedInterval) && archivedInterval > 1) {
        body.push(`X-FNCAL-ARCHIVED-LUNAR-INTERVAL:${Math.min(archivedInterval, 99)}`);
      }
      if (Number.isFinite(task.archivedLunarUntil)) {
        body.push(`X-FNCAL-ARCHIVED-LUNAR-UNTIL:${Math.round(task.archivedLunarUntil)}`);
      }
    }
  }
  if (task.reminders !== undefined) {
    body.push(...alarmLines({ ...task, alarms: [] }));
  }
  if (Array.isArray(task.categories) && task.categories.length) {
    body.push(`CATEGORIES:${task.categories.map((name) => escapeIcsText(name)).join(',')}`);
  }
  // 0.7.0：标签 id 走 X- 属性，标签名仍在 CATEGORIES（见 propertyLines 注释）。
  if (task.tagId) body.push(`X-FNCAL-TAG:${escapeIcsText(String(task.tagId))}`);
  // 0.9.35 R66：任务的手动色与事件同一口径（见 colorOfRecord 注释）。
  const taskColor = colorOfRecord(task);
  if (taskColor) body.push(`${COLOR_PROP}:${taskColor}`);
  if (Number.isFinite(task.createdAt)) body.push(`CREATED:${utcDigits(task.createdAt)}`);
  if (Number.isFinite(task.updatedAt)) body.push(`LAST-MODIFIED:${utcDigits(task.updatedAt)}`);
  // 归档实例只保留农历标记与月日供历史显示，不再输出活动的
  // X-FNCAL-LUNAR-RULE / INTERVAL / UNTIL / RDATE；原规则已经写在
  // X-FNCAL-ARCHIVED-LUNAR-* 中，恢复待办时由 archivedOccurrenceRecord 还原。
  const lunarRecord = archivedOccurrence
    ? { ...task, start: due, lunarRule: undefined, lunarInterval: undefined, lunarUntil: undefined }
    : { ...task, start: due };
  body.push(...lunarPropertyLines(lunarRecord, { allDay }));
  body.push(...createdByLines(task));
  body.push('END:VTODO', 'END:VCALENDAR');
  return serialize([...header, ...body]);
}

/** Parse a VTODO resource into the store.js task model (parseICS handles VEVENT only). */
export function taskFromIcs(text) {
  const tree = calendarTree(text);
  const todo = childComponents(tree, 'VTODO')[0] || null;
  const value = (name) => {
    const prop = propNamed(todo || {}, name);
    return prop ? String(prop.value || '').trim() : '';
  };
  if (!todo) {
    // Not a VTODO at all: keep the old permissive surface so a malformed
    // object still round-trips instead of throwing inside the KV facade.
    const unfoldedValue = (name) => {
      const m = new RegExp(`^${name}(?:;[^:\\r\\n]*)?:(.*)$`, 'im').exec(unfold(text));
      return m ? m[1].trim() : '';
    };
    return {
      id: unfoldedValue('UID'),
      title: unescapeIcsText(unfoldedValue('SUMMARY')),
      notes: unescapeIcsText(unfoldedValue('DESCRIPTION')),
      done: false,
      due: Date.now(),
      allDay: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      isTask: true,
    };
  }
  const dueProp = propNamed(todo, 'DUE');
  const dueInfo = datePropInfo(dueProp);
  const status = value('STATUS').toUpperCase();
  const percentRaw = Number(value('PERCENT-COMPLETE'));
  const percentComplete = Number.isFinite(percentRaw) && value('PERCENT-COMPLETE') !== ''
    ? Math.max(0, Math.min(100, Math.round(percentRaw))) : null;
  const completedAt = parseIcsDate(value('COMPLETED'));
  const reminders = alarmsOf(todo)
    .map((alarm) => alarm.minutes)
    .filter((minutes) => Number.isFinite(minutes));
  const categories = propsNamed(todo, 'CATEGORIES')
    .flatMap((prop) => splitUnescaped(String(prop.value || '')))
    .map((name) => unescapeIcsText(name).trim())
    .filter(Boolean);
  const result = {
    id: value('UID'),
    uid: value('UID'),
    title: unescapeIcsText(value('SUMMARY')),
    notes: unescapeIcsText(value('DESCRIPTION')),
    done: status === 'COMPLETED' || Number.isFinite(completedAt) || percentComplete === 100,
    status,
    due: parseIcsDate(value('DUE')) || Date.now(),
    allDay: Boolean(dueInfo && dueInfo.kind === 'DATE'),
    dueDate: dueInfo && dueInfo.kind === 'DATE' ? dueInfo.raw : undefined,
    categories,
    reminders,
    alarms: alarmsOf(todo),
    createdAt: parseIcsDate(value('CREATED')) || Date.now(),
    updatedAt: parseIcsDate(value('LAST-MODIFIED')) || Date.now(),
    isTask: true,
  };
  if (percentComplete != null) result.percentComplete = percentComplete;
  if (Number.isFinite(completedAt)) result.completedAt = completedAt;
  if (result.done) result.status = 'COMPLETED';
  else if (!result.status) result.status = 'NEEDS-ACTION';
  const createdBy = createdByOf(todo);
  if (createdBy) result.createdBy = createdBy;
  const tagId = tagIdOf(todo);
  if (tagId) result.tagId = tagId;
  // 0.9.35 R66：任务手动色；没有属性就不带这两个字段。
  const color = colorOfBlock(todo);
  if (color) {
    result.color = color;
    result.colorOverride = true;
  }
  const lunar = lunarOfBlock(todo);
  if (lunar) Object.assign(result, lunar);
  // 0.8.36：任务重复。RRULE 只写了公历规则；农历重复靠 X-FNCAL-LUNAR-RULE +
  // RDATE（lunarOfBlock 已读回）。锚点两种规则都要读（农历没有 RRULE）。
  // 老任务没有这些属性，结果与以前逐字节一致。
  const anchor = parseIcsDate(value('X-FNCAL-REPEAT-ANCHOR'));
  if (Number.isFinite(anchor)) result.repeatAnchor = anchor;
  const rruleRaw = value('RRULE');
  if (rruleRaw) {
    const recurrence = rruleToRecurrence(rruleRaw, { start: result.due, allDay: result.allDay });
    if (recurrence) result.recurrence = recurrence;
  }
  if (result.recurrence && !Number.isFinite(result.repeatAnchor)) result.repeatAnchor = result.due;
  const lastCompleted = parseIcsDate(value('X-FNCAL-LAST-COMPLETED'));
  if (Number.isFinite(lastCompleted)) result.lastCompleted = lastCompleted;
  if (/^(1|TRUE)$/i.test(value('X-FNCAL-ARCHIVED-OCCURRENCE'))) {
    result.archivedOccurrence = true;
    const nextId = value('X-FNCAL-NEXT-OCCURRENCE-ID');
    if (nextId) result.nextOccurrenceId = unescapeIcsText(nextId);
    const nextAt = parseIcsDate(value('X-FNCAL-NEXT-OCCURRENCE-AT'));
    if (Number.isFinite(nextAt)) result.nextOccurrenceAt = nextAt;
    const archivedRule = value('X-FNCAL-ARCHIVED-RRULE');
    if (archivedRule) {
      const recurrence = rruleToRecurrence(archivedRule, { start: result.due, allDay: result.allDay });
      if (recurrence) result.archivedRecurrence = recurrence;
    }
    const archivedLunarRule = value('X-FNCAL-ARCHIVED-LUNAR-RULE').toUpperCase();
    if (archivedLunarRule === LUNAR_RULE_YEARLY || archivedLunarRule === LUNAR_RULE_MONTHLY) {
      result.archivedLunarRule = archivedLunarRule;
      const archivedInterval = Math.round(Number(value('X-FNCAL-ARCHIVED-LUNAR-INTERVAL')));
      if (Number.isInteger(archivedInterval) && archivedInterval > 1) result.archivedLunarInterval = archivedInterval;
      const archivedUntil = Number(value('X-FNCAL-ARCHIVED-LUNAR-UNTIL'));
      if (Number.isFinite(archivedUntil)) result.archivedLunarUntil = Math.round(archivedUntil);
    }
  }
  return result;
}


/** Merge overlapping/adjacent intervals; input is a list of [start,end). */
function mergeIntervals(intervals) {
  const sorted = intervals
    .filter((i) => Number.isFinite(i[0]) && Number.isFinite(i[1]) && i[1] > i[0])
    .sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const [start, end] of sorted) {
    const last = out[out.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else out.push([start, end]);
  }
  return out;
}

/** Local calendar-day bounds of an all-day occurrence (busy = the whole day). */
function allDayBounds(ms) {
  const d = new Date(ms);
  const start = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const end = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
  return [start, end];
}

function splitVeventBlocks(text) {
  const unfolded = unfold(text);
  return [...unfolded.matchAll(/BEGIN:VEVENT[\s\S]*?END:VEVENT/g)].map((m) => m[0]);
}

/** One block parsed as a standalone calendar (keeps per-block TRANSP/STATUS). */
async function eventsOfBlock(block) {
  const wrapped = `BEGIN:VCALENDAR\r\nVERSION:2.0\r\n${block}\r\nEND:VCALENDAR\r\n`;
  return eventsOf(wrapped);
}

/**
 * Busy intervals inside a range (RFC 4791 §7.10).
 *
 * Per-VEVENT so `TRANSP:TRANSPARENT` only frees its own event (a whole-file
 * check used to hide every busy event when one of them was transparent).
 * CANCELLED blocks are dropped; all-day events busy their whole local day;
 * recurring events are expanded so a weekly meeting is busy every week.
 */
export async function busyIntervals(text, { start, end }) {
  const range = { start, end };
  const expander = expandOccurrences;
  const out = [];
  const push = (a, b) => {
    const clippedStart = Math.max(a, range.start);
    const clippedEnd = Math.min(b, range.end);
    if (Number.isFinite(clippedStart) && Number.isFinite(clippedEnd) && clippedEnd > clippedStart) {
      out.push([clippedStart, clippedEnd]);
    }
  };

  for (const block of splitVeventBlocks(text)) {
    if (/^STATUS:CANCELLED\s*$/im.test(block)) continue;
    if (/^TRANSP:TRANSPARENT\s*$/im.test(block)) continue;
    let events;
    try {
      events = await eventsOfBlock(block);
    } catch {
      continue;
    }
    for (const ev of events) {
      if (!Number.isFinite(ev.start)) continue;
      if (ev.recurrence && typeof expander === 'function') {
        try {
          for (const occ of expander(ev, range.start, range.end)) {
            const [a, b] = ev.allDay ? allDayBounds(occ.start) : [occ.start, occ.end];
            push(a, b);
          }
          continue;
        } catch {
          /* fall through to the master window */
        }
      }
      // 0.8.40：农历重复的每一次都占时间；漏掉它们会把实际被占用的时段报成「空闲」。
      for (const occ of lunarOccurrencesInRange(ev, range.start, range.end)) {
        const [a, b] = ev.allDay ? allDayBounds(occ.start) : [occ.start, occ.end];
        push(a, b);
      }
      const [a, b] = ev.allDay ? allDayBounds(ev.start) : [ev.start, Number.isFinite(ev.end) ? ev.end : ev.start];
      push(a, b);
    }
  }
  return mergeIntervals(out);
}

/** VFREEBUSY calendar body for a free-busy-query response. */
export function buildFreeBusyBody(intervals, { start, end, uid = 'free-busy' }) {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//FnCal//FREEBUSY//EN',
    'BEGIN:VFREEBUSY',
    icsLine('UID', `${uid}-${Date.now()}@caldav`),
    icsLine('DTSTAMP', formatUtc(Date.now())),
    icsLine('DTSTART', formatUtc(start)),
    icsLine('DTEND', formatUtc(end)),
  ];
  for (const [from, to] of intervals) lines.push(`FREEBUSY;FBTYPE=BUSY:${formatUtc(from)}/${formatUtc(to)}`);
  lines.push('END:VFREEBUSY', 'END:VCALENDAR', '');
  return lines.join('\r\n');
}

/**
 * `calendar-data` with `<C:expand start end/>` (RFC 4791 §9.6.5): recurring
 * masters become one VEVENT per occurrence carrying RECURRENCE-ID.
 * Non-recurring objects are returned unchanged by the caller.
 */
export async function expandToIcs(text, { start, end }) {
  const events = await eventsOf(text);
  const uid = uidOf(text);
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//FnCal//EXPAND//EN'];
  let emitted = 0;
  const expander = expandOccurrences;
  for (const ev of events) {
    let occurrences = null;
    if (ev.recurrence && typeof expander === 'function') {
      try {
        occurrences = expander(ev, start, end);
      } catch {
        occurrences = null;
      }
    }
    if (occurrences) {
      for (const occ of occurrences) {
        emitted += 1;
        lines.push(
          'BEGIN:VEVENT',
          icsLine('UID', uid),
          icsLine('DTSTAMP', formatUtc(Date.now())),
          ev.allDay ? `DTSTART;VALUE=DATE:${formatDateUtc(occ.start)}` : icsLine('DTSTART', formatUtc(occ.start)),
          ev.allDay ? `DTEND;VALUE=DATE:${formatDateUtc(occ.end)}` : icsLine('DTEND', formatUtc(occ.end)),
          icsLine('RECURRENCE-ID', formatUtc(Number(occ.recurrenceId))),
          icsLine('SUMMARY', escapeIcsText(occ.title || '')),
          'END:VEVENT',
        );
      }
      continue;
    }
    if (!Number.isFinite(ev.start) || ev.end <= start || ev.start >= end) continue;
    emitted += 1;
    lines.push(
      'BEGIN:VEVENT',
      icsLine('UID', uid),
      icsLine('DTSTAMP', formatUtc(Date.now())),
      ev.allDay ? `DTSTART;VALUE=DATE:${formatDateUtc(ev.start)}` : icsLine('DTSTART', formatUtc(ev.start)),
      ev.allDay ? `DTEND;VALUE=DATE:${formatDateUtc(ev.end)}` : icsLine('DTEND', formatUtc(ev.end)),
      icsLine('SUMMARY', escapeIcsText(ev.title || '')),
      'END:VEVENT',
    );
  }
  lines.push('END:VCALENDAR', '');
  return { ics: lines.join('\r\n'), emitted };
}

/** True when the object carries an RRULE (a candidate for expand). */
export function isRecurring(text) {
  return /^RRULE/im.test(unfold(text));
}
