/**
 * 1.0.0 P1（用户 2026-12-05）：「共享日历下的所有日程都是共享日程」。
 *
 * 口径：判定只看日历的 `shared === true`，不看权限档（只读/读写都要带）；
 * 自己的日历（shared 缺省或 false）一律不带。带上的 class 由 views.css 画斜线。
 */
import { describe, it, expect, afterEach } from 'vitest';

import { renderMonth } from '../src/js/views/month.js';
import { renderAgenda } from '../src/js/views/agenda.js';
import { DEFAULT_SETTINGS, isSharedCalendar } from '../src/js/store.js';

const DAY = new Date(2026, 7, 19);
const AT = (h, m = 0) => new Date(2026, 7, 19, h, m).getTime();

const OWN_CAL = { id: 'cal-own', displayName: '我的日历', color: 'blue', type: 'vevent' };
const READ_CAL = {
  id: 'cal-read',
  displayName: '项目排期',
  color: 'violet',
  type: 'vevent',
  shared: true,
  role: 'read',
  sharedBy: '管理员',
};
const WRITE_CAL = { ...READ_CAL, id: 'cal-write', role: 'write', displayName: '家庭' };

const timed = (id, calendarId) => ({
  id,
  calendarId,
  title: `事件 ${id}`,
  start: AT(9),
  end: AT(10),
  allDay: false,
  color: 'blue',
  reminders: [],
});

const allDay = (id, calendarId) => ({
  id,
  calendarId,
  title: `全天 ${id}`,
  start: AT(0),
  end: AT(0) + 86400_000,
  allDay: true,
  color: 'green',
  reminders: [],
});

function inRange(item, from, to) {
  const start = item.start ?? item.due;
  const end = item.end ?? start + 1;
  return start < to && end > from;
}

function makeCtx({ events = [], calendars = [OWN_CAL, READ_CAL, WRITE_CAL] } = {}) {
  const store = {
    getSettings: () => ({ ...DEFAULT_SETTINGS, weekStartsOn: 0, hour12: false }),
    getEventsInRange: (from, to) => events.filter((event) => inRange(event, from, to)),
    getTasksInRange: () => [],
    getCalendar: (id) => calendars.find((cal) => cal.id === id) || null,
    getCalendars: () => calendars,
    getEvent: (id) => events.find((event) => event.id === id) || null,
    getTask: () => null,
  };
  const actions = new Proxy({}, { get: () => () => {} });
  return {
    store,
    settings: { ...DEFAULT_SETTINGS, weekStartsOn: 0, hour12: false },
    cursor: DAY,
    miniCursor: DAY,
    now: DAY,
    actions,
  };
}

const classes = (root) => [...root.querySelectorAll('[data-focus-key]')].map((n) => n.className);

afterEach(() => {
  document.body.innerHTML = '';
});

describe('1.0.0 共享日程斜线纹理', () => {
  it('共享只读日历的定时事件带 chip--shared', () => {
    const { node } = renderMonth(makeCtx({ events: [timed('r1', 'cal-read')] }));
    const found = classes(node).filter((c) => c.includes('chip--shared'));
    expect(found.length).toBe(1);
  });

  it('共享读写日历同样带（不按权限档区分）', () => {
    const { node } = renderMonth(makeCtx({ events: [timed('w1', 'cal-write')] }));
    expect(classes(node).some((c) => c.includes('chip--shared'))).toBe(true);
  });

  it('自己的日历不带', () => {
    const { node } = renderMonth(makeCtx({ events: [timed('o1', 'cal-own')] }));
    expect(classes(node).some((c) => c.includes('chip--shared'))).toBe(false);
  });

  it('共享日历的全天条带 chip--shared 且保留 chip--filled', () => {
    const { node } = renderMonth(makeCtx({ events: [allDay('a1', 'cal-read')] }));
    const hit = node.querySelector('.chip--shared');
    expect(hit).not.toBeNull();
    expect(hit.className).toContain('chip--filled');
  });

  it('日程视图的共享事件行带 agenda__event--shared', () => {
    const { node } = renderAgenda(makeCtx({ events: [timed('r2', 'cal-read')] }));
    expect(classes(node).some((c) => c.includes('agenda__event--shared'))).toBe(true);
  });

  it('日程视图里自己的事件不带', () => {
    const { node } = renderAgenda(makeCtx({ events: [timed('o2', 'cal-own')] }));
    expect(classes(node).some((c) => c.includes('agenda__event--shared'))).toBe(false);
  });
});

describe('1.0.0 共享判定（含自己发起的）', () => {
  it('自己发起且有接受方 → 算共享日历', () => {
    expect(isSharedCalendar({ id: 'x', shares: [{ uid: 'u2', role: 'read' }] })).toBe(true);
  });

  it('自己发起但没有接受方（只有待接受邀请）→ 仍是个人日历', () => {
    expect(isSharedCalendar({ id: 'x', shares: [] })).toBe(false);
    expect(isSharedCalendar({ id: 'x' })).toBe(false);
  });

  it('接受方（shared:true）→ 算共享日历', () => {
    expect(isSharedCalendar({ id: 'x', shared: true, role: 'write' })).toBe(true);
  });

  it('发起人侧日历的日程也带斜线', () => {
    const owner = { ...OWN_CAL, shares: [{ uid: 'u2', role: 'read' }] };
    const { node } = renderMonth(makeCtx({ events: [timed('o3', 'cal-own')], calendars: [owner] }));
    expect(classes(node).some((c) => c.includes('chip--shared'))).toBe(true);
  });
});