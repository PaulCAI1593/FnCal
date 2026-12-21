/**
 * 1.0.16（用户，2026-12-18）：农历重复「不管用了」。
 *
 * 根因：编辑器未设结束日期时传 lunarUntil:null，store.js 的 applyLunarFields
 * 用 Number(null)=0 落成 lunarUntil:0，展开函数把 0 当成上界（1970-01-01），
 * 一个实例都不生成。本文件锁住：
 *  A. 编辑器新建「每年（农历）」事件（不设结束日期）→ 次年实例出现；
 *  B. normalizeEvent / normalizeTask 不再把 null/0 落成 lunarUntil；
 *  C. 旧数据里已存在的 lunarUntil:0 仍能正常展开（事件与任务）；
 *  D. 实例对象携带数字 lunarUntil（原代码只认字符串，永远带不上）。
 */

import { describe, it, expect, vi } from 'vitest';
import { createStore, normalizeEvent, normalizeTask } from '../src/js/store.js';
import { createEventModal } from '../src/js/modal.js';
import { expandLunarOccurrences } from '../src/js/lunar-repeat.js';
import { nextTaskDue } from '../src/js/task-repeat.js';
import { materializeLunarOccurrence } from '../src/js/recurrence.js';

const CALENDARS = [{ id: 'default', displayName: '我的日历', color: 'blue', colorHex: '#3272d9', type: 'vevent', visible: true, order: 0 }];

function makeBackend() {
  const map = new Map();
  const globToRe = (glob) => new RegExp(`^${glob.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
  const kv = {
    map,
    set: vi.fn(async (k, v) => {
      const items = Array.isArray(k) ? k : [{ key: k, value: v }];
      for (const { key, value } of items) map.set(key, JSON.parse(JSON.stringify(value)));
      return true;
    }),
    get: vi.fn(async (k) => (map.has(k) ? map.get(k) : null)),
    del: vi.fn(async (k) => { map.delete(k); return true; }),
    list: vi.fn(async (pattern, returnValues) => {
      let keys = [...map.keys()];
      if (typeof pattern === 'string') keys = keys.filter((k) => globToRe(pattern).test(k));
      return returnValues ? keys.map((k) => ({ key: k, value: map.get(k) })) : keys;
    }),
  };
  return { ...kv, listCalendars: vi.fn(async () => CALENDARS.map((c) => ({ ...c }))) };
}

const flush = () => new Promise((r) => setTimeout(r, 20));
const submitModal = () => document.querySelector('form.modal').dispatchEvent(new Event('submit', { cancelable: true }));
const repeatSelect = () => document.querySelector('select[aria-label="重复"]');
const DAY = 24 * 60 * 60 * 1000;
const NOV10_2026 = new Date(2026, 11, 18).getTime();

describe('农历重复 lunarUntil 0 回归', () => {
  it('编辑器新建每年（农历）事件、不设结束日期 → 次年实例出现', async () => {
    document.body.replaceChildren();
    const store = createStore(makeBackend());
    await store.load();
    const modal = createEventModal({ store });
    modal.openNew({ start: NOV10_2026, allDay: true });
    await flush();
    const toggle = document.querySelector('input[aria-label="农历"]');
    toggle.checked = true;
    toggle.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
    const select = repeatSelect();
    select.value = 'yearly';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
    const title = document.querySelector('input[aria-label="标题"], .editor__title');
    if (title) title.value = '农历生日回归';
    submitModal();
    await flush();

    const all = store.getEventsInRange(new Date(2026, 0, 1).getTime(), new Date(2028, 0, 1).getTime());
    const master = all.find((e) => e.lunarRule === 'YEARLY-LUNAR' && !e.isOccurrence);
    expect(master).toBeTruthy();
    expect('lunarUntil' in master).toBe(false);
    const next = all.filter((e) => new Date(e.start).getFullYear() === 2027);
    expect(next.length).toBe(1);
    expect(new Date(next[0].start).getMonth() + 1).toBe(12);
    expect(new Date(next[0].start).getDate()).toBe(7);
    expect(new Date(next[0].start).getFullYear()).toBe(2027);
    modal.close();
    document.body.replaceChildren();
  });

  it('normalizeEvent / normalizeTask 不把 lunarUntil null 或 0 落成结束日期', () => {
    const base = { title: 't', start: NOV10_2026, end: NOV10_2026 + DAY, allDay: true, lunar: true, lunarMonth: 11, lunarDay: 10, lunarRule: 'YEARLY-LUNAR' };
    for (const value of [null, 0, '', undefined]) {
      const ev = normalizeEvent({ ...base, lunarUntil: value });
      expect(ev.lunarUntil).toBeUndefined();
      const task = normalizeTask({ ...base, due: NOV10_2026, repeatAnchor: NOV10_2026, lunarUntil: value });
      expect(task.lunarUntil).toBeUndefined();
    }
    const kept = normalizeEvent({ ...base, lunarUntil: Date.UTC(2030, 0, 1) });
    expect(kept.lunarUntil).toBe(Date.UTC(2030, 0, 1));
  });

  it('旧数据 lunarUntil:0 仍能展开（事件 + 任务）', () => {
    const master = {
      id: 'ev-old', title: '旧农历', start: NOV10_2026, end: NOV10_2026 + DAY - 1, allDay: true,
      lunar: true, lunarMonth: 11, lunarDay: 10, lunarRule: 'YEARLY-LUNAR', lunarUntil: 0,
    };
    const occ = expandLunarOccurrences(master, new Date(2026, 0, 1).getTime(), new Date(2028, 0, 1).getTime());
    expect(occ.length).toBe(1);
    expect(new Date(occ[0].start).getFullYear()).toBe(2027);
    const task = {
      id: 't-old', title: '旧农历任务', due: NOV10_2026, allDay: true, lunar: true, lunarMonth: 11, lunarDay: 10,
      lunarRule: 'YEARLY-LUNAR', lunarUntil: 0, repeatAnchor: NOV10_2026,
    };
    const next = nextTaskDue(task, NOV10_2026 + DAY);
    expect(next).toBeTruthy();
    expect(new Date(next).getFullYear()).toBe(2027);
  });

  it('实例对象带数字 lunarUntil', () => {
    const until = new Date(2030, 0, 1).getTime();
    const master = {
      id: 'ev-occ', title: '实例', start: NOV10_2026, end: NOV10_2026 + DAY - 1, allDay: true,
      lunar: true, lunarMonth: 11, lunarDay: 10, lunarRule: 'YEARLY-LUNAR', lunarUntil: until,
    };
    const occ = materializeLunarOccurrence(master, NOV10_2026);
    expect(occ.lunarUntil).toBe(until);
  });
});
