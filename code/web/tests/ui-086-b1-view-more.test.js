/**
 * 0.9.16 B1：详情卡附件十个格子封顶，「+X」占第 10 格
 * 依据：design/0.9.16-设置控件与更新行-规格.md §1.2–§1.4（规格 §7-1 裁定）
 *
 *   - ≤10 张：全部显示，不出现「+X」
 *   - >10 张：前 9 张 + 第 10 格「+{总数−9}」（11 → +2、12 → +3、14 → +5）
 *   - 第 10 格是可聚焦的 button，与缩略图同一套格子规则，尺寸不另写
 *   - 点第 10 格：预览层从第 10 张图片打开，序号按全部附件计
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
import { openAttachmentViewer } from '../src/js/attachment-viewer.js';
import { t } from '../src/i18n/index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const cssSrc = readFileSync(path.join(HERE, '..', 'src/styles/calendar.css'), 'utf8');

const START = new Date(2026, 10, 20, 9, 0, 0, 0).getTime();
const SINGLE = {
  id: 'ev1',
  calendarId: 'cal1',
  title: '十格',
  start: START,
  end: START + 60 * 60 * 1000,
  color: 'blue',
  reminders: [],
};

function makeStore() {
  const settings = { ...DEFAULT_SETTINGS };
  const calendars = [
    { id: 'cal1', displayName: '我的日历', type: 'vevent', color: '#3272d9', davAccess: 'rw' },
  ];
  return {
    getSettings: () => ({ ...settings }),
    saveSettings: async (patch) => Object.assign(settings, patch),
    getCalendars: () => calendars.map((c) => ({ ...c })),
    getCalendar: (id) => calendars.find((c) => c.id === id) || null,
    isCalendarVisible: () => true,
    updateCalendar: vi.fn(async () => ({ ok: true })),
    refreshCalendars: async () => calendars.map((c) => ({ ...c })),
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const imageItem = (i) => ({ id: `img${i}`, name: `p${i}.png`, mime: 'image/png', bytes: 1024 });
const imageItems = (n) => Array.from({ length: n }, (_, i) => imageItem(i));

let modal = null;

async function openWith(n) {
  listAttachments.mockResolvedValue({ ok: true, items: imageItems(n), totalBytes: 2048 });
  modal.openView(SINGLE);
  await flush();
}

const cells = () => [...document.querySelectorAll('.view__attach-thumbs > *')];
const thumbs = () => document.querySelectorAll('.view__attach-thumb img').length;
const more = () => document.querySelector('.view__attach-thumb--more');

beforeEach(() => {
  document.body.replaceChildren();
  openAttachmentViewer.mockClear();
  modal = createEventModal({ store: makeStore() });
});

afterEach(() => {
  if (modal) modal.close();
  document.body.replaceChildren();
});

describe('0.9.16 B1：详情卡第 10 格 +X', () => {
  it('10 张：10 张图、无 +X（≤10 全部显示）', async () => {
    await openWith(10);
    expect(thumbs()).toBe(10);
    expect(cells()).toHaveLength(10);
    expect(more()).toBeNull();
  });

  it('11 张：9 张图 + 第 10 格「+2」，格数恒为 10', async () => {
    await openWith(11);
    expect(thumbs()).toBe(9);
    expect(cells()).toHaveLength(10);
    expect(more().textContent).toBe('+2');
    expect(more().getAttribute('aria-label')).toBe(t('view.attachmentMoreLabel', { n: 2 }));
    expect(more().getAttribute('title')).toBe(t('view.attachmentMoreLabel', { n: 2 }));
  });

  it('12 张 →「+3」、14 张 →「+5」', async () => {
    await openWith(12);
    expect(thumbs()).toBe(9);
    expect(more().textContent).toBe('+3');

    modal.close();
    document.body.replaceChildren();
    modal = createEventModal({ store: makeStore() });
    await openWith(14);
    expect(thumbs()).toBe(9);
    expect(more().textContent).toBe('+5');
  });

  it('1 / 5 / 6 张都不出现 +X', async () => {
    for (const n of [1, 5, 6]) {
      await openWith(n);
      expect(thumbs()).toBe(n);
      expect(more()).toBeNull();
      modal.close();
      document.body.replaceChildren();
      modal = createEventModal({ store: makeStore() });
    }
  });

  it('第 10 格是原生 button，复用缩略图格子类，CSS 不另写尺寸', async () => {
    await openWith(11);
    const node = more();
    expect(node.tagName).toBe('BUTTON');
    expect(node.classList.contains('view__attach-thumb')).toBe(true);
    expect(node.getAttribute('type')).toBe('button');
    // 缩略图格子尺寸只有一条规则；+X 只加文字态，不新增宽高规则。
    expect(cssSrc).toContain('.view__attach-thumb {');
    expect(cssSrc).not.toMatch(/\.view__attach-thumb--more\s*\{[^}]*\b(width|height)\s*:/);
    expect(cssSrc).not.toContain('.view__attach-more');
  });

  it('点第 10 格：从第 10 张图片打开预览层，序号按全部附件计', async () => {
    await openWith(11);
    more().dispatchEvent(new Event('click', { bubbles: true }));
    expect(openAttachmentViewer).toHaveBeenCalledTimes(1);
    const arg = openAttachmentViewer.mock.calls[0][0];
    expect(arg.items).toHaveLength(11);
    expect(arg.index).toBe(9);
    expect(arg.items[arg.index].id).toBe('img9');
  });

  it('+X 之后不再有文件行：非图片也占格位（0.9.18 N3：统一格子序列）', async () => {
    const items = [...imageItems(11), { id: 'doc1', name: 'plan.pdf', mime: 'application/pdf', bytes: 4096 }];
    listAttachments.mockResolvedValue({ ok: true, items, totalBytes: 8192 });
    modal.openView(SINGLE);
    await flush();
    expect(cells()).toHaveLength(10);
    expect(thumbs()).toBe(9);
    expect(more().textContent).toBe('+3');
    expect(document.querySelectorAll('.view__attach-file')).toHaveLength(0);
  });
});
