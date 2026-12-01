/**
 * 0.9.14 §P14：详情卡带附件时位置跳动 + 缩略图上限 6 → 10
 * （用户 2026-11-23 真机第 2、4 条；派单 product/0.9.13-详情卡附件加载跳动-派单.md）
 *
 * 0.9.24 R13 只锚定顶边：卡片先按「无附件」高度画出来，附件行插入后向下生长。
 * 0.9.29 R41 改口径（用户 2026-11-26 真机复验「有附件的情况下详情卡还是会跳一下」）：
 * **挂载前先取附件列表**，卡片第一次绘制就带附件行，锚点按最终高度算一次；
 * 之后不再重算（顶边、底边都不动）。列表超过 250ms 才回来时退回 R13 行为（先画后补行）。
 *
 * 0.9.30 R54（用户 2026-11-26）：R41 的「等列表再挂载 + 250ms 兜底」全部撤销，改成固定槽位。
 * 0.9.31 R64（用户 2026-11-26 20:09 / 20:12）：附件区以 `hidden` 挂载，0 条时整行不可见、不占高；
 * 1–2 条只向下长，超过两行封顶两行；列表回来只解 `hidden` 与填槽内，上下边缘都不动。
 *
 * 上限：`images.slice(0, 6)` 写死 6 张，两行放得下 10 张却提前出「+4」。
 *
 * jsdom 不做布局，这里用原型 getter 驱动 anchorTop() 读的两个量：
 * scrim.clientHeight 与卡片 offsetHeight（每行缩略图 +76px，一行 5 张）。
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

/** 一行缩略图占的高度（64px 缩略图 + 行距）。 */
const STRIP_ROW = 76;
/** 一行放 5 张（宽屏实测），390 宽会更多行——这里只当高度模型用。 */
const PER_ROW = 5;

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
    const n = this.querySelectorAll('.view__attach-thumb').length;
    // 0.9.31 R64（用户 2026-11-26 20:12「空的就不显示」）：附件行以 hidden 挂载，
    // 不占高；≥1 条才显示并从隐藏处解开，只向下长。
    const slot = this.querySelector('.view__attach');
    const hasSlot = Boolean(slot) && !slot.closest('[hidden]');
    const rows = n ? Math.ceil(n / PER_ROW) : (hasSlot ? 1 : 0);
    return layout.baseH + rows * STRIP_ROW;
  },
});

/** 居中位置的上边距。 */
const centered = (h) => Math.max(0, Math.round((layout.viewportH - h) / 2)) + 'px';
/** R64（20:52 更正）：锚点按「附件区占一行预览」的高度算一次——不能用 0 高，也不能用最终内容高。 */
const heightWithSlot = () => layout.baseH + STRIP_ROW;

function makeStore() {
  const settings = { ...DEFAULT_SETTINGS };
  return {
    getSettings: () => ({ ...settings }),
    getEvent: () => null,
    getTask: () => null,
    saveEvent: async (e) => e,
    saveTask: async (t) => t,
    deleteTask: async () => {},
    applyOutOfOffice: async () => ({ declined: [], undo() {} }),
    updateOccurrence: vi.fn(async () => ({})),
  };
}

const card = () => document.querySelector('.modal-scrim').firstElementChild;
const anchor = () => card().style.getPropertyValue('--modal-anchor-top');

/** 记下 `--modal-anchor-top` 的每一次写入：'0px' 一次 = anchorTop() 算了一轮。 */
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
    /** 打开之后又算了几轮（每次 anchorTop 先写 0px）。 */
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

describe('0.9.30 R54 详情卡打开即最终高度（固定槽位，锚点只算一次）', () => {
  let modal;

  beforeEach(() => {
    vi.clearAllMocks();
    layout.viewportH = 800;
    layout.baseH = 300;
    listAttachments.mockResolvedValue({ ok: true, items: [], totalBytes: 0 });
    modal = createEventModal({ store: makeStore() });
  });

  afterEach(() => {
    modal.close();
    document.body.innerHTML = '';
  });

  it('无附件：附件区不显示、不占高，锚点只算一次', async () => {
    await modal.openView(SINGLE);
    await flushView();

    // R64（用户 2026-11-26 20:12）：0 条附件时整个附件区不可见，不占高度。
    expect(document.querySelector('.view__attach').closest('[hidden]')).toBeTruthy();
    expect(document.querySelectorAll('.view__attach-thumb')).toHaveLength(0);
    expect(anchor()).toBe(centered(heightWithSlot()));
    const w = watchWrites();
    await flushView();
    expect(w.recount()).toBe(0);
  });

  it('1 张缩略图：锚点在挂载时算好，列表填进槽位不重算', async () => {
    listAttachments.mockResolvedValue({ ok: true, items: imageItems(1), totalBytes: 2048 });
    await modal.openView(SINGLE);
    await flushView();

    expect(document.querySelectorAll('.view__attach-thumb')).toHaveLength(1);
    // 1 张仍是一行，卡片高度和挂载时相同：顶边、底边都不动。
    expect(anchor()).toBe(centered(heightWithSlot()));
    const w = watchWrites();
    await flushView();
    expect(w.recount()).toBe(0);
  });

  it('6 张缩略图：两行只向下长，锚点仍是挂载时那一个（上边缘不动）', async () => {
    listAttachments.mockResolvedValue({ ok: true, items: imageItems(6), totalBytes: 4096 });
    await modal.openView(SINGLE);
    await flushView();

    expect(document.querySelectorAll('.view__attach-thumb')).toHaveLength(6);
    expect(document.querySelector('.view__attach-thumb--more')).toBeNull();
    expect(anchor()).toBe(centered(heightWithSlot()));
    const w = watchWrites();
    await flushView();
    expect(w.recount()).toBe(0);
  });

  it('超过上限（12 张 → 9 张 + 「+3」，共 10 格）：锚点仍只算一次', async () => {
    listAttachments.mockResolvedValue({ ok: true, items: imageItems(12), totalBytes: 8192 });
    await modal.openView(SINGLE);
    await flushView();

    expect(document.querySelectorAll('.view__attach-thumb')).toHaveLength(10);
    expect(document.querySelector('.view__attach-thumb--more').textContent).toBe('+3');
    expect(anchor()).toBe(centered(heightWithSlot()));
    const w = watchWrites();
    await flushView();
    expect(w.recount()).toBe(0);
  });

  it('附件接口失败：附件区保持 hidden、不占高，不写第二次锚点', async () => {
    listAttachments.mockRejectedValue(new Error('boom'));
    await modal.openView(SINGLE);
    await flushView();

    const row = document.querySelector('.view__attach').closest('[hidden]');
    expect(row).toBeTruthy();
    expect(row.hidden).toBe(true);
    expect(document.querySelectorAll('.view__attach-thumb')).toHaveLength(0);
    expect(anchor()).toBe(centered(heightWithSlot()));
    const w = watchWrites();
    await flushView();
    expect(w.recount()).toBe(0);
  });

  it('390×844 窄屏：锚点按含槽位的高度居中', async () => {
    layout.viewportH = 844;
    layout.baseH = 460;
    listAttachments.mockResolvedValue({ ok: true, items: imageItems(3), totalBytes: 6144 });
    await modal.openView(SINGLE);
    await flushView();

    expect(anchor()).toBe(centered(heightWithSlot()));
    const w = watchWrites();
    await flushView();
    expect(w.recount()).toBe(0);
  });

  it('1280×800 宽屏：锚点按含槽位的高度居中', async () => {
    listAttachments.mockResolvedValue({ ok: true, items: imageItems(2), totalBytes: 4096 });
    await modal.openView(SINGLE);
    await flushView();

    expect(anchor()).toBe(centered(heightWithSlot()));
    const w = watchWrites();
    await flushView();
    expect(w.recount()).toBe(0);
  });
});

describe('0.9.14 §P14 缩略图上限 6 → 10', () => {
  let modal;

  beforeEach(() => {
    vi.clearAllMocks();
    layout.viewportH = 800;
    layout.baseH = 300;
    modal = createEventModal({ store: makeStore() });
  });

  afterEach(() => {
    modal.close();
    document.body.innerHTML = '';
  });

  const openWith = async (n) => {
    listAttachments.mockResolvedValue({ ok: true, items: imageItems(n), totalBytes: 2048 });
    await modal.openView(SINGLE);
    await flushView();
  };
  // 0.9.16（B1）：>10 张时前 9 张是图片格，第 10 格是「+X」按钮；thumbs() 只数图片格。
  const thumbs = () => document.querySelectorAll('.view__attach-thumb:not(.view__attach-thumb--more)').length;
  const more = () => document.querySelector('.view__attach-thumb--more');

  it('10 张：全部显示，不渲染「+N」', async () => {
    await openWith(10);
    expect(thumbs()).toBe(10);
    expect(more()).toBeNull();
  });

  it('11 张：显示 9 张 + 「+2」', async () => {
    await openWith(11);
    expect(thumbs()).toBe(9);
    expect(more().textContent).toBe('+2');
  });

  it('12 张：显示 9 张 + 「+3」', async () => {
    await openWith(12);
    expect(thumbs()).toBe(9);
    expect(more().textContent).toBe('+3');
  });

  it('1 / 5 / 6 张都是 6→10 的回归判据：都不出现「+N」', async () => {
    for (const n of [1, 5, 6]) {
      await openWith(n);
      expect(thumbs()).toBe(n);
      expect(more()).toBeNull();
      modal.close();
      document.body.innerHTML = '';
      modal = createEventModal({ store: makeStore() });
    }
  });

  it('1280×800：10 张不省略、11 张 9 张 + 「+2」', async () => {
    layout.viewportH = 800;
    layout.baseH = 300;
    await openWith(10);
    expect(thumbs()).toBe(10);
    expect(more()).toBeNull();

    modal.close();
    document.body.innerHTML = '';
    modal = createEventModal({ store: makeStore() });
    await openWith(11);
    expect(thumbs()).toBe(9);
    expect(more().textContent).toBe('+2');
  });

  it('390×844：10 张不省略、11 张 9 张 + 「+2」', async () => {
    layout.viewportH = 844;
    layout.baseH = 460;
    await openWith(10);
    expect(thumbs()).toBe(10);
    expect(more()).toBeNull();

    modal.close();
    document.body.innerHTML = '';
    modal = createEventModal({ store: makeStore() });
    await openWith(11);
    expect(thumbs()).toBe(9);
    expect(more().textContent).toBe('+2');
  });

  it('非图片附件也占格子名额，不再单起文件行（0.9.18 N3：统一格子序列）', async () => {
    listAttachments.mockResolvedValue({
      ok: true,
      items: [
        ...imageItems(10),
        { id: 'doc1', name: 'plan.pdf', mime: 'application/pdf', bytes: 1024 },
      ],
      totalBytes: 20480,
    });
    await modal.openView(SINGLE);
    await flushView();

    expect(thumbs()).toBe(9);
    expect(document.querySelector('.view__attach-thumb--more').textContent).toBe('+2');
    expect(document.querySelectorAll('.view__attach-file')).toHaveLength(0);
  });
});

describe('0.9.14 §P14 回归判据（源码级）', () => {
  const between = (a, b) => modalSrc.slice(modalSrc.indexOf(a), modalSrc.indexOf(b));

  it('编辑保存后的 refreshView 仍重算锚点：这条是「不跳」的对照', () => {
    const block = between('function refreshView(', 'function onViewKeydown(');
    expect(block).toContain('anchorTop()');
  });

  it('附件填充不使用 setTimeout / MutationObserver 兜底', () => {
    const block = between('function buildViewAttachmentSection(', 'function renderViewAttachments(');
    // 注释里会写「不用 setTimeout / MutationObserver」，先剥注释再判代码。
    const code = block.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    expect(code).not.toMatch(/\bsetTimeout\s*\(/);
    expect(code).not.toMatch(/MutationObserver/);
  });

  it('anchorTop 仍保留「测量后恢复 body.scrollTop」', () => {
    const block = between('function anchorTop(', 'function onViewportResize(');
    expect(block).toContain('scrollTop');
  });
});
