/**
 * 0.9.16 B7（用户；规格 `design/0.9.16-B7-附件来源滑块-规格.md` §4）：
 * 附件来源滑块的互斥切换四条路径。
 *
 * 口径（`product/0.9.16-批次口径.md` §B7 设计裁定 3、后端裁定 5）：
 *   - 有应用内附件时点「绑定文件夹」→ 不切、提示、焦点到附件列表；
 *   - 删空后可以切；
 *   - 已绑定文件夹时点「添加文件」→ 不切、提示、焦点到「解除绑定」；
 *   - 点「解除绑定」后即可切回「添加文件」（裁定 4：清除即视为未绑定）。
 * 不自动删附件、不自动解绑、不弹二次确认。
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

const item = (patch = {}) => ({
  id: 'a1',
  name: 'shot.png',
  mime: 'image/png',
  bytes: 1024,
  ...patch,
});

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

// 30ms：打开编辑器时标题框由 requestAnimationFrame 聚焦（modal.js:3530），
// 等它落定再点滑块，否则测到的是打开时的焦点。
const flush = () => new Promise((resolve) => setTimeout(resolve, 30));
const $ = (sel) => document.querySelector(`.modal-scrim ${sel}`);

describe('0.9.16 B7 附件来源滑块：互斥切换', () => {
  let modal;

  beforeEach(() => {
    listAttachments.mockResolvedValue({ ok: true, items: [], totalBytes: 0 });
    modal = createEventModal({ store: makeStore() });
  });

  afterEach(() => {
    modal.close();
    document.body.innerHTML = '';
  });

  it('有应用内附件时点「绑定文件夹」：不切换、给提示、焦点到附件列表', async () => {
    listAttachments.mockResolvedValue({
      ok: true,
      items: [item()],
      totalBytes: 1024,
      storage: 'app',
    });
    modal.openEdit({ ...EVENT, folder: '' });
    await flush();

    expect($('.attachment-mode__btn--file') || $('.attachment-mode [aria-checked="true"]')).toBeTruthy();
    $('.attachment-mode button[data-mode="folder"]').click();
    await flush();

    // 仍在 A 态
    expect($('.attachment-mode [data-mode="files"]').getAttribute('aria-checked')).toBe('true');
    expect($('.attachment-mode [data-mode="folder"]').getAttribute('aria-checked')).toBe('false');
    // 提示与焦点
    expect($('.attachment-mode__error').hidden).toBe(false);
    expect($('.attachment-mode__error').textContent).toBe('先删除已有附件，再绑定文件夹');
    // 修订版规格 §5：焦点送到需要先清理的地方——首个移除按钮（无条目时退回列表本体）。
    expect(document.activeElement).toBe($('.attach__remove') || $('.attach__list'));
    // 没有偷偷删附件
    expect($('.attach__list').querySelectorAll('.attach__item')).toHaveLength(1);
  });

  it('删空附件后可以切到「绑定文件夹」', async () => {
    listAttachments.mockResolvedValue({ ok: true, items: [], totalBytes: 0, storage: 'app' });
    modal.openEdit({ ...EVENT, folder: '' });
    await flush();

    $('.attachment-mode button[data-mode="folder"]').click();
    await flush();

    expect($('.attachment-mode [data-mode="folder"]').getAttribute('aria-checked')).toBe('true');
    expect($('.attachment-mode [data-mode="files"]').getAttribute('aria-checked')).toBe('false');
    expect($('.attachment-mode__error').hidden).toBe(true);
    expect($('.attach__pane--folder').hidden).toBe(false);
    expect($('.attach__pane--files').hidden).toBe(true);
    expect($('.folder-field__row')).toBeTruthy();
  });

  it('已绑定文件夹时点「添加文件」：不切换、给提示、焦点到「解除绑定」', async () => {
    listAttachments.mockResolvedValue({
      ok: true,
      items: [item({ id: 'f1', name: 'p.jpg', mime: 'image/jpeg', rel: '2026-11/p.jpg' })],
      totalBytes: 2048,
      storage: 'linked',
      folder: FOLDER,
      total: 1,
    });
    modal.openEdit(EVENT);
    await flush();

    // 打开时落在 B 态
    expect($('.attachment-mode [data-mode="folder"]').getAttribute('aria-checked')).toBe('true');

    $('.attachment-mode button[data-mode="files"]').click();
    await flush();

    expect($('.attachment-mode [data-mode="folder"]').getAttribute('aria-checked')).toBe('true');
    expect($('.attachment-mode [data-mode="files"]').getAttribute('aria-checked')).toBe('false');
    expect($('.attachment-mode__error').textContent).toBe('先解除文件夹绑定，再添加文件');
    // 0.9.17 U9 改口径：解除绑定移出路径行（.attach__unbind），焦点仍落在它上面。
    expect(document.activeElement).toBe($('.attach__unbind'));
    // 绑定没有被偷偷清掉
    expect($('.folder-field__row .input').value).toBe(FOLDER);
  });

  it('点「解除绑定」后可以切回「添加文件」', async () => {
    listAttachments.mockResolvedValue({
      ok: true,
      items: [],
      totalBytes: 0,
      storage: 'linked',
      folder: FOLDER,
      total: 0,
    });
    modal.openEdit(EVENT);
    await flush();

    // 0.9.17 U9 改口径：解除绑定不再在路径行里。
    $('.attach__unbind').click();
    await flush();
    expect($('.folder-field__row .input').value).toBe('');

    $('.attachment-mode button[data-mode="files"]').click();
    await flush();

    expect($('.attachment-mode [data-mode="files"]').getAttribute('aria-checked')).toBe('true');
    expect($('.attach__pane--files').hidden).toBe(false);
    expect($('.attach__pane--folder').hidden).toBe(true);
    expect($('.attachment-mode__error').hidden).toBe(true);
  });

  // 修订版规格（13,712 B / 125 行）§2/§97：控件本体只复用 `.segmented`，
  // 不得另起 `.attach-seg`；两按钮 `segmented__btn` + `attachment-mode__btn--*`；
  // 提示行是行内 `div[role=alert]`（§73），不是 `role=status`。
  it('结构：复用 .segmented、两按钮各半、提示是 role=alert', async () => {
    modal.openEdit({ ...EVENT, folder: '' });
    await flush();
    const seg = $('.attachment-mode');
    expect(seg).toBeTruthy();
    expect(seg.classList.contains('segmented')).toBe(true);
    expect(seg.getAttribute('role')).toBe('radiogroup');
    expect(seg.querySelectorAll('.segmented__btn.attachment-mode__btn--file')).toHaveLength(1);
    expect(seg.querySelectorAll('.segmented__btn.attachment-mode__btn--folder')).toHaveLength(1);
    expect($('.attach-seg')).toBeNull();
    const hint = $('.attachment-mode__error');
    expect(hint).toBeTruthy();
    expect(hint.getAttribute('role')).toBe('alert');
  });
});
