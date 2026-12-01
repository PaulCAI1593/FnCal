/**
 * 0.9.9 §P5 界面实测三处缺陷（验证记录 0.9.8-界面验证-记录.md §二 A/B/C）：
 *   P5-1 附件额度按实例限额显示，不写死 100 MB；单文件提示读同一来源。
 *   P5-2 图标走 `html:`，不得把 `icon()` 的 HTML 字符串当文本塞进按钮。
 *   P5-3 一次动作只出一条气泡；消息与「撤销」是两个元素（验证脚本的
 *        `[class*="toast"]` 会同时命中容器/气泡/文字，属测量口径问题）。
 *   P5-4 农历越界提示是行内 `role="status"`，不是气泡。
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
import { listAttachments, getInstanceAttachmentSettings } from '../src/js/api-client.js';

const MB = 1024 * 1024;
const START = new Date(2026, 10, 20, 9, 0, 0, 0).getTime();
const END = START + 60 * 60 * 1000;

const SINGLE = {
  id: 'ev1',
  calendarId: 'cal1',
  title: '附件示例',
  start: START,
  end: END,
  color: 'blue',
  reminders: [],
};

const TASK = {
  id: 'tk1',
  calendarId: 'cal1',
  isTask: true,
  title: '任务示例',
  start: START,
  due: END,
  done: false,
  color: 'blue',
  reminders: [],
};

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

function settingsValues(over = {}) {
  return {
    ok: true,
    values: {
      attachmentEventLimitMB: 40,
      attachmentFileLimitEnabled: true,
      attachmentFileLimitMB: 20,
      ...over,
    },
  };
}

const $ = (sel) => document.querySelector('.modal-scrim ' + sel);
const flush = async () => {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

describe('0.9.9 §P5-1 附件额度读实例限额', () => {
  let modal;

  beforeEach(() => {
    vi.clearAllMocks();
    listAttachments.mockResolvedValue({ ok: true, items: [], totalBytes: 0 });
    getInstanceAttachmentSettings.mockResolvedValue(settingsValues());
    modal = createEventModal({ store: makeStore() });
  });

  afterEach(() => {
    modal.close();
    document.body.innerHTML = '';
  });

  it('实例限额 40 MB / 单文件 1 MB：额度 40.0 MB、提示 1.0 MB', async () => {
    getInstanceAttachmentSettings.mockResolvedValue(
      settingsValues({ attachmentEventLimitMB: 40, attachmentFileLimitMB: 1 }),
    );
    modal.openEdit(SINGLE);
    await flush();

    expect(getInstanceAttachmentSettings).toHaveBeenCalled();
    expect($('.attach__quota').textContent).toContain('40.0 MB');
    expect($('.attach__quota').textContent).not.toContain('100.0 MB');
    expect($('.attach__hint').textContent).toContain('1.0 MB');
  });

  it('实例限额 1 MB：额度显示 1.0 MB', async () => {
    getInstanceAttachmentSettings.mockResolvedValue(
      settingsValues({ attachmentEventLimitMB: 1, attachmentFileLimitMB: 1 }),
    );
    modal.openEdit(SINGLE);
    await flush();

    expect($('.attach__quota').textContent).toContain('1.0 MB');
  });

  it('NAS 附件库分支回包的 limits 优先于实例设置', async () => {
    listAttachments.mockResolvedValue({
      ok: true,
      items: [],
      totalBytes: 0,
      limits: { maxEventBytes: 10 * MB, maxFileBytes: 5 * MB },
    });
    modal.openEdit(SINGLE);
    await flush();

    expect($('.attach__quota').textContent).toContain('10.0 MB');
    expect($('.attach__hint').textContent).toContain('5.0 MB');
  });

  it('两处都读不到：额度显示「—」、单文件提示不写大小（0.9.34 R63）', async () => {
    getInstanceAttachmentSettings.mockResolvedValue(null);
    modal.openEdit(SINGLE);
    await flush();

    // 0.9.34 R63：删掉 40 MB / 20 MB 兜底；取不到服务端值就不显示数字。
    expect($('.attach__quota').textContent).toContain('—');
    expect($('.attach__quota').textContent).not.toContain('40.0 MB');
    expect($('.attach__quota').textContent).not.toContain('100.0 MB');
    expect($('.attach__hint').textContent).not.toContain('20.0 MB');
    expect($('.attach__hint').textContent).not.toContain('MB');
  });

  it('关掉单文件上限：单文件按每条上限理解，不显示 0', async () => {
    getInstanceAttachmentSettings.mockResolvedValue(
      settingsValues({ attachmentEventLimitMB: 40, attachmentFileLimitEnabled: false }),
    );
    modal.openEdit(SINGLE);
    await flush();

    expect($('.attach__quota').textContent).toContain('40.0 MB');
    expect($('.attach__hint').textContent).toContain('40.0 MB');
    expect($('.attach__hint').textContent).not.toContain('0 B');
  });
});

describe('0.9.9 §P5-2 图标不进文本节点', () => {
  let modal;

  beforeEach(() => {
    vi.clearAllMocks();
    getInstanceAttachmentSettings.mockResolvedValue(settingsValues());
    listAttachments.mockResolvedValue({
      ok: true,
      items: [{ id: 'a1', name: 'notes.txt', mime: 'text/plain', bytes: 1024 }],
      totalBytes: 1024,
    });
    modal = createEventModal({ store: makeStore() });
  });

  afterEach(() => {
    modal.close();
    document.body.innerHTML = '';
  });

  it('「添加设备文件」按钮显示文案而不是 icon() 源码，且含 SVG（0.9.17 U1 改口径）', async () => {
    modal.openEdit(SINGLE);
    await flush();

    const add = $('.attach__add');
    expect(add.textContent).toBe('添加设备文件');
    expect(add.textContent).not.toContain('<span');
    expect(add.textContent).not.toContain('<svg');
    expect(add.querySelector('svg')).toBeTruthy();
  });

  it('删除附件按钮只有图标没有文字，且含 SVG', async () => {
    modal.openEdit(SINGLE);
    await flush();

    const remove = $('.attach__remove');
    expect(remove.textContent).toBe('');
    expect(remove.textContent).not.toContain('<span');
    expect(remove.querySelector('svg')).toBeTruthy();
  });
});

describe('0.9.9 §P5-3 一次动作一条气泡', () => {
  let modal;
  let store;

  beforeEach(() => {
    vi.clearAllMocks();
    listAttachments.mockResolvedValue({ ok: true, items: [], totalBytes: 0 });
    getInstanceAttachmentSettings.mockResolvedValue(settingsValues());
    store = makeStore();
    modal = createEventModal({ store });
  });

  afterEach(() => {
    modal.close();
    document.body.innerHTML = '';
  });

  it('删除事件：只有 1 条气泡，文案与「撤销」分开', async () => {
    modal.openEdit(SINGLE);
    await flush();

    $('.btn--danger-outline').dispatchEvent(new Event('click', { bubbles: true }));
    await flush();

    const toasts = document.querySelectorAll('.toast');
    expect(toasts).toHaveLength(1);
    expect(toasts[0].querySelector('.toast__msg').textContent).toBe('事件已删除');
    expect(toasts[0].querySelector('.toast__action').textContent).toBe('撤销');
    // 容器 textContent 才是「事件已删除撤销」；这不算拼接成一条文案。
    expect(toasts[0].textContent).toBe('事件已删除撤销');
  });

  it('删除任务：只有 1 条气泡', async () => {
    modal.openEdit(TASK);
    await flush();

    $('.btn--danger-outline').dispatchEvent(new Event('click', { bubbles: true }));
    await flush();

    const toasts = document.querySelectorAll('.toast');
    expect(toasts).toHaveLength(1);
    expect(toasts[0].querySelector('.toast__msg').textContent).toBe('任务已删除');
  });
});

describe('0.9.9 §P5-4 农历越界是行内说明，不是气泡', () => {
  let modal;

  beforeEach(() => {
    vi.clearAllMocks();
    listAttachments.mockResolvedValue({ ok: true, items: [], totalBytes: 0 });
    getInstanceAttachmentSettings.mockResolvedValue(settingsValues());
    modal = createEventModal({ store: makeStore() });
  });

  afterEach(() => {
    modal.close();
    document.body.innerHTML = '';
  });

  it('越界日期只出现 1 个 role=status 行内节点，且不产生气泡', async () => {
    const farOut = new Date(2200, 0, 1, 9, 0, 0, 0).getTime();
    modal.openNew(farOut);
    await flush();

    const statuses = document.querySelectorAll('.modal-scrim [role="status"]');
    const lunar = Array.from(statuses).filter((n) => (n.textContent || '').includes('农历范围'));
    expect(lunar).toHaveLength(1);
    expect(lunar[0].className).toContain('cal-hint');
    expect(document.querySelectorAll('.toast')).toHaveLength(0);
  });
});
