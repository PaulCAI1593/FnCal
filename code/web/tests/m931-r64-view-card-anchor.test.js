/**
 * 0.9.31 R64：详情卡打开时上边缘仍会跳（用户 2026-11-26 20:03 真机，13 个附件）
 *
 * 口径（`product/0.9.31-口径补充.md` §3、§4，用户 20:09 / 20:12 两条）：
 *   1. 附件 0 条：附件区整行不显示，不占高、无留白。
 *   2. 附件 1–2 条：只向下长，顶边 y 不动。
 *   3. 超过两行（含「+X」格）：封顶两行，顶边不动。
 *   4. 打开只算一次锚点；之后任何时刻不得重算 `--modal-anchor-top`。
 *   5. 锚点测量时附件区按「一行预览」占位计入高度（20:52 更正：不能用 0 高，也不能用最终内容高）。
 *
 * 三条嫌疑的用例侧证据：
 *   - 二次 anchorTop：每次重算都会先写一次 '0px'，`recount()` 数这个。
 *   - id 行插 head：head 子节点数与锚点在 hydrate 前后都必须一致。
 *   - max-height 封顶：封面高度由 CSS 决定，用例断言仍是一行 64px 起、两行封顶。
 *
 * jsdom 不做布局：用原型 getter 给 scrim.clientHeight 与卡片 offsetHeight 提供数值模型。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

vi.mock('../src/js/api-client.js', () => ({
  listAttachments: vi.fn(async () => ({ ok: true, items: [], totalBytes: 0 })),
  uploadAttachment: vi.fn(async () => ({ ok: true })),
  deleteAttachment: vi.fn(async () => ({ ok: true })),
  getInstanceAttachmentSettings: vi.fn(async () => ({ ok: true, values: {} })),
  attachmentUrl: (id) => `/api/v1/attachments/${id}`,
}));
vi.mock('../src/js/attachment-viewer.js', () => ({ openAttachmentViewer: vi.fn() }));
vi.mock('../src/js/proposals-panel.js', () => ({ confirmAction: vi.fn() }));
vi.mock('../src/js/toast.js', () => ({ toast: vi.fn() }));

import { createEventModal } from '../src/js/modal.js';
import { DEFAULT_SETTINGS } from '../src/js/store.js';
import { listAttachments } from '../src/js/api-client.js';
import { flushView } from './view-flush.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const modalSrc = readFileSync(path.join(HERE, '..', 'src/js/modal.js'), 'utf8');
const calendarCss = readFileSync(path.join(HERE, '..', 'src/styles/calendar.css'), 'utf8');

const START = new Date(2026, 10, 20, 9, 0, 0, 0).getTime();
const SINGLE = {
  id: 'ev1',
  calendarId: 'cal1',
  title: '带附件',
  start: START,
  end: START + 60 * 60 * 1000,
  color: 'blue',
  reminders: [],
};

/** 一行缩略图高度：64px 格子 + 行距 8px（与 R64 的 CSS 封顶口径一致）。 */
const STRIP_ROW = 76;

const layout = { viewportH: 800, baseH: 300 };

Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
  configurable: true,
  get() {
    if (this.classList && this.classList.contains('modal-scrim')) return layout.viewportH;
    return 0;
  },
});

Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
  configurable: true,
  get() {
    const isCard = this.classList && this.classList.contains('modal') && this.parentElement;
    if (!isCard) return 0;
    // R64：附件行 hidden 时不占高（0 条）；显示后按行数累加，两行封顶。
    const slot = this.querySelector('.view__attach');
    const visible = Boolean(slot) && !slot.closest('[hidden]');
    if (!visible) return layout.baseH;
    const n = this.querySelectorAll('.view__attach-thumb').length;
    // 挂载时槽位是空的，但仍按「一行预览」占位（R64 20:52 口径）；有内容按行数算，两行封顶。
    const rows = Math.min(2, n ? Math.ceil(n / 5) : 1);
    return layout.baseH + rows * STRIP_ROW;
  },
});

const centered = (h) => Math.max(0, Math.round((layout.viewportH - h) / 2)) + 'px';

function makeStore() {
  const settings = { ...DEFAULT_SETTINGS };
  let task = null;
  return {
    getSettings: () => ({ ...settings }),
    getEvent: () => null,
    getTask: (id) => (task && task.id === id ? task : null),
    saveEvent: async (e) => e,
    saveTask: async (t) => t,
    toggleTask: async (id) => {
      task = { ...(task || { id }), id, isTask: true, done: true };
      return task;
    },
    deleteTask: async () => {},
    applyOutOfOffice: async () => ({ declined: [], undo() {} }),
    updateOccurrence: vi.fn(async () => ({})),
  };
}

const scrimEl = () => document.querySelector('.modal-scrim');
const card = () => scrimEl().firstElementChild;
const head = () => card().querySelector('.modal__head');
const anchor = () => card().style.getPropertyValue('--modal-anchor-top');
const attachRow = () => card().querySelector('.view__attach').closest('.view__row, [hidden]');
const attachHidden = () => Boolean(card().querySelector('.view__attach').closest('[hidden]'));

function watchWrites() {
  const writes = [];
  const style = card().style;
  const orig = style.setProperty.bind(style);
  style.setProperty = (name, value, prio) => {
    if (name === '--modal-anchor-top') writes.push(value);
    return orig(name, value, prio);
  };
  return {
    writes,
    recount: () => writes.filter((v) => v === '0px').length,
  };
}

function imageItems(n) {
  return Array.from({ length: n }, (_, i) => ({
    id: `img${i}`,
    name: `p${i}.png`,
    mime: 'image/png',
    bytes: 2048,
    sha256: 'f'.repeat(64),
    createdAt: '2026-11-19T12:00:00.000Z',
  }));
}

describe('0.9.31 R64 详情卡顶边固定', () => {
  let modal;
  /** 「附件区占一行预览」时的居中 top：锚点必须等于它（±1px），而不是按 0 高或最终内容高算。 */
  let oneRowAnchor;

  beforeEach(() => {
    vi.clearAllMocks();
    layout.viewportH = 800;
    layout.baseH = 300;
    oneRowAnchor = centered(layout.baseH + STRIP_ROW);
    listAttachments.mockResolvedValue({ ok: true, items: [], totalBytes: 0 });
    modal = createEventModal({ store: makeStore() });
  });

  afterEach(() => {
    modal.close();
    document.body.innerHTML = '';
  });

  it('0 条：附件区不可见、不占高，锚点按无附件行算一次', async () => {
    await modal.openView(SINGLE);
    await flushView();

    expect(attachHidden()).toBe(true);
    expect(card().offsetHeight).toBe(layout.baseH);
    expect(document.querySelectorAll('.view__attach-thumb')).toHaveLength(0);
    // 锚点按「含一行预览占位」的高度算，不能用 0 高（否则卡片会偏下）。
    expect(anchor()).toBe(centered(layout.baseH + STRIP_ROW));

    const w = watchWrites();
    await flushView();
    expect(w.recount()).toBe(0);
  });

  it('1 条：显示附件区并只向下长，锚点不变', async () => {
    listAttachments.mockResolvedValue({ ok: true, items: imageItems(1), totalBytes: 2048 });
    await modal.openView(SINGLE);
    const w = watchWrites();
    await flushView();

    expect(attachHidden()).toBe(false);
    expect(document.querySelectorAll('.view__attach-thumb')).toHaveLength(1);
    expect(anchor()).toBe(centered(layout.baseH + STRIP_ROW));
    expect(anchor()).toBe(oneRowAnchor);
    expect(w.recount()).toBe(0);
  });

  it('13 条（9 格 + 「+4」）：封顶两行，锚点仍是打开时那一个', async () => {
    listAttachments.mockResolvedValue({ ok: true, items: imageItems(13), totalBytes: 8192 });
    await modal.openView(SINGLE);
    const w = watchWrites();
    await flushView();

    expect(document.querySelector('.view__attach-thumb--more').textContent).toBe('+4');
    expect(document.querySelectorAll('.view__attach-thumb')).toHaveLength(10);
    // 高度模型两行封顶：卡片只比 0 条时高两行。
    expect(card().offsetHeight).toBe(layout.baseH + STRIP_ROW * 2);
    expect(anchor()).toBe(centered(layout.baseH + STRIP_ROW));
    expect(anchor()).toBe(oneRowAnchor);
    expect(w.recount()).toBe(0);
  });

  it('0 条 / 1 条 / 13 条用同一个锚点，且等于「占一行预览」的居中 top（±1px）', async () => {
    const open = async (items) => {
      listAttachments.mockResolvedValue({ ok: true, items, totalBytes: items.length * 1024 });
      await modal.openView(SINGLE);
      await flushView();
      const value = Number.parseFloat(anchor());
      modal.close();
      document.body.innerHTML = '';
      return value;
    };
    const zero = await open([]);
    const one = await open(imageItems(1));
    const many = await open(imageItems(13));

    expect(one).toBe(zero);
    expect(many).toBe(zero);
    const expected = Number.parseFloat(oneRowAnchor);
    expect(Math.abs(zero - expected)).toBeLessThanOrEqual(1);
  });

  it('hydrate 前后 head 子节点数不变（id 行不新增节点）', async () => {
    listAttachments.mockResolvedValue({ ok: true, items: imageItems(2), totalBytes: 4096 });
    await modal.openView(SINGLE);
    const before = head().childElementCount;
    await flushView();
    expect(head().childElementCount).toBe(before);
    expect(head().querySelector('.view__storage-id').hidden).toBe(false);
  });

  it('refreshView 重建卡片沿用原锚点，不重量', async () => {
    const task = { ...SINGLE, id: 't1', isTask: true, done: false, due: START };
    listAttachments.mockResolvedValue({ ok: true, items: [], totalBytes: 0 });
    modal.openView(task);
    await flushView();
    const before = anchor();

    const w = watchWrites();
    card().querySelector('[data-focus-key="view:done"]').click();
    await new Promise((r) => setTimeout(r, 20));

    expect(anchor()).toBe(before);
    expect(w.recount()).toBe(0);
  });

  it('工具栏级别的视口变化不改锚点；窗口明显变矮才重新居中', async () => {
    listAttachments.mockResolvedValue({ ok: true, items: imageItems(13), totalBytes: 8192 });
    await modal.openView(SINGLE);
    await flushView();
    const before = anchor();

    // 手机工具栏伸缩：约 60px，属「轻微变化」——顶边不动。
    layout.viewportH = 740;
    window.dispatchEvent(new Event('resize'));
    await new Promise((r) => setTimeout(r, 40));
    expect(anchor()).toBe(before);

    // 窗口真被压矮（超过 120px）：重新居中，避免只剩标题行（0.5.13 的老 bug）。
    layout.viewportH = 320;
    window.dispatchEvent(new Event('resize'));
    await new Promise((r) => setTimeout(r, 40));
    const avail = 320 - 2 * 16; // 上下 padding 各 var(--sp-4)=16px
    const h = Math.min(layout.baseH + STRIP_ROW * 2, avail);
    expect(anchor()).toBe(Math.max(0, Math.round((avail - h) / 2)) + 'px');
  });

  it('聚焦卡片带 preventScroll（卡片比视口高时不许把页面滚到元素处）', async () => {
    const spy = vi.spyOn(HTMLElement.prototype, 'focus');
    listAttachments.mockResolvedValue({ ok: true, items: imageItems(13), totalBytes: 8192 });
    await modal.openView(SINGLE);
    await flushView();
    await new Promise((r) => setTimeout(r, 30));
    const calls = spy.mock.calls.filter((c) => c[0] && c[0].preventScroll === true);
    expect(calls.length).toBeGreaterThan(0);
    spy.mockRestore();
  });

  it('口径落进源码：附件行 hidden 挂载、槽位 64px 起、两行封顶', () => {
    expect(modalSrc).toContain('row.hidden = true;');
    expect(modalSrc).toContain('section.row.hidden = false;');
    expect(modalSrc).not.toContain('ATTACH_DEFAULT_TOTAL_BYTES = 100');
    const slot = calendarCss.slice(calendarCss.indexOf('.view__attach--slot'));
    expect(slot.slice(0, 400)).toContain('min-height: 64px');
    expect(slot.slice(0, 400)).toContain('max-height: calc(64px * 2 + var(--sp-2))');
  });
});
