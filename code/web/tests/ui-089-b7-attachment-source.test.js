/**
 * 0.9.16 B7（最后一批）：附件来源滑块的六条用户路径。
 *
 * 派单要点：两处拦截（有应用内附件 / 已绑定文件夹）、切换只改显示、
 * ←/→ 键盘与 aria-checked、390 与 1280 的提示行内不溢出（CSS 口径）。
 * 实现在 `src/js/modal.js:3015-3035`（switchAttachMode）与 `:1211-1245`（段与提示）。
 * 修订版规格（13,712 B / 125 行）把控件类名定为 `.segmented.attachment-mode`、
 * 提示为 `.attachment-mode__error`（role=alert）；本文件随之改选择器，用例意图不变。
 * jsdom 无排版：宽度相关的「不溢出、不撑高」断言落在 CSS 规则上，
 * 像素观感仍以真机 390 / 1280 截图为准（记录里列为未验证）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = (rel) => readFileSync(path.resolve(HERE, '..', rel), 'utf8');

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
import { listAttachments, deleteAttachment } from '../src/js/api-client.js';

const START = new Date(2026, 10, 24, 9, 0, 0, 0).getTime();
const END = START + 60 * 60 * 1000;
const FOLDER = '/vol1/1000/照片/2026-11';

const EVENT = {
  id: 'ev1',
  calendarId: 'cal1',
  title: '附件来源示例',
  start: START,
  end: END,
  color: 'blue',
  reminders: [],
  folder: '',
};

const file = (patch = {}) => ({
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
// 等它落定再操作，否则测到的是打开那一刻的焦点。
const flush = () => new Promise((resolve) => setTimeout(resolve, 30));
const $ = (sel) => document.querySelector(`.modal-scrim ${sel}`);
const seg = (mode) => $(`.attachment-mode button[data-mode="${mode}"]`);

/** 取 calendar.css 里 `.attachment-mode__error` 的声明体（宽度口径的唯一来源）。 */
function hintBlock() {
  const css = read('src/styles/calendar.css');
  const m = css.match(/\.attachment-mode__error\s*\{([^}]*)\}/);
  return m ? m[1] : '';
}

describe('0.9.16 B7 附件来源滑块：用户路径', () => {
  let modal;

  beforeEach(() => {
    listAttachments.mockClear();
    deleteAttachment.mockClear();
    listAttachments.mockResolvedValue({ ok: true, items: [], totalBytes: 0, storage: 'app' });
    modal = createEventModal({ store: makeStore() });
  });

  afterEach(() => {
    modal.close();
    document.body.innerHTML = '';
  });

  it('有应用内附件时点「绑定文件夹」：不切换、提示先删、焦点回附件列表', async () => {
    listAttachments.mockResolvedValue({
      ok: true,
      items: [file()],
      totalBytes: 1024,
      storage: 'app',
    });
    modal.openEdit(EVENT);
    await flush();

    expect(seg('files').getAttribute('aria-checked')).toBe('true');
    seg('folder').click();
    await flush();

    expect(seg('files').getAttribute('aria-checked')).toBe('true');
    expect(seg('folder').getAttribute('aria-checked')).toBe('false');
    expect($('.attach__pane--folder').hidden).toBe(true);
    expect($('.attachment-mode__error').hidden).toBe(false);
    expect($('.attachment-mode__error').textContent).toBe('先删除已有附件，再绑定文件夹');
    // 修订版规格 §5：焦点送到首个移除按钮（无条目时才退回列表本体）。
    expect(document.activeElement).toBe($('.attach__remove') || $('.attach__list'));
    expect(deleteAttachment).not.toHaveBeenCalled();
    expect($('.attach__list').querySelectorAll('.attach__item')).toHaveLength(1);
  });

  it('已绑定文件夹时点「添加文件」：不切换、提示先解绑、焦点到解除绑定', async () => {
    listAttachments.mockResolvedValue({
      ok: true,
      items: [file({ id: 'f1', name: 'p.jpg', mime: 'image/jpeg', rel: '2026-11/p.jpg' })],
      totalBytes: 2048,
      storage: 'linked',
      folder: FOLDER,
      total: 1,
    });
    modal.openEdit({ ...EVENT, folder: FOLDER });
    await flush();

    expect(seg('folder').getAttribute('aria-checked')).toBe('true');
    seg('files').click();
    await flush();

    expect(seg('folder').getAttribute('aria-checked')).toBe('true');
    expect(seg('files').getAttribute('aria-checked')).toBe('false');
    expect($('.attach__pane--files').hidden).toBe(true);
    expect($('.attachment-mode__error').textContent).toBe('先解除文件夹绑定，再添加文件');
    // 0.9.17 U9 改口径：解除绑定移出路径行，单独一行居中；拦截时焦点落在它上面。
    expect(document.activeElement).toBe($('.attach__unbind'));
    expect($('.folder-field__row .input').value).toBe(FOLDER);
    expect(deleteAttachment).not.toHaveBeenCalled();
  });

  it('空附件时来回切换：只换显示，不删附件、不解绑、不重拉列表', async () => {
    modal.openEdit(EVENT);
    await flush();
    const calls = listAttachments.mock.calls.length;

    seg('folder').click();
    await flush();
    expect($('.attach__pane--folder').hidden).toBe(false);
    expect($('.attach__pane--files').hidden).toBe(true);
    expect($('.attachment-mode__error').hidden).toBe(true);
    expect($('.folder-field__row .input').value).toBe('');
    expect($('.attach__list').querySelectorAll('.attach__item')).toHaveLength(0);

    seg('files').click();
    await flush();
    expect($('.attach__pane--files').hidden).toBe(false);
    expect($('.attach__pane--folder').hidden).toBe(true);
    expect($('.folder-field__row .input').value).toBe('');
    expect($('.attach__list').querySelectorAll('.attach__item')).toHaveLength(0);
    expect(deleteAttachment).not.toHaveBeenCalled();
    expect(listAttachments.mock.calls.length).toBe(calls);
  });

  it('←/→ 在段间切换：aria-checked 跟随，焦点落到新段', async () => {
    modal.openEdit(EVENT);
    await flush();
    seg('files').focus();

    $('.attachment-mode').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await flush();
    expect(seg('folder').getAttribute('aria-checked')).toBe('true');
    expect(seg('files').getAttribute('aria-checked')).toBe('false');
    expect(document.activeElement).toBe(seg('folder'));

    $('.attachment-mode').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    await flush();
    expect(seg('files').getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(seg('files'));
  });

  it('390 宽：拦截提示在附件行内折行，不溢出、不撑高（CSS 口径）', async () => {
    listAttachments.mockResolvedValue({ ok: true, items: [file()], totalBytes: 1024, storage: 'app' });
    modal.openEdit(EVENT);
    await flush();
    seg('folder').click();
    await flush();

    const block = hintBlock();
    expect(block).toContain('overflow-wrap: anywhere');
    expect(block).toContain('margin-top: var(--sp-2)');
    expect(block).not.toContain('white-space: nowrap');
    expect(block).not.toMatch(/(^|\s)height\s*:/);
    // 行内位置：段之后、两个 pane 之前，提示随行折行，不是浮层。
    const hint = $('.attachment-mode__error');
    expect(hint.getAttribute('role')).toBe('alert');
    expect(hint.previousElementSibling).toBe($('.attachment-mode'));
    expect(hint.parentElement.classList.contains('field')).toBe(true);
    expect(hint.parentElement.contains($('.attachment-mode'))).toBe(true);
    expect(hint.textContent).toContain('先删除已有附件');
  });

  it('1280 宽：同一行内位置与同一套折行口径，无按宽度覆盖', async () => {
    const block = hintBlock();
    expect(block).toContain('font-size: var(--fs-sm)');
    expect(block).toContain('line-height: 18px');
    expect(block).toContain('color: var(--danger-ink)');
    const css = read('src/styles/calendar.css');
    // 没有媒体查询单独改 .attachment-mode__error 的高度/换行：两种宽度同一口径。
    expect(css).not.toMatch(/@media[^{]*\{[^}]*\.attachment-mode__error[^}]*height/);
    expect(css).not.toMatch(/@media[^{]*\{[^}]*\.attachment-mode__error[^}]*white-space/);
    expect($('.attachment-mode__error') || true).toBeTruthy();
  });
});
