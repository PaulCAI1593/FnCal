/**
 * 0.9.18 N1：绑定文件夹的提示看「是否读到」，不看 degraded。
 *
 * 真机（0.9.17）：目录能读，编辑器仍显示「未确认：读不到 fnOS 的权限结果」。
 * 根因：`boundFolderAccess.degraded` 只表示 ACL 写权限判不了；绑定文件夹是只读用途。
 * 口径：`ok === true && readable !== false` → 正常只读文案；否则失败文案。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const api = vi.hoisted(() => ({
  testFolder: vi.fn(),
}));

vi.mock('../src/js/api-client.js', () => ({
  listAttachments: vi.fn(async () => ({ ok: true, items: [], totalBytes: 0 })),
  uploadAttachment: vi.fn(async () => ({ ok: true })),
  deleteAttachment: vi.fn(async () => ({ ok: true })),
  getInstanceAttachmentSettings: vi.fn(async () => ({ ok: true, values: {} })),
  getAttachmentUsage: vi.fn(async () => ({ ok: true, usedBytes: 0, quotaBytes: 0 })),
  attachmentUrl: (id) => `/api/v1/attachments/${id}`,
  testFolder: api.testFolder,
}));
vi.mock('../src/js/folder-browser.js', () => ({ openFolderBrowser: vi.fn() }));
vi.mock('../src/js/attachment-viewer.js', () => ({ openAttachmentViewer: vi.fn() }));
vi.mock('../src/js/proposals-panel.js', () => ({ confirmAction: vi.fn() }));
vi.mock('../src/js/toast.js', () => ({ toast: vi.fn() }));

import { createEventModal } from '../src/js/modal.js';
import { DEFAULT_SETTINGS } from '../src/js/store.js';
import { openFolderBrowser } from '../src/js/folder-browser.js';

const START = new Date(2026, 10, 20, 9, 0, 0, 0).getTime();
const END = START + 60 * 60 * 1000;
const SINGLE = { id: 'ev1', calendarId: 'cal1', title: 'N1 示例', start: START, end: END, color: 'blue', reminders: [] };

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

const $ = (sel) => document.querySelector('.modal-scrim ' + sel);
const $$ = (sel) => Array.from(document.querySelectorAll('.modal-scrim ' + sel));
const fire = (node, type) => node.dispatchEvent(new Event(type, { bubbles: true }));
const flush = async () => {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

function pickFolder(pathText) {
  const seg = $$('.attachment-mode button').find((b) => b.dataset.mode === 'folder');
  fire(seg, 'click');
  const pick = $$('.folder-field__row button')[0];
  fire(pick, 'click');
  const opts = openFolderBrowser.mock.calls.at(-1)[0];
  opts.onPick(pathText);
}

describe('0.9.18 N1 绑定文件夹提示判定', () => {
  let modal;

  beforeEach(() => {
    vi.clearAllMocks();
    document.body.innerHTML = '';
    modal = createEventModal({ store: makeStore() });
  });

  afterEach(() => {
    modal.close();
    document.body.innerHTML = '';
  });

  it('可读但 degraded（写权限判不了）：显示正常只读，不出现「未确认」', async () => {
    api.testFolder.mockResolvedValue({ ok: true, readable: true, writable: false, degraded: true });
    modal.openEdit(SINGLE);
    await flush();
    pickFolder('/vol1/1000/Docker/FnCal/今天');
    await flush();

    const hint = $('.folder-field__hint') || document.querySelector('.modal-scrim .folder-field__hint');
    expect(hint).toBeTruthy();
    expect(hint.textContent).toContain('只读');
    expect(hint.textContent).not.toContain('未确认');
    expect(hint.textContent).not.toContain('读不到');
  });

  it('服务端明确 readable=false：显示读不到（失败文案）', async () => {
    api.testFolder.mockResolvedValue({ ok: true, readable: false, writable: false, degraded: true });
    modal.openEdit(SINGLE);
    await flush();
    pickFolder('/vol1/secret');
    await flush();

    const hint = $('.folder-field__hint');
    expect(hint.textContent).toContain('读不到这个文件夹');
  });

  it('ok=false：同样走失败文案', async () => {
    api.testFolder.mockResolvedValue({ ok: false, readable: null });
    modal.openEdit(SINGLE);
    await flush();
    pickFolder('/vol1/nope');
    await flush();

    expect($('.folder-field__hint').textContent).toContain('读不到这个文件夹');
  });

  it('请求异常：走失败文案，不显示「未确认」', async () => {
    api.testFolder.mockRejectedValue(new Error('network'));
    modal.openEdit(SINGLE);
    await flush();
    pickFolder('/vol1/x');
    await flush();

    const hint = $('.folder-field__hint');
    expect(hint.textContent).toContain('读不到这个文件夹');
    expect(hint.textContent).not.toContain('未确认');
  });
});
