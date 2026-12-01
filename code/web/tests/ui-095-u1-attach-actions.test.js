/**
 * 0.9.17 U1（规格 §1）：附件区双入口。
 *
 * 口径（0.9.17 U1 选项 A 改良版）：files 态第一行两枚等宽 `.btn`——
 * 左「添加 NAS 文件」、右「添加设备文件」；原生 file input 常驻隐藏，只由右按钮触发。
 * 0.9.18 N2（口径 §2 N2）已落地按路径复制：左按钮打开 `mode:'files'` 多选层，
 * 确认后服务端把 NAS 文件复制成普通附件；未保存的日程上两个入口都禁用。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(HERE, '..');
const read = (rel) => readFileSync(path.resolve(WEB, rel), 'utf8');

const api = vi.hoisted(() => ({
  listAttachments: vi.fn(),
  copyAttachmentsFromFolder: vi.fn(async () => ({ ok: true, items: [], copied: 1 })),
  uploadAttachment: vi.fn(async () => ({ ok: true })),
  deleteAttachment: vi.fn(async () => ({ ok: true })),
  getInstanceAttachmentSettings: vi.fn(async () => ({ ok: true, values: {} })),
  attachmentUrl: (id) => `/api/v1/attachments/${id}`,
}));
const browser = vi.hoisted(() => ({ openFolderBrowser: vi.fn() }));

vi.mock('../src/js/api-client.js', () => api);
vi.mock('../src/js/folder-browser.js', () => browser);
vi.mock('../src/js/attachment-viewer.js', () => ({ openAttachmentViewer: vi.fn() }));
vi.mock('../src/js/proposals-panel.js', () => ({ confirmAction: vi.fn() }));
vi.mock('../src/js/toast.js', () => ({ toast: vi.fn() }));

import { createEventModal } from '../src/js/modal.js';
import { DEFAULT_SETTINGS } from '../src/js/store.js';
import { t } from '../src/i18n/index.js';

const START = new Date(2026, 10, 20, 9, 0, 0, 0).getTime();
const END = START + 60 * 60 * 1000;

const SINGLE = {
  id: 'ev1',
  calendarId: 'cal1',
  title: '双入口示例',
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
    updateOccurrence: vi.fn(async () => ({})),
  };
}

const $ = (sel) => document.querySelector('.modal-scrim ' + sel);
const $$ = (sel) => [...document.querySelectorAll('.modal-scrim ' + sel)];
const flush = async () => {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

describe('0.9.17 U1 附件双入口', () => {
  let modal;

  beforeEach(() => {
    vi.clearAllMocks();
    api.listAttachments.mockResolvedValue({ ok: true, items: [], totalBytes: 0, storage: 'app' });
    modal = createEventModal({ store: makeStore() });
  });

  afterEach(() => {
    modal.close();
    document.body.innerHTML = '';
  });

  it('files 态第一行是两枚等宽 .btn：左 NAS、右设备，都不是 ghost', async () => {
    modal.openEdit(SINGLE);
    await flush();

    const actions = $('.attach-actions');
    expect(actions).toBeTruthy();
    const buttons = [...actions.querySelectorAll('button.attach-action-btn')];
    expect(buttons).toHaveLength(2);
    expect(buttons[0].textContent.trim()).toBe(t('editor.attachmentNas'));
    expect(buttons[1].textContent.trim()).toBe(t('editor.attachmentDevice'));
    for (const b of buttons) {
      expect(b.classList.contains('btn')).toBe(true);
      expect(b.classList.contains('btn--ghost')).toBe(false);
      expect(b.querySelector('svg')).toBeTruthy();
    }
    // 等宽两列：minmax(0,1fr) 两列 + 按钮 min-width:0（长文案不撑破）。
    const css = read('src/styles/calendar.css');
    expect(css).toMatch(/\.attach-actions\s*\{[^}]*display:\s*grid/);
    expect(css).toMatch(/\.attach-actions\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\) minmax\(0,\s*1fr\)/);
    expect(css).toMatch(/\.attach-action-btn\s*\{[^}]*min-width:\s*0/);
  });

  it('原生 file input 常驻隐藏，只有右按钮 click() 触发它', async () => {
    modal.openEdit(SINGLE);
    await flush();

    const input = $('.attach__input');
    expect(input.hidden).toBe(true);
    const clickSpy = vi.spyOn(input, 'click').mockImplementation(() => {});
    $('.attach__add').click();
    expect(clickSpy).toHaveBeenCalledTimes(1);
  });

  // 0.9.18 N2（口径 §2 N2）：NAS 入口从「转绑定文件夹」改为打开 `mode:'files'`
  // 多选层；确认后由服务端按路径复制成普通附件。原断言「点击后显示 B 态绑定面板」
  // 随该口径作废，改写为「打开 files 多选层且不切 B 态」。
  it('NAS 入口可点，点击打开 NAS 选文件层（0.9.18 N2 起不再切绑定文件夹）', async () => {
    modal.openEdit(SINGLE);
    await flush();

    const nas = $('.attach-nas');
    expect(nas.disabled).toBe(false);
    expect(nas.hidden).toBe(false);
    expect($('.attach-nas-hint')).toBeNull();
    expect(document.body.textContent).not.toContain('下一版支持');

    nas.click();
    await flush();
    expect(browser.openFolderBrowser).toHaveBeenCalledTimes(1);
    expect(browser.openFolderBrowser.mock.calls[0][0].mode).toBe('files');
    expect($('.attach__pane--files').hidden).toBe(false);
    expect($('.attach__pane--folder').hidden).toBe(true);
    expect($('.attachment-mode [data-mode="files"]').getAttribute('aria-checked')).toBe('true');
  });

  // 0.9.18 N2：复制要挂在已存在的日程上，所以未保存时两个入口都禁用。
  // 原断言「设备禁用、NAS 仍可点」随该口径作废。
  it('未保存的新事件：两个入口都禁用（复制需先保存）', async () => {
    modal.openNew(START);
    await flush();

    const buttons = $$('.attach-action-btn');
    expect(buttons).toHaveLength(2);
    expect(buttons[0].disabled).toBe(true);
    expect(buttons[1].disabled).toBe(true);
  });

  it('段控文案改为「添加附件」，窄屏不降级为上下堆叠', async () => {
    expect(t('editor.attachmentSegFiles')).toBe('添加附件');
    modal.openEdit(SINGLE);
    await flush();
    expect($('.attachment-mode [data-mode="files"]').textContent.trim()).toBe('添加附件');
    // 无 @media 内把两列改成一列的降级规则。
    const css = read('src/styles/calendar.css');
    expect(css).not.toMatch(/@media[^{]*\{[\s\S]*?\.attach-actions\s*\{[^}]*grid-template-columns:\s*1fr\s*;/);
  });

  it('linked 态整行入口隐藏（B 态只读，不显示添加）', async () => {
    api.listAttachments.mockResolvedValue({
      ok: true,
      items: [],
      totalBytes: 0,
      storage: 'linked',
      folder: '/vol1/docs',
    });
    modal.openEdit({ ...SINGLE, folder: '/vol1/docs' });
    await flush();
    expect($('.attach-actions').hidden).toBe(true);
  });
});
