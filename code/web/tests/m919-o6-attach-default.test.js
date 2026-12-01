/**
 * 0.9.19 O6（口径 §O6）：新建事件 / 新建任务默认「添加文件」。
 *
 * 症状：编辑器复用一个模态实例，`attachMode` 是模块级变量。上一次打开的是
 * 绑定文件夹的日程时，打开新事件先跑 `loadAttachments()` → `renderAttachmentRow()`
 * 用的还是旧的 `folder`；随后 L3508 把 `attachMode` 改回 `files` 却没有重渲染，
 * 于是新建事件仍停在「绑定文件夹」。
 *
 * 口径：新建（事件/任务）默认 A 态（添加文件）；编辑已有绑定文件夹的记录仍 B 态；
 * 手动切到「绑定文件夹」后两段按钮保持可用（互斥规则不变）。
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

const START = new Date(2026, 10, 24, 9, 0, 0, 0).getTime();
const END = START + 60 * 60 * 1000;
const FOLDER = '/vol1/1000/照片/2026-11';

const EVENT = {
  id: 'ev1',
  calendarId: 'cal1',
  title: '带附件的日程',
  start: START,
  end: END,
  color: 'blue',
  reminders: [],
  folder: FOLDER,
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

const flush = () => new Promise((resolve) => setTimeout(resolve, 30));
const $ = (sel) => document.querySelector(`.modal-scrim ${sel}`);
const modeOf = () => ($('.attachment-mode [data-mode="files"]').getAttribute('aria-checked') === 'true' ? 'files' : 'folder');
const filesPane = () => $('.attach__pane--files');
const folderPane = () => $('.attach__pane--folder');

describe('0.9.19 O6 附件来源默认段', () => {
  let modal;

  beforeEach(() => {
    modal = createEventModal({ store: makeStore() });
  });

  afterEach(() => {
    modal.close();
    document.body.innerHTML = '';
  });

  it('O6-1 上一条是绑定文件夹：新建事件仍默认「添加文件」', async () => {
    modal.openEdit({ ...EVENT });
    await flush();
    expect(modeOf()).toBe('folder');
    modal.close();

    modal.openNew({});
    await flush();
    expect(modeOf()).toBe('files');
    expect(filesPane().hidden).toBe(false);
    expect(folderPane().hidden).toBe(true);
  });

  it('O6-2 上一条是绑定文件夹：新建任务仍默认「添加文件」', async () => {
    modal.openEdit({ ...EVENT });
    await flush();
    modal.close();

    modal.openNew({ mode: 'task' });
    await flush();
    expect(modeOf()).toBe('files');
    expect(folderPane().hidden).toBe(true);
  });

  it('O6-3 编辑已有绑定文件夹的记录：仍停在「绑定文件夹」', async () => {
    modal.openNew({});
    await flush();
    expect(modeOf()).toBe('files');
    modal.close();

    modal.openEdit({ ...EVENT });
    await flush();
    expect(modeOf()).toBe('folder');
    expect(folderPane().hidden).toBe(false);
  });

  it('O6-4 手动切到「绑定文件夹」后两个入口仍可用', async () => {
    modal.openNew({});
    await flush();
    $('.attachment-mode [data-mode="folder"]').click();
    await flush();
    expect(modeOf()).toBe('folder');
    expect($('.attachment-mode [data-mode="files"]').disabled).toBe(false);
    expect($('.attachment-mode [data-mode="folder"]').disabled).toBe(false);
    // 未绑定目录时回到 A 态也不被拦（互斥只拦「有附件切 folder」和「已绑定切 files」）。
    $('.attachment-mode [data-mode="files"]').click();
    await flush();
    expect(modeOf()).toBe('files');
  });
});
