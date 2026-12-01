/**
 * 0.9.16 B7（P0 修复）：`folder` 读写链。
 *
 * 背景：核实报告 `code/M5-0.9.16-B7-后端核实.md` 证明 `normalizeEvent()` 白名单丢
 * `folder`，载入（:1363）与保存（:1676）双向丢失，系列 master（:1994）相同；
 * 0.9.15 包内前端 chunk 的 `X-FNCAL-FOLDER` 计数为 0。裁定见
 * `product/0.9.16-批次口径.md` §B7 后端裁定 1/2。
 *
 * 三态语义（裁定 2）：
 *   - 字段缺席            = 不变（服务端继承旧值）
 *   - `''` 或 `null`      = 显式解绑
 *   - 非空字符串          = 绑定或改绑
 *
 * 前端保存总是显式带当前值（`modal.js:2320` `folder: boundFolder || null`），
 * 所以 normalize 必须把 `null` 落成 `''`、把非空字符串 trim 后保留，
 * 只有真正缺席（`undefined`）才不带该键。
 */
import { describe, it, expect, vi } from 'vitest';
import { createStore, normalizeEvent } from '../src/js/store.js';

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

function makeBackend(initial = {}) {
  const kv = makeKv(initial);
  const calendars = [
    { id: 'default', displayName: '我的日历', color: '#3272d9', type: 'vevent', visible: true, order: 0 },
  ];
  return {
    ...kv,
    listCalendars: vi.fn(async () => calendars.map((cal) => ({ ...cal }))),
  };
}

const H = 3_600_000;
const DAY = new Date(2026, 10, 24, 9, 0, 0, 0).getTime();
const FOLDER = '/vol1/1000/照片/2026';

const eventValue = (extra = {}) => ({
  id: 'e1',
  title: '带绑定的日程',
  start: DAY,
  end: DAY + H,
  ...extra,
});

describe('0.9.16 B7 P0：normalizeEvent 保留 folder', () => {
  it('非空字符串原样保留并 trim', () => {
    expect(normalizeEvent(eventValue({ folder: `  ${FOLDER}  ` })).folder).toBe(FOLDER);
  });

  it('null 落成空串（显式解绑）', () => {
    expect(normalizeEvent(eventValue({ folder: null })).folder).toBe('');
  });

  it('空串保留为空串（显式解绑），不是被丢掉', () => {
    const ev = normalizeEvent(eventValue({ folder: '' }));
    expect('folder' in ev).toBe(true);
    expect(ev.folder).toBe('');
  });

  it('字段缺席时不带 folder 键（服务端继承旧值）', () => {
    expect('folder' in normalizeEvent(eventValue())).toBe(false);
  });

  it('非字符串值当缺席处理，不写脏数据', () => {
    expect('folder' in normalizeEvent(eventValue({ folder: 42 }))).toBe(false);
    expect(normalizeEvent(eventValue({ folder: 42 })).folder).toBeUndefined();
  });
});

describe('0.9.16 B7 P0：保存与重新载入', () => {
  it('saveEvent 把 folder 写进 KV；重新 load 后仍取得到（绑定保存后重进仍 linked）', async () => {
    const backend = makeBackend();
    const store = createStore(backend);
    await store.load();

    const saved = await store.saveEvent(eventValue({ folder: FOLDER }));
    expect(saved.folder).toBe(FOLDER);

    const raw = backend.map.get('cal:default:evt:e1') || backend.map.get('cal:evt:e1');
    expect(raw).toBeTruthy();
    expect(raw.folder).toBe(FOLDER);

    const reopened = createStore(backend);
    await reopened.load();
    expect(reopened.getEvent('e1').folder).toBe(FOLDER);
  });

  it('只改标题不掉绑定（folder 不在 patch 里时沿用旧值）', async () => {
    const backend = makeBackend({
      'cal:default:evt:e1': eventValue({ folder: FOLDER }),
    });
    const store = createStore(backend);
    await store.load();
    expect(store.getEvent('e1').folder).toBe(FOLDER);

    const saved = await store.saveEvent({ id: 'e1', title: '只改标题' });
    expect(saved.title).toBe('只改标题');
    expect(saved.folder).toBe(FOLDER);
  });

  it('显式空串解绑：KV 里 folder 变空串', async () => {
    const backend = makeBackend({
      'cal:default:evt:e1': eventValue({ folder: FOLDER }),
    });
    const store = createStore(backend);
    await store.load();

    const saved = await store.saveEvent({ id: 'e1', folder: '' });
    expect(saved.folder).toBe('');
    const raw = backend.map.get('cal:default:evt:e1') || backend.map.get('cal:evt:e1');
    expect(raw.folder).toBe('');
  });

  it('旧客户端不带 folder 保存：本地事件不带该键（交给服务端继承）', async () => {
    const backend = makeBackend({
      'cal:default:evt:e1': eventValue({ folder: FOLDER }),
    });
    const store = createStore(backend);
    await store.load();

    const saved = await store.saveEvent({ id: 'e1', title: '旧客户端保存' });
    // existing 打底把旧绑定带入写回值 → 服务端收到同一个绑定，不会掉。
    expect(saved.folder).toBe(FOLDER);
  });

  it('系列 master 只改标题时保留绑定（updateSeries patch 合并）', async () => {
    const backend = makeBackend({
      'cal:default:evt:s1': eventValue({
        id: 's1',
        title: '系列',
        folder: FOLDER,
        recurrence: { freq: 'weekly', interval: 1, byWeekday: [1] },
      }),
    });
    const store = createStore(backend);
    await store.load();

    const updated = (await store.updateSeries('s1', { title: '系列改名' })).event;
    expect(updated.title).toBe('系列改名');
    expect(updated.folder).toBe(FOLDER);

    const raw = backend.map.get('cal:default:evt:s1') || backend.map.get('cal:evt:s1');
    expect(raw.folder).toBe(FOLDER);
  });

  it('系列显式解绑：patch.folder 空串写回', async () => {
    const backend = makeBackend({
      'cal:default:evt:s1': eventValue({
        id: 's1',
        title: '系列',
        folder: FOLDER,
        recurrence: { freq: 'weekly', interval: 1, byWeekday: [1] },
      }),
    });
    const store = createStore(backend);
    await store.load();

    const updated = (await store.updateSeries('s1', { folder: '' })).event;
    expect(updated.folder).toBe('');
    const raw = backend.map.get('cal:default:evt:s1') || backend.map.get('cal:evt:s1');
    expect(raw.folder).toBe('');
  });
});
