/**
 * 0.9.18 N3：详情卡附件统一格子序列
 * 依据：`product/0.9.18-批次口径.md` §2 N3 节
 *
 *   - 全部附件同一条格子序列，顺序按 items 原顺序；图片格缩略图，非图片格类型图标 + 文件名；
 *   - 上限 10 格；超过时第 10 格「+X」，X = 总数 − 9；
 *   - 点任意格进预览层并定位该序号，序号按全部附件算；
 *   - 删除 `.view__attach-file` 渲染分支；
 *   - 390 宽一行 5 格（64 + 8 gap 自然换行，不做动态测量）。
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

const HERE = path.dirname(fileURLToPath(import.meta.url));
const cssSrc = readFileSync(path.join(HERE, '..', 'src/styles/calendar.css'), 'utf8');

const START = new Date(2026, 10, 20, 9, 0, 0, 0).getTime();
const SINGLE = {
  id: 'ev1',
  calendarId: 'cal1',
  title: '统一格子',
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
const image = (i) => ({ id: `img${i}`, name: `p${i}.png`, mime: 'image/png', bytes: 1024 });
const pdf = (i) => ({ id: `doc${i}`, name: `plan-${i}.pdf`, mime: 'application/pdf', bytes: 2048 });
const txt = (i) => ({ id: `txt${i}`, name: `note-${i}.txt`, mime: 'text/plain', bytes: 512 });

const cells = () => [...document.querySelectorAll('.view__attach-thumbs > *')];

let modal = null;

async function openWith(items) {
  listAttachments.mockResolvedValue({ ok: true, items, totalBytes: 2048 });
  modal.openView(SINGLE);
  await flush();
}

beforeEach(() => {
  document.body.replaceChildren();
  openAttachmentViewer.mockClear();
  modal = createEventModal({ store: makeStore() });
});

afterEach(() => {
  if (modal) modal.close();
  document.body.replaceChildren();
});

describe('0.9.18 N3：详情卡统一格子序列', () => {
  it('混合附件按原顺序进同一条格子序列：图片缩略图、非图片图标 + 文件名', async () => {
    await openWith([image(1), pdf(2), image(3)]);
    const list = cells();
    expect(list).toHaveLength(3);

    expect(list[0].querySelector('img')).toBeTruthy();
    expect(list[1].classList.contains('view__attach-thumb--file')).toBe(true);
    expect(list[1].querySelector('img')).toBeNull();
    expect(list[1].textContent).toContain('plan-2.pdf');
    expect(list[1].getAttribute('title')).toBe('plan-2.pdf');
    expect(list[2].querySelector('img')).toBeTruthy();
  });

  it('点非图片格：预览层按全部附件序号定位', async () => {
    await openWith([image(1), pdf(2), txt(3)]);
    cells()[1].dispatchEvent(new Event('click', { bubbles: true }));
    expect(openAttachmentViewer).toHaveBeenCalledTimes(1);
    const arg = openAttachmentViewer.mock.calls[0][0];
    expect(arg.items).toHaveLength(3);
    expect(arg.index).toBe(1);
    expect(arg.items[arg.index].id).toBe('doc2');
  });

  it('超过 10 条：前 9 格 + 第 10 格「+X」，X = 总数 − 9；点第 10 格从第 10 条打开', async () => {
    const items = Array.from({ length: 13 }, (_, i) => image(i + 1));
    await openWith(items);
    const list = cells();
    expect(list).toHaveLength(10);
    const more = document.querySelector('.view__attach-thumb--more');
    expect(more.textContent).toBe('+4');
    more.dispatchEvent(new Event('click', { bubbles: true }));
    const arg = openAttachmentViewer.mock.calls[0][0];
    expect(arg.index).toBe(9);
    expect(arg.items).toHaveLength(13);
  });

  it('非图片也占格子名额：11 条时第 10 格是 +2，不再另起文件行', async () => {
    const items = [...Array.from({ length: 10 }, (_, i) => image(i + 1)), pdf(11)];
    await openWith(items);
    expect(cells()).toHaveLength(10);
    expect(document.querySelector('.view__attach-thumb--more').textContent).toBe('+2');
    expect(document.querySelectorAll('.view__attach-file')).toHaveLength(0);
  });

  it('文件行分支已删除：DOM 无 .view__attach-file，CSS 也无该选择器', async () => {
    await openWith([image(1), pdf(2)]);
    expect(document.querySelectorAll('.view__attach-file')).toHaveLength(0);
    expect(cssSrc).not.toContain('.view__attach-file');
  });

  it('390 宽一行 5 格：格子固定 64px、条容器 flex-wrap，不做动态测量', () => {
    expect(cssSrc).toMatch(/\.view__attach-thumb \{[^}]*width: 64px;/);
    expect(cssSrc).toMatch(/\.view__attach-thumbs \{[^}]*flex-wrap: wrap;/);
  });
});
