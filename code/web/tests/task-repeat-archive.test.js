/**
 * 0.9.38：循环任务完成留痕（网页 store 的权威行为）。
 * 完成活跃重复实例后，原日期保留已完成历史（横线），原 id 推进到下一期待办；
 * 取消完成恢复规则并移除未编辑的自动后继；最终一期与非重复任务保持原行为。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createStore } from '../src/js/store.js';

function makeKv() {
  const map = new Map();
  const globToRe = (glob) =>
    new RegExp(`^${glob.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
  return {
    map,
    set: vi.fn(async (k, v) => {
      const items = Array.isArray(k) ? k : [{ key: k, value: v }];
      for (const { key, value } of items) map.set(key, JSON.parse(JSON.stringify(value)));
      return true;
    }),
    get: vi.fn(async (k) => (map.has(k) ? JSON.parse(JSON.stringify(map.get(k))) : null)),
    del: vi.fn(async (k) => {
      map.delete(k);
      return true;
    }),
    list: vi.fn(async (pattern, returnValues) => {
      let keys = [...map.keys()];
      if (typeof pattern === 'string') keys = keys.filter((k) => globToRe(pattern).test(k));
      return returnValues ? keys.map((k) => ({ key: k, value: map.get(k) })) : keys;
    }),
  };
}

const T = (y, m, d, h = 9, min = 0) => new Date(y, m - 1, d, h, min).getTime();
const weekly = { freq: 'weekly', interval: 1, byWeekday: [3], wkst: 0, monthlyMode: null, monthlyNth: null, count: null, until: null };

function storedTasks(kv) {
  return [...kv.map.values()].filter((v) => v && v.isTask === true);
}

describe('0.9.38 循环任务完成留痕', () => {
  let kv;
  let store;
  beforeEach(async () => {
    kv = makeKv();
    store = createStore(kv);
    await store.load();
  });

  it('每周任务完成：原日期保留已完成历史，原 id 推进到下一期', async () => {
    const due = T(2026, 11, 18);
    const saved = await store.saveTask({ title: '一场小配', notes: '记录', due, recurrence: weekly });
    const before = Date.now();
    const active = await store.toggleTask(saved.id);
    expect(active.id).toBe(saved.id);
    expect(active.done).toBe(false);
    expect(active.due).toBe(T(2026, 11, 25));
    expect(active.repeatAnchor).toBe(due);
    expect(active.lastCompleted).toBeGreaterThanOrEqual(before);
    expect(active.lastCompleted).toBe(active.updatedAt);

    const all = storedTasks(kv);
    expect(all).toHaveLength(2);
    const history = all.find((t) => t.archivedOccurrence === true);
    expect(history).toBeTruthy();
    expect(history.id).not.toBe(saved.id);
    expect(history.title).toBe('一场小配');
    expect(history.due).toBe(due);
    expect(history.done).toBe(true);
    expect(history.status).toBe('COMPLETED');
    expect(history.percentComplete).toBe(100);
    expect(history.completedAt).toBe(active.lastCompleted);
    expect(history.updatedAt).toBe(history.completedAt);
    expect(history.nextOccurrenceId).toBe(saved.id);
    expect(history.nextOccurrenceAt).toBe(active.due);
    expect(history.recurrence).toBeUndefined();
    expect(history.archivedRecurrence).toMatchObject({ freq: 'weekly', interval: 1 });
    expect(store.getTask(history.id).done).toBe(true);
    expect(store.getTask(saved.id).due).toBe(T(2026, 11, 25));
  });

  it('连续完成两期：每一天各留一条已完成历史，活跃期只保留一条', async () => {
    const due = T(2026, 11, 18);
    const saved = await store.saveTask({ title: '周报', due, recurrence: weekly });
    const second = await store.toggleTask(saved.id);
    await new Promise((r) => setTimeout(r, 5));
    const third = await store.toggleTask(saved.id);
    expect(third.due).toBe(T(2026, 12, 2));
    const histories = storedTasks(kv).filter((t) => t.archivedOccurrence);
    expect(histories.map((t) => t.due).sort()).toEqual([due, second.due].sort());
    expect(histories.every((t) => t.done && t.title === '周报')).toBe(true);
    expect(storedTasks(kv).filter((t) => !t.done)).toHaveLength(1);
  });

  it('取消完成归档实例：恢复原规则、删除未编辑的自动后继，不留下两条重复待办', async () => {
    const due = T(2026, 11, 18);
    const saved = await store.saveTask({ title: '月度会议', due, recurrence: weekly });
    const active = await store.toggleTask(saved.id);
    const history = storedTasks(kv).find((t) => t.archivedOccurrence);
    const restored = await store.toggleTask(history.id);
    expect(restored.id).toBe(history.id);
    expect(restored.done).toBe(false);
    expect(restored.due).toBe(due);
    expect(restored.repeatAnchor).toBe(due);
    expect(restored.recurrence).toMatchObject({ freq: 'weekly', interval: 1 });
    expect(restored.archivedOccurrence).toBeUndefined();
    expect(restored.completedAt).toBeUndefined();
    expect(store.getTask(active.id)).toBeNull();
    expect(storedTasks(kv).filter((t) => !t.done)).toHaveLength(1);
  });

  it('自动后继已被编辑时取消完成：恢复历史，但保留已编辑的下一期', async () => {
    const due = T(2026, 11, 18);
    const saved = await store.saveTask({ title: '周报', due, recurrence: weekly });
    const active = await store.toggleTask(saved.id);
    const history = storedTasks(kv).find((t) => t.archivedOccurrence);
    await new Promise((r) => setTimeout(r, 5));
    await store.saveTask({ ...active, title: '下一期已改标题' });
    const restored = await store.toggleTask(history.id);
    expect(restored.done).toBe(false);
    expect(restored.due).toBe(due);
    expect(store.getTask(saved.id).title).toBe('下一期已改标题');
    expect(store.getTask(saved.id).done).toBe(false);
    expect(store.getTask(saved.id).due).toBe(T(2026, 11, 25));
  });

  it('最终一期（count=1）：原地完成，不产生历史实例', async () => {
    const due = T(2026, 11, 18);
    const saved = await store.saveTask({ title: '一次就完', due, recurrence: { ...weekly, count: 1 } });
    const after = await store.toggleTask(saved.id);
    expect(after.id).toBe(saved.id);
    expect(after.done).toBe(true);
    expect(after.due).toBe(due);
    expect(storedTasks(kv)).toHaveLength(1);
    expect(storedTasks(kv)[0].archivedOccurrence).toBeUndefined();
  });

  it('非重复任务：完成状态与展示字段保持原行为，不产生历史实例', async () => {
    const due = T(2026, 11, 18);
    const saved = await store.saveTask({ title: '买牛奶', due });
    const after = await store.toggleTask(saved.id);
    expect(after.id).toBe(saved.id);
    expect(after.done).toBe(true);
    expect(after.due).toBe(due);
    expect(after.status).toBe('COMPLETED');
    expect(after.percentComplete).toBe(100);
    expect(Number.isFinite(after.completedAt)).toBe(true);
    expect('recurrence' in after).toBe(false);
    expect(storedTasks(kv)).toHaveLength(1);
    expect(storedTasks(kv)[0].archivedOccurrence).toBeUndefined();
    const reopened = await store.toggleTask(saved.id);
    expect(reopened.done).toBe(false);
    expect(reopened.completedAt).toBeUndefined();
    expect(reopened.percentComplete).toBeUndefined();
  });

  it('农历每月重复：历史保留农历标记与归档规则，后继继续活动，取消后恢复', async () => {
    const due = T(2026, 3, 18);
    const saved = await store.saveTask({
      title: '农历任务', due, allDay: true, lunar: true, lunarMonth: 3, lunarDay: 30,
      lunarRule: 'MONTHLY-LUNAR', lunarInterval: 2,
    });
    const active = await store.toggleTask(saved.id);
    expect(active.done).toBe(false);
    expect(active.lunarRule).toBe('MONTHLY-LUNAR');
    expect(active.lunarInterval).toBe(2);
    expect(active.due).toBeGreaterThan(due);
    const history = storedTasks(kv).find((t) => t.archivedOccurrence);
    expect(history.lunar).toBe(true);
    expect(history.lunarRule).toBeUndefined();
    expect(history.archivedLunarRule).toBe('MONTHLY-LUNAR');
    expect(history.archivedLunarInterval).toBe(2);
    const restored = await store.toggleTask(history.id);
    expect(restored.lunarRule).toBe('MONTHLY-LUNAR');
    expect(restored.lunarInterval).toBe(2);
    expect(store.getTask(saved.id)).toBeNull();
  });
});
