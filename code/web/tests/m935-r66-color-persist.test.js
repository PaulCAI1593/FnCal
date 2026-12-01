/**
 * 0.9.35 R66（前端一条）：用「列表读回的 JSON」重建 store 后，手动色项仍是所选手动色。
 *
 * 后端在 0.9.34 起把手动色写进 `.ics` 的 `X-FNCAL-COLOR`，列表读回带
 * `color: '#rrggbb'` + `colorOverride: true`（`code/app/lib/ical.mjs`、`code/app/api/kv.mjs`）。
 * 这里只验证前端消费端：先 load 断言不被日历色覆盖，再改日历色仍不覆盖；
 * 没有 `colorOverride` 的项必须继续跟随日历色（不能出现「全都算手动色」）。
 */
import { describe, it, expect, vi } from 'vitest';
import { createStore } from '../src/js/store.js';
import { toICS, parseICS } from '../src/js/ics.js';

function makeKv(initial = {}) {
  const map = new Map(Object.entries(initial));
  const globToRe = (glob) =>
    new RegExp(`^${glob.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
  return {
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
}

function makeBackend({ calendars, kvSeed = {} } = {}) {
  const kv = makeKv(kvSeed);
  let list = calendars || [
    { id: 'default', displayName: '我的日历', color: '#3b82f6', type: 'vevent', visible: true, order: 0, protected: true },
    { id: 'tasks', displayName: '任务', color: '#64748b', type: 'vtodo', visible: true, order: 1, protected: true },
  ];
  return {
    ...kv,
    listCalendars: vi.fn(async () => list.map((c) => ({ ...c }))),
    updateCalendar: vi.fn(async (id, patch) => {
      list = list.map((c) => (c.id === id ? { ...c, color: patch.color } : c));
      return { ok: true, calendar: { ...list.find((c) => c.id === id) } };
    }),
  };
}

const START = new Date(2026, 11, 2, 9, 0).getTime();
const END = START + 3600_000;
const MANUAL = '#e11d48';

/** 服务端列表读回的形状（模拟 `.ics` 读出的 JSON，见 kv.mjs itemsOfCalendar）。 */
const serverEvent = (over = {}) => ({
  id: 'e1',
  uid: 'e1',
  title: '手动色事件',
  start: START,
  end: END,
  allDay: false,
  timezone: 'UTC',
  calendarId: 'default',
  ...over,
});

const serverTask = (over = {}) => ({
  id: 't1',
  uid: 't1',
  title: '手动色任务',
  done: false,
  due: START,
  allDay: false,
  timezone: 'UTC',
  calendarId: 'tasks',
  ...over,
});

describe('R66 手动色经列表 JSON 重建后仍保留', () => {
  it('事件：列表带 colorOverride + hex，load 后不是日历色', async () => {
    const backend = makeBackend({
      kvSeed: {
        'cal:default:evt:e1': serverEvent({ color: MANUAL, colorOverride: true }),
      },
    });
    const store = createStore(backend);
    await store.load();
    const ev = store.getEvent('e1');
    expect(ev.color).toBe(MANUAL);
    expect(ev.colorOverride).toBe(true);
  });

  it('任务：同一口径', async () => {
    const backend = makeBackend({
      kvSeed: {
        'cal:tasks:task:t1': serverTask({ color: MANUAL, colorOverride: true }),
      },
    });
    const store = createStore(backend);
    await store.load();
    const task = store.getTask('t1');
    expect(task.color).toBe(MANUAL);
    expect(task.colorOverride).toBe(true);
  });

  it('改日历色后，手动色事件不变、未手动色的项跟随', async () => {
    const backend = makeBackend({
      kvSeed: {
        'cal:default:evt:e1': serverEvent({ color: MANUAL, colorOverride: true }),
        'cal:default:evt:e2': serverEvent({ id: 'e2', uid: 'e2', title: '跟随日历色' }),
      },
    });
    const store = createStore(backend);
    await store.load();
    await store.updateCalendar('default', { color: '#16a34a' });
    expect(store.getEvent('e1').color).toBe(MANUAL);
    // 没有 colorOverride 的项继续跟随（不是被当成手动色）。
    const followed = store.getEvent('e2');
    expect(followed.colorOverride).toBeFalsy();
    expect(followed.color).not.toBe(MANUAL);
  });

  it('显式 colorOverride:false 的项不被当作手动色', async () => {
    const backend = makeBackend({
      kvSeed: {
        'cal:default:evt:e3': serverEvent({ id: 'e3', uid: 'e3', color: MANUAL, colorOverride: false }),
      },
    });
    const store = createStore(backend);
    await store.load();
    const ev = store.getEvent('e3');
    // normalizeEvent 只保留「显式手动色」，false 不落字段（见 store.js:781）。
    expect(ev.colorOverride).toBeFalsy();
    expect(ev.color).not.toBe(MANUAL);
  });
});

/**
 * 0.9.36 R66 真修复：网页端是 CalDAV 客户端——`toICS()` 自己拼 ICS 再 PUT，
 * 服务端 `app/lib/ical.mjs` 的读写在这条路径上根本不执行。所以 `X-FNCAL-COLOR`
 * 必须由 `ics.js` 自己写、自己读回（`ics.js:50-60` 常量与校验、`:293` 写入、
 * `:797` 读回）。
 */
describe('R66 手动色经 ICS 往返仍保留（网页 CalDAV 路径）', () => {
  const event = (over = {}) => ({
    id: 'w1',
    uid: 'w1',
    title: '改色事件',
    start: START,
    end: END,
    allDay: false,
    ...over,
  });

  it('toICS 写 X-FNCAL-COLOR（大写），parseICS 读回 color + colorOverride', () => {
    const ics = toICS([event({ color: '#e11d48', colorOverride: true })]);
    expect(ics).toContain('X-FNCAL-COLOR:#E11D48');
    const [ev] = parseICS(ics);
    expect(ev.color).toBe('#E11D48');
    expect(ev.colorOverride).toBe(true);
  });

  it('colorOverride:false 不写属性，读回也不设字段', () => {
    const ics = toICS([event({ color: MANUAL, colorOverride: false })]);
    expect(ics).not.toContain('X-FNCAL-COLOR');
    const [ev] = parseICS(ics);
    expect(ev.color).toBeUndefined();
    expect(ev.colorOverride).toBeUndefined();
  });

  it('没有手动色的项不写属性（颜色跟随日历色）', () => {
    const ics = toICS([event({ color: '#16a34a' })]);
    expect(ics).not.toContain('X-FNCAL-COLOR');
    expect(parseICS(ics)[0].color).toBeUndefined();
  });

  it('不合法值不写、不报错', () => {
    // 0.9.37 R66b：'red' 等键名现在合法，非法集合只留真非法形状。
    for (const bad of ['tealish', 'rgb(1,2,3)', '#12345', '#1234567', '#GGGGGG', '']) {
      const ics = toICS([event({ color: bad, colorOverride: true })]);
      expect(ics).not.toContain('X-FNCAL-COLOR');
    }
  });

  it('#RRGGBBAA 八位色也保留', () => {
    const ics = toICS([event({ color: '#abcdef80', colorOverride: true })]);
    expect(ics).toContain('X-FNCAL-COLOR:#ABCDEF80');
    expect(parseICS(ics)[0].color).toBe('#ABCDEF80');
  });

  it('外部文件里的不合法属性被忽略，不设字段', () => {
    const ics = toICS([event({})]).replace('END:VEVENT', 'X-FNCAL-COLOR:rgb(1,2,3)\r\nEND:VEVENT');
    const [ev] = parseICS(ics);
    expect(ev.color).toBeUndefined();
    expect(ev.colorOverride).toBeUndefined();
  });

  // 0.9.37 R66b：界面存的是调色板键名（`colors.js` 的 EVENT_COLORS），不是 HEX。
  it('调色板键名原样写、原样读（不转 HEX）', () => {
    const ics = toICS([event({ color: 'teal', colorOverride: true })]);
    expect(ics).toContain('X-FNCAL-COLOR:teal');
    const [ev] = parseICS(ics);
    expect(ev.color).toBe('teal');
    expect(ev.colorOverride).toBe(true);
  });

  it('大写键名写小写，读回小写', () => {
    const ics = toICS([event({ color: 'Teal', colorOverride: true })]);
    expect(ics).toContain('X-FNCAL-COLOR:teal');
    expect(ics).not.toContain('COLOR:Teal');
    expect(parseICS(ics)[0].color).toBe('teal');
  });

  it('九个调色板键名都能往返', () => {
    for (const key of ['blue', 'indigo', 'violet', 'pink', 'red', 'orange', 'green', 'teal', 'graphite']) {
      const ics = toICS([event({ color: key, colorOverride: true })]);
      expect(ics).toContain(`X-FNCAL-COLOR:${key}`);
      expect(parseICS(ics)[0].color).toBe(key);
    }
  });

  it('未知键名不写、读入也不设字段', () => {
    const bad = toICS([event({ color: 'tealish', colorOverride: true })]);
    expect(bad).not.toContain('X-FNCAL-COLOR');
    const hand = toICS([event({})]).replace('END:VEVENT', 'X-FNCAL-COLOR:tealish\r\nEND:VEVENT');
    const [ev] = parseICS(hand);
    expect(ev.color).toBeUndefined();
    expect(ev.colorOverride).toBeUndefined();
  });
});
