/**
 * 0.9.13（任务 A·D）：编辑器字段顺序。
 *
 * 用户 2026-11-23 第②条：「附件」与「文件夹」移到最末（颜色字段之后），附件在前、
 * 文件夹在后。这里只断言顺序，行为（新事件附件禁用、系列只提示）仍由
 * attachment-0900.test.js 覆盖。
 *
 * 0.9.16 B7 改动（派单 m01229；口径「B7 设计裁定」）：文件夹不再是独立字段，与附件
 * 合并为同一个「附件」块（分段滑块「添加文件 | 绑定文件夹」）。原三条断言改写为
 * 合并后的结构：末位只剩「颜色 → 附件」；文件夹行与附件列表同属该 .field，且
 * 文件夹面板（B 态）在文件面板（A 态）之后。用例保留，未减少。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../src/js/api-client.js', () => ({
  listAttachments: vi.fn(async () => ({ ok: true, items: [], totalBytes: 0 })),
  uploadAttachment: vi.fn(async () => ({ ok: true, deferred: true })),
  deleteAttachment: vi.fn(async () => ({ ok: true })),
  getInstanceAttachmentSettings: vi.fn(async () => ({ ok: true, values: {} })),
  attachmentUrl: (id) => `/api/v1/attachments/${id}`,
}));
vi.mock('../src/js/attachment-viewer.js', () => ({ openAttachmentViewer: vi.fn() }));
vi.mock('../src/js/proposals-panel.js', () => ({ confirmAction: vi.fn() }));
vi.mock('../src/js/toast.js', () => ({ toast: vi.fn() }));

import { createEventModal } from '../src/js/modal.js';
import { DEFAULT_SETTINGS } from '../src/js/store.js';

const START = new Date(2026, 10, 23, 9, 0, 0, 0).getTime();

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

const labels = () =>
  Array.from(document.querySelectorAll('.modal-scrim .modal__body .field > .field__label')).map(
    (node) => node.textContent,
  );

describe('0.9.13 编辑器字段顺序', () => {
  let modal;

  beforeEach(() => {
    modal = createEventModal({ store: makeStore() });
  });

  afterEach(() => {
    modal.close();
    document.body.innerHTML = '';
  });

  it('末位两个字段依次是 颜色 → 附件（文件夹已并入附件块）', async () => {
    modal.openNew(START);
    await Promise.resolve();

    const all = labels();
    expect(all.slice(-2)).toEqual(['颜色', '附件']);
    expect(all).not.toContain('文件夹');
  });

  it('描述在颜色之前，附件块也不插在描述前面', async () => {
    modal.openNew(START);
    await Promise.resolve();

    const all = labels();
    const desc = all.indexOf('描述');
    const color = all.indexOf('颜色');
    const attach = all.indexOf('附件');
    expect(desc).toBeGreaterThanOrEqual(0);
    expect(desc).toBeLessThan(color);
    expect(color).toBeLessThan(attach);
  });

  it('文件夹行与附件同属一个字段，文件夹面板在文件面板之后', async () => {
    modal.openNew(START);
    await Promise.resolve();

    const body = document.querySelector('.modal-scrim .modal__body');
    const attachmentRow = body.querySelector('.attach__list').closest('.field');
    const folderRow = body.querySelector('.folder-field__row');
    expect(attachmentRow).toBeTruthy();
    expect(folderRow).toBeTruthy();
    // 合并后：文件夹行不再有自己的 .field，直接挂在附件块里
    expect(folderRow.closest('.field')).toBe(attachmentRow);
    // 文件面板（A 态）在文件夹面板（B 态）之前
    const filesPane = attachmentRow.querySelector('.attach__pane--files');
    const folderPane = attachmentRow.querySelector('.attach__pane--folder');
    expect(filesPane).toBeTruthy();
    expect(folderPane).toBeTruthy();
    expect(filesPane.compareDocumentPosition(folderPane) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('新事件附件仍禁用（顺序调整不影响既有行为）', async () => {
    modal.openNew(START);
    await Promise.resolve();

    expect(document.querySelector('.modal-scrim .attach__add').disabled).toBe(true);
  });
});
