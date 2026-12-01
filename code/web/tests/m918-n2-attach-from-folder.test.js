/**
 * 0.9.18 N2（口径 §2 N2）：编辑器「添加 NAS 文件」打开多选层，确认后按路径
 * 由服务端复制成普通附件（复制不移动）。本套锁接线：
 *   - NAS 入口点开 `openFolderBrowser({mode:'files'})`，不再走「绑定文件夹」；
 *   - 确认后调 `copyAttachmentsFromFolder(cal, key, paths)`，再重载列表并提示；
 *   - 复制中两个入口禁用、行内提示「正在从 NAS 复制 n 个文件…」；
 *   - 失败只提示，不多拉一次列表，入口恢复可用；
 *   - 未保存的新事件两个入口都禁用（复制要挂在已存在的日程上）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const api = vi.hoisted(() => ({
  listAttachments: vi.fn(),
  copyAttachmentsFromFolder: vi.fn(),
  uploadAttachment: vi.fn(async () => ({ ok: true })),
  deleteAttachment: vi.fn(async () => ({ ok: true })),
  getInstanceAttachmentSettings: vi.fn(async () => ({ ok: true, values: {} })),
  attachmentUrl: (id) => `/api/v1/attachments/${id}`,
}));
const browser = vi.hoisted(() => ({ openFolderBrowser: vi.fn() }));
const ui = vi.hoisted(() => ({ toast: vi.fn() }));

vi.mock('../src/js/api-client.js', () => api);
vi.mock('../src/js/folder-browser.js', () => browser);
vi.mock('../src/js/toast.js', () => ui);
vi.mock('../src/js/attachment-viewer.js', () => ({ openAttachmentViewer: vi.fn() }));
vi.mock('../src/js/proposals-panel.js', () => ({ confirmAction: vi.fn() }));

import { createEventModal } from '../src/js/modal.js';
import { DEFAULT_SETTINGS } from '../src/js/store.js';
import { toast } from '../src/js/toast.js';

const START = new Date(2026, 10, 24, 9, 0, 0, 0).getTime();
const END = START + 60 * 60 * 1000;

const SINGLE = {
  id: 'ev1',
  calendarId: 'cal1',
  title: '从 NAS 选文件',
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
    updateOccurrence: async () => ({}),
  };
}

const $ = (sel) => document.querySelector(`.modal-scrim ${sel}`);
const flush = () => new Promise((resolve) => setTimeout(resolve, 30));

describe('0.9.18 N2 编辑器「添加 NAS 文件」接线', () => {
  let modal;

  beforeEach(() => {
    vi.clearAllMocks();
    api.listAttachments.mockResolvedValue({ ok: true, items: [], totalBytes: 0, storage: 'app' });
    api.copyAttachmentsFromFolder.mockResolvedValue({ ok: true, items: [], copied: 1 });
    modal = createEventModal({ store: makeStore() });
  });

  afterEach(() => {
    modal.close();
    document.body.innerHTML = '';
  });

  it('已保存事件：NAS 入口打开 files 模式多选层，不再切到绑定文件夹', async () => {
    modal.openEdit(SINGLE);
    await flush();

    $('.attach-nas').click();
    await flush();

    expect(browser.openFolderBrowser).toHaveBeenCalledTimes(1);
    const opts = browser.openFolderBrowser.mock.calls[0][0];
    expect(opts.mode).toBe('files');
    expect(typeof opts.onPickFiles).toBe('function');
    // 旧行为（切到 B 态绑定面板）不再发生。
    expect($('.attach__pane--folder').hidden).toBe(true);
    expect($('.attachment-mode [data-mode="folder"]').getAttribute('aria-checked')).toBe('false');
  });

  it('确认后按路径复制、重载列表并提示已添加', async () => {
    modal.openEdit(SINGLE);
    await flush();
    $('.attach-nas').click();
    await flush();

    const opts = browser.openFolderBrowser.mock.calls[0][0];
    const paths = ['/vol1/1000/合同.pdf', '/vol1/1000/照片/a.png'];
    await opts.onPickFiles(paths);
    await flush();

    expect(api.copyAttachmentsFromFolder).toHaveBeenCalledWith('cal1', 'ev1', paths);
    expect(api.listAttachments).toHaveBeenCalledTimes(2); // 打开时一次 + 复制后重载一次
    expect(toast).toHaveBeenCalled();
    expect($('.attach-nas').disabled).toBe(false);
    expect($('.attach__add').disabled).toBe(false);
  });

  it('复制中：两个入口禁用、行内提示正在复制的文件数', async () => {
    let finish;
    api.copyAttachmentsFromFolder.mockImplementation(
      () => new Promise((resolve) => {
        finish = resolve;
      }),
    );
    modal.openEdit(SINGLE);
    await flush();
    $('.attach-nas').click();
    await flush();

    const opts = browser.openFolderBrowser.mock.calls[0][0];
    const pending = opts.onPickFiles(['/vol1/1000/合同.pdf']);
    await flush();

    expect($('.attach-nas').disabled).toBe(true);
    expect($('.attach__add').disabled).toBe(true);
    expect($('.attach__input').disabled).toBe(true);
    expect($('.attach__hint').textContent).toContain('正在从 NAS 复制 1 个文件');

    finish({ ok: true, items: [], copied: 1 });
    await pending;
    await flush();

    expect($('.attach-nas').disabled).toBe(false);
    expect($('.attach__hint').textContent).not.toContain('正在从 NAS 复制');
  });

  it('失败：提示错误、不多拉列表、入口恢复可用', async () => {
    api.copyAttachmentsFromFolder.mockRejectedValue(
      Object.assign(new Error('已有应用内附件，不能同时绑定文件夹'), { code: 'folder_attachment_conflict', status: 422 }),
    );
    modal.openEdit(SINGLE);
    await flush();
    $('.attach-nas').click();
    await flush();

    const opts = browser.openFolderBrowser.mock.calls[0][0];
    await opts.onPickFiles(['/vol1/1000/合同.pdf']);
    await flush();

    expect(toast).toHaveBeenCalledWith('已有应用内附件，不能同时绑定文件夹', { variant: 'danger' });
    expect(api.listAttachments).toHaveBeenCalledTimes(1);
    expect($('.attach-nas').disabled).toBe(false);
  });

  it('未保存的新事件：两个入口都禁用（复制必须挂到已存在的日程）', async () => {
    modal.openNew(START);
    await flush();

    const buttons = [...document.querySelectorAll('.modal-scrim .attach-action-btn')];
    expect(buttons).toHaveLength(2);
    expect(buttons[0].disabled).toBe(true);
    expect(buttons[1].disabled).toBe(true);
    expect($('.attach__hint').textContent).toBeTruthy();
  });
});
