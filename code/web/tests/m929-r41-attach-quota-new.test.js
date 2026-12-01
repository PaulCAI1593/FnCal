/**
 * 0.9.29 R41（用户 2026-11-26 报「设置里给的是 40 MB 的上限，这里还是 100 MB」）：
 * 新建日程时编辑器附件额度必须读实例限额（默认 40 MB），不得退回写死的 100 MB。
 *
 * 反证口径：
 *   - 新建（还没有 id）时 `attachmentKeyOf` 返回空串，`loadAttachments` 提前返回；
 *     修复前该分支把 `attachLimits` 置空，额度行于是显示默认 100.0 MB。
 *   - 任何拿不到实例限额的分支都不得显示 100.0 MB：应用内默认是 40 MB / 20 MB。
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

import { createEventModal } from '../src/js/modal.js';
import { DEFAULT_SETTINGS } from '../src/js/store.js';
import { getInstanceAttachmentSettings } from '../src/js/api-client.js';

const START = new Date(2026, 10, 26, 9, 0, 0, 0).getTime();
const END = START + 60 * 60 * 1000;

function makeStore(overrides = {}) {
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
    ...overrides,
  };
}

const $ = (sel) => document.querySelector('.modal-scrim ' + sel);
const flush = async () => {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

describe('0.9.29 R41 新建日程的附件额度读实例限额', () => {
  let modal;

  beforeEach(() => {
    vi.clearAllMocks();
    modal = createEventModal({ store: makeStore() });
  });

  afterEach(() => {
    modal.close();
    document.body.innerHTML = '';
  });

  it('实例限额 40 MB：新建日程额度显示 40.0 MB，不出现 100.0 MB', async () => {
    getInstanceAttachmentSettings.mockResolvedValue({
      ok: true,
      values: { attachmentEventLimitMB: 40, attachmentFileLimitEnabled: true, attachmentFileLimitMB: 20 },
    });
    modal.openNew({ calendarId: 'cal1', start: START, end: END });
    await flush();

    expect($('.attach__quota').textContent).toContain('40.0 MB');
    expect($('.attach__quota').textContent).not.toContain('100.0 MB');
  });

  it('实例限额改成 12 MB：新建日程额度跟着变 12.0 MB', async () => {
    getInstanceAttachmentSettings.mockResolvedValue({
      ok: true,
      values: { attachmentEventLimitMB: 12, attachmentFileLimitEnabled: true, attachmentFileLimitMB: 5 },
    });
    modal.openNew({ calendarId: 'cal1', start: START, end: END });
    await flush();

    expect($('.attach__quota').textContent).toContain('12.0 MB');
    // 新建日程还没保存，提示行是「先保存这条日程」，不显示单文件上限。
    expect($('.attach__hint').textContent).toContain('先保存这条日程');
  });

  it('实例设置请求失败：不显示假数字，改为「—」（0.9.34 R63 口径）', async () => {
    getInstanceAttachmentSettings.mockRejectedValue(new Error('boom'));
    modal.openNew({ calendarId: 'cal1', start: START, end: END });
    await flush();

    // 0.9.34 R63：取不到服务端限额时用「—」占位，不再回落写死的 40 MB / 20 MB。
    expect($('.attach__quota').textContent).toContain('—');
    expect($('.attach__quota').textContent).not.toContain('40.0 MB');
    expect($('.attach__quota').textContent).not.toContain('100.0 MB');
  });
});
