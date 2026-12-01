/**
 * 0.9.34 R63（B 级）：详情卡/编辑器附件额度不显示假数字
 *
 * 断言依据：`product/0.9.34-批次口径.md` §二·R63
 *  - 取不到服务端限额值时额度行改为「—」，不得回落 40 MB / 20 MB；
 *  - 总量开关关掉时仍显示「不限」（语义，不是兜底）；
 *  - 取到真值后才显示数字。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../src/js/api-client.js', () => ({
  listAttachments: vi.fn(async () => ({ ok: true, items: [], totalBytes: 0 })),
  uploadAttachment: vi.fn(async () => ({ ok: true })),
  deleteAttachment: vi.fn(async () => ({ ok: true })),
  getAttachmentUsage: vi.fn(async () => ({ usage: {} })),
  getInstanceAttachmentSettings: vi.fn(async () => ({ ok: true, values: {} })),
  attachmentUrl: (id) => `/api/v1/attachments/${id}`,
}));
vi.mock('../src/js/attachment-viewer.js', () => ({ openAttachmentViewer: vi.fn() }));
vi.mock('../src/js/proposals-panel.js', () => ({ confirmAction: vi.fn() }));
vi.mock('../src/js/toast.js', () => ({ toast: vi.fn() }));

import { createEventModal } from '../src/js/modal.js';
import { DEFAULT_SETTINGS } from '../src/js/store.js';
import { getInstanceAttachmentSettings } from '../src/js/api-client.js';

const START = new Date(2026, 10, 26, 9, 0, 0, 0).getTime();
const END = START + 60 * 60 * 1000;

function makeStore() {
  return {
    getSettings: () => ({ ...DEFAULT_SETTINGS }),
    getEvent: () => null,
    getTask: () => null,
    saveEvent: async (e) => e,
    saveTask: async (t) => t,
    deleteEvent: async () => {},
    deleteTask: async () => {},
    applyOutOfOffice: async () => ({ declined: [], undo() {} }),
    updateOccurrence: vi.fn(async () => ({})),
  };
}

const $ = (sel) => document.querySelector('.modal-scrim ' + sel);
const flush = async () => {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

describe('0.9.34 R63 附件额度不显示假数字', () => {
  let modal;

  beforeEach(() => {
    vi.clearAllMocks();
    modal = createEventModal({ store: makeStore() });
  });

  afterEach(() => {
    modal.close();
    document.body.innerHTML = '';
  });

  it('R63-1 实例设置请求失败：额度行显示「—」，不出现 40 MB / 20 MB', async () => {
    getInstanceAttachmentSettings.mockRejectedValue(new Error('boom'));
    modal.openNew({ calendarId: 'cal1', start: START, end: END });
    await flush();

    const text = $('.attach__quota').textContent;
    expect(text).toContain('—');
    expect(text).toContain('已用');
    expect(text).not.toContain('40.0 MB');
    expect(text).not.toContain('20.0 MB');
  });

  it('R63-2 实例设置回包为空：同样显示「—」', async () => {
    getInstanceAttachmentSettings.mockResolvedValue({ ok: true, values: {} });
    modal.openNew({ calendarId: 'cal1', start: START, end: END });
    await flush();

    expect($('.attach__quota').textContent).toContain('—');
    expect($('.attach__quota').textContent).not.toContain('40.0 MB');
  });

  it('R63-3 真值 40 MB：额度行显示 40.0 MB（不是占位符）', async () => {
    getInstanceAttachmentSettings.mockResolvedValue({
      ok: true,
      values: { attachmentEventLimitMB: 40, attachmentFileLimitEnabled: true, attachmentFileLimitMB: 20 },
    });
    modal.openNew({ calendarId: 'cal1', start: START, end: END });
    await flush();

    expect($('.attach__quota').textContent).toContain('40.0 MB');
    expect($('.attach__quota').textContent).not.toContain('—');
  });

  it('R63-4 总量开关关掉：仍显示「不限」，不是「—」', async () => {
    getInstanceAttachmentSettings.mockResolvedValue({
      ok: true,
      values: { attachmentEventLimitEnabled: false, attachmentFileLimitEnabled: true, attachmentFileLimitMB: 20 },
    });
    modal.openNew({ calendarId: 'cal1', start: START, end: END });
    await flush();

    expect($('.attach__quota').textContent).toContain('不限');
    expect($('.attach__quota').textContent).not.toContain('—');
  });

  it('R63-5 已用字节数照常显示（占位只替换总数）', async () => {
    getInstanceAttachmentSettings.mockRejectedValue(new Error('boom'));
    modal.openNew({ calendarId: 'cal1', start: START, end: END });
    await flush();

    expect($('.attach__quota').textContent).toBe('已用 0 B / —');
  });

  it('R63-6 源码不再保留 40 MB / 20 MB 兜底常量', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const src = fs.readFileSync(path.join(process.cwd(), 'src/js/modal.js'), 'utf8');
    expect(src).not.toContain('ATTACH_DEFAULT_TOTAL_BYTES');
    expect(src).not.toContain('ATTACH_DEFAULT_FILE_BYTES');
  });
});
