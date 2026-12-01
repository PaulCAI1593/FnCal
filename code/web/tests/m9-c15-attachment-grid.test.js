/**
 * 0.9.14 任务 C（规格 1）：绑定文件夹附件——递归同屏、来源行、子目录分组、多图网格。
 *
 * 口径（`design/0.9.13-编辑器附件区与预览-规格.md` §3–§5、§7 + `product/0.9.14-规格1四点裁定.md`）：
 *   - B 态（来自绑定文件夹）：首行 `来自文件夹：<末段> · <n> 个文件`，无添加入口、无删除按钮；
 *   - 图片 ≥10 张进网格（64×64），>12 张首屏 12 张 + 「显示全部 N 个」，点击一次展开；
 *   - 递归列出的文件按 `rel` 的父目录分组，组标题是相对路径、根组在前；
 *   - 非图片（视频 / PDF / 文本）排在网格之后，沿用 `.attach__item` 行；
 *   - 截断时提示「文件夹内容过多，仅显示前 {n} 个文件」；空目录提示「该文件夹下暂无文件」。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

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
import { openAttachmentViewer } from '../src/js/attachment-viewer.js';

const START = new Date(2026, 10, 20, 9, 0, 0, 0).getTime();
const END = START + 60 * 60 * 1000;

const EVENT = {
  id: 'ev1',
  calendarId: 'cal1',
  title: '递归附件',
  start: START,
  end: END,
  color: 'blue',
  reminders: [],
};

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

const $ = (sel) => document.querySelector('.modal-scrim ' + sel);
const $$ = (sel) => Array.from(document.querySelectorAll('.modal-scrim ' + sel));
const fire = (node, type) => node.dispatchEvent(new Event(type, { bubbles: true }));
const flush = async () => {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

function image(rel, over = {}) {
  const name = rel.split('/').pop();
  return {
    id: `lnk_${rel.replace(/[^\w]+/g, '_')}`,
    name,
    rel,
    parentRel: rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '',
    mime: 'image/png',
    bytes: 2048,
    storage: 'linked',
    kind: 'image',
    readOnly: true,
    url: `/api/v1/attachments/lnk_${rel.replace(/[^\w]+/g, '_')}`,
    ...over,
  };
}

function pdf(rel) {
  return image(rel, { mime: 'application/pdf', kind: 'pdf' });
}

function linked(items, extra = {}) {
  return {
    ok: true,
    items,
    storage: 'linked',
    managedBy: 'nas',
    readOnly: true,
    folder: '/vol1/1000/照片/11月',
    truncated: false,
    total: items.length,
    ...extra,
  };
}

/** 13 张图（根 2、照片 3、照片/11月 8）+ 1 PDF + 1 文本。 */
function manyImages() {
  const rows = [image('cover.png'), image('poster.png'), pdf('report.pdf'), image('raw.txt', { mime: 'text/plain', kind: 'text' })];
  for (let i = 1; i <= 3; i += 1) rows.push(image(`照片/p${i}.png`));
  for (let i = 1; i <= 8; i += 1) rows.push(image(`照片/11月/a${i}.png`));
  return rows;
}

describe('0.9.14 任务 C：绑定文件夹附件（网格 / 分组 / 来源行）', () => {
  let modal;

  beforeEach(() => {
    vi.clearAllMocks();
    modal = createEventModal({ store: makeStore() });
  });

  afterEach(() => {
    modal.close();
    document.body.innerHTML = '';
  });

  it('B 态：来源行给出文件夹末段与文件总数，且没有添加入口', async () => {
    listAttachments.mockResolvedValue(linked(manyImages()));
    modal.openEdit(EVENT);
    await flush();

    const from = $('.attach__from');
    expect(from).toBeTruthy();
    expect(from.textContent).toBe('来自文件夹：11月 · 15 个文件');
    expect(from.getAttribute('title')).toBe('/vol1/1000/照片/11月');
    // 0.9.17 U1 改口径：添加入口整行包在 .attach-actions 里，B 态整行隐藏。
    expect($('.attach-actions').hidden).toBe(true);
    expect($('.attach__usage')).toBeNull();
  });

  it('递归接口：第二次请求带 recursive 选项', async () => {
    listAttachments.mockResolvedValue(linked(manyImages()));
    modal.openEdit(EVENT);
    await flush();

    const calls = listAttachments.mock.calls;
    expect(calls[0]).toEqual(['cal1', 'ev1']);
    expect(calls.length).toBeGreaterThan(1);
    expect(calls[calls.length - 1]).toEqual(['cal1', 'ev1', '', { recursive: true }]);
  });

  it('图片 ≥10 张：网格首屏 12 张 + 「显示全部 13 个」，点击后 13 张', async () => {
    listAttachments.mockResolvedValue(linked(manyImages()));
    modal.openEdit(EVENT);
    await flush();

    const grid = $('.attach__grid');
    expect(grid).toBeTruthy();
    expect($$('.attach__grid .attach__thumb')).toHaveLength(12);
    const more = $('.attach__grid-more');
    expect(more).toBeTruthy();
    expect(more.textContent).toBe('显示全部 13 个');
    fire(more, 'click');
    await flush();
    expect($$('.attach__grid .attach__thumb')).toHaveLength(13);
    expect($('.attach__grid-more')).toBeNull();
  });

  it('非图片排在网格之后，沿用列表行；点缩略图按分组遍历序打开预览层', async () => {
    listAttachments.mockResolvedValue(linked(manyImages()));
    modal.openEdit(EVENT);
    await flush();

    const items = $$('.attach__item');
    expect(items.length).toBeGreaterThanOrEqual(2);
    expect(items.some((node) => node.textContent.includes('report.pdf'))).toBe(true);
    expect(items.some((node) => node.textContent.includes('raw.txt'))).toBe(true);

    fire($$('.attach__grid .attach__thumb')[0], 'click');
    expect(openAttachmentViewer).toHaveBeenCalledTimes(1);
    const arg = openAttachmentViewer.mock.calls[0][0];
    expect(arg.items).toHaveLength(15);
    expect(arg.index).toBe(0);
    // B 态只读：调用方显式传 readOnly，同时 API 条目也带 storage:'linked'，两路都认。
    expect(arg.readOnly).toBe(true);
  });

  it('子目录分组：根组在前，组标题是相对路径，空组不渲染', async () => {
    listAttachments.mockResolvedValue(linked(manyImages()));
    modal.openEdit(EVENT);
    await flush();

    const groups = $$('.attach__group').map((node) => node.textContent);
    expect(groups[0]).toBe('根目录');
    expect(groups).toContain('照片/');
    expect(groups).toContain('照片/11月/');
    expect(groups).not.toContain('照片/11月/空/');
  });

  it('截断：提示「文件夹内容过多，仅显示前 N 个文件」', async () => {
    const rows = manyImages();
    listAttachments.mockResolvedValue(linked(rows, { truncated: true, total: 601 }));
    modal.openEdit(EVENT);
    await flush();

    expect($('.attach__hint').textContent).toBe('文件夹内容过多，仅显示前 15 个文件');
  });

  it('空文件夹：提示「该文件夹下暂无文件」，不渲染网格', async () => {
    listAttachments.mockResolvedValue(linked([], { total: 0 }));
    modal.openEdit(EVENT);
    await flush();

    expect($('.attach__hint').textContent).toBe('该文件夹下暂无文件');
    expect($('.attach__grid')).toBeNull();
    expect($('.attach__from').textContent).toBe('来自文件夹：11月 · 0 个文件');
  });

  it('图片少于 10 张不进网格（仍走列表行）', async () => {
    const rows = Array.from({ length: 9 }, (_, i) => image(`s${i}.png`));
    listAttachments.mockResolvedValue(linked(rows));
    modal.openEdit(EVENT);
    await flush();

    expect($('.attach__grid')).toBeNull();
    expect($$('.attach__item')).toHaveLength(9);
  });

  it('网格预算用完的组不渲染空标题（空组不渲染）', async () => {
    const rows = Array.from({ length: 12 }, (_, i) => image(`根${i}.png`));
    rows.push(image('子/a.png'), image('子/b.png'));
    listAttachments.mockResolvedValue(linked(rows));
    modal.openEdit(EVENT);
    await flush();

    const groups = $$('.attach__group').map((node) => node.textContent);
    expect(groups).not.toContain('子/');
    expect($$('.attach__grid .attach__thumb')).toHaveLength(12);
  });

  it('A 态（应用内）打开预览层不传只读标记', async () => {
    listAttachments.mockResolvedValue({
      ok: true,
      items: [{ id: 'app1', name: 'local.png', mime: 'image/png', bytes: 10 }],
      totalBytes: 10,
    });
    modal.openEdit(EVENT);
    await flush();

    fire($('.attach__open'), 'click');
    const arg = openAttachmentViewer.mock.calls[0][0];
    expect(arg.readOnly).toBe(false);
  });
});
