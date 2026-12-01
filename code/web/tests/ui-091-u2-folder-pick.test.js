/**
 * 0.9.17 U2：编辑器「绑定文件夹」选完目录后停在 B 态。
 *
 * 现象（0.9.16 真机）：切「绑定文件夹」→ 选目录 → 确认后分段跳回「添加文件」，
 * 看起来像没绑上。根因是 `onPick` 没把 `attachMode` 置 `folder`。
 * 口径：选完目录停在 B 态、路径行可见；新建事件未保存时给一句「先保存这条日程」。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../src/js/api-client.js', () => ({
  listAttachments: vi.fn(async () => ({ ok: true, items: [], totalBytes: 0 })),
  uploadAttachment: vi.fn(async () => ({ ok: true })),
  deleteAttachment: vi.fn(async () => ({ ok: true })),
  getInstanceAttachmentSettings: vi.fn(async () => ({ ok: true, values: {} })),
  getAttachmentUsage: vi.fn(async () => ({ ok: true, usedBytes: 0, quotaBytes: 0 })),
  attachmentUrl: (id) => `/api/v1/attachments/${id}`,
  testFolder: vi.fn(async () => ({ ok: true, writable: true })),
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
const SINGLE = { id: 'ev1', calendarId: 'cal1', title: '文件夹示例', start: START, end: END, color: 'blue', reminders: [] };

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

function segButton(mode) {
  return $$('.attachment-mode button').find((b) => b.dataset.mode === mode);
}
function pickButton() {
  return $$('.folder-field__row button').find((b) => b.textContent === '选择文件夹' || b.textContent === '更换文件夹');
}

describe('0.9.17 U2：选完文件夹停在绑定态', () => {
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

  it('新建事件：选目录后停在「绑定文件夹」，路径可见并提示先保存', async () => {
    modal.openNew();
    fire(segButton('folder'), 'click');
    await flush();
    fire(pickButton(), 'click');
    const opts = openFolderBrowser.mock.calls.at(-1)[0];
    expect(opts.mode).toBe('pick');

    opts.onPick('/vol1/docs');
    await flush();

    expect(segButton('folder').getAttribute('aria-checked')).toBe('true');
    expect(segButton('files').getAttribute('aria-checked')).toBe('false');
    expect($('.attach__pane--folder').hidden).toBe(false);
    expect($('.attach__pane--files').hidden).toBe(true);
    const input = $('.input--folder');
    expect(input.value).toBe('/vol1/docs');
    const hint = $('.attachment-mode__error');
    expect(hint.hidden).toBe(false);
    expect(hint.textContent).toBe('先保存这条日程，文件夹绑定在保存后生效');
  });

  it('已保存事件：选目录后停在「绑定文件夹」，不再显示先保存提示', async () => {
    modal.openEdit({ ...SINGLE, folder: '' });
    await flush();
    fire(segButton('folder'), 'click');
    fire(pickButton(), 'click');
    const opts = openFolderBrowser.mock.calls.at(-1)[0];
    opts.onPick('/vol1/docs');
    await flush();

    expect(segButton('folder').getAttribute('aria-checked')).toBe('true');
    expect($('.input--folder').value).toBe('/vol1/docs');
    expect($('.attachment-mode__error').hidden).toBe(true);
    expect($('.attachment-mode__error').textContent).toBe('');
  });

  it('选目录再解除绑定：提示清掉，分段可切回「添加文件」', async () => {
    modal.openNew();
    fire(segButton('folder'), 'click');
    fire(pickButton(), 'click');
    openFolderBrowser.mock.calls.at(-1)[0].onPick('/vol1/docs');
    await flush();

    // 0.9.17 U9 改口径：解除绑定移出路径行。
    const clearBtn = $('.attach__unbind');
    fire(clearBtn, 'click');
    await flush();
    expect($('.input--folder').value).toBe('');
    expect($('.attachment-mode__error').hidden).toBe(true);

    fire(segButton('files'), 'click');
    await flush();
    expect(segButton('files').getAttribute('aria-checked')).toBe('true');
    expect($('.attach__pane--files').hidden).toBe(false);
  });
});
