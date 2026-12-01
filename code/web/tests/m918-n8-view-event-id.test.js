/**
 * 0.9.18 N8 → 0.9.24 R13：详情卡事件 id 行
 *
 * 规矩（0.9.24 R13 定稿）：id 只在**这个事件有附件时**显示在卡片头部；
 * 无附件不显示。插入点仍在附件回调里（`buildViewAttachmentSection` 的 `load`），
 * 插入后不调 `anchorTop()`——卡片顶边不动。
 *
 *   - 固定格式 `id：<事件id>`，取 `attachmentKeyOf(item)` 原值（不改写磁盘形态）；
 *   - 附件库/绑定文件夹都不追加保存路径（0.9.19 O3 起）；
 *   - 超长按现有样式省略，元素给 title 全文。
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

const START = new Date(2026, 10, 24, 9, 0, 0, 0).getTime();
const SINGLE = {
  id: 'ev1',
  calendarId: 'cal1',
  title: 'id 行',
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
    getEvent: () => null,
    getTask: () => null,
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const attachments = (extra = {}) => ({
  ok: true,
  items: [{ id: 'a1', name: 'p.png', mime: 'image/png', bytes: 1024 }],
  totalBytes: 1024,
  ...extra,
});
const idNode = () => document.querySelector('.view__storage-id');

let modal = null;

async function openWith(item, response) {
  listAttachments.mockResolvedValue(response);
  modal.openView(item);
  await flush();
}

beforeEach(() => {
  document.body.replaceChildren();
  modal = createEventModal({ store: makeStore() });
});

afterEach(() => {
  if (modal) modal.close();
  document.body.replaceChildren();
});

describe('0.9.18 N8：详情卡事件 id', () => {
  it('应用内：显示真实 id，不出现「应用内」', async () => {
    await openWith(SINGLE, attachments({ storage: 'app' }));
    expect(idNode().textContent).toBe('id：ev1');
    expect(idNode().textContent).not.toContain('应用内');
    expect(document.querySelector('.modal__head--with-id')).not.toBeNull();
  });

  it('附件库：只显示 id，不追加保存位置', async () => {
    await openWith(SINGLE, attachments({ storage: 'library', relDir: '2026-11-24/default' }));
    expect(idNode().textContent).toBe('id：ev1');
    expect(idNode().textContent).not.toContain('·');
  });

  it('绑定文件夹：只显示 id，不误标「应用内」', async () => {
    await openWith(SINGLE, attachments({ storage: 'linked', relDir: '' }));
    expect(idNode().textContent).toBe('id：ev1');
    expect(idNode().textContent).not.toContain('应用内');
  });

  it('系列某一次：id 用 `<uid>::<recurrenceId>` 原值，不改写', async () => {
    const once = { ...SINGLE, id: 'ev1::20261124T090000Z' };
    await openWith(once, attachments({}));
    expect(idNode().textContent).toBe('id：ev1::20261124T090000Z');
  });

  it('超长 id：元素带 title 全文（省略由现有样式负责）', async () => {
    const longId = `ev-${'x'.repeat(60)}::20261124T090000Z`;
    await openWith({ ...SINGLE, id: longId }, attachments({}));
    expect(idNode().getAttribute('title')).toBe(`id：${longId}`);
    expect(idNode().textContent).toBe(`id：${longId}`);
  });

  it('无附件：id 占位保留但不显示，head 不带 modal__head--with-id', async () => {
    await openWith(SINGLE, { ok: true, items: [], totalBytes: 0 });
    expect(document.querySelector('.view__attach-thumb')).toBeNull();
    // 0.9.31 R64：占位节点在挂载时就建好（空文本 + hidden），这里断言它没露出来。
    expect(idNode().hidden).toBe(true);
    expect(idNode().textContent).toBe('');
    expect(document.querySelector('.modal__head--with-id')).toBeNull();
  });
});
