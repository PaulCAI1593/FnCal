/**
 * 0.9.17 U9（规格 §6）：解除文件夹绑定独占一行、水平居中、危险色。
 *
 * 口径：路径输入与「更换文件夹」仍同排；「解除绑定」移出该排，单独一行
 * 居中，复用 `.btn--danger`（不新造颜色档），触屏 44px 命中。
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
  uploadAttachment: vi.fn(async () => ({ ok: true })),
  deleteAttachment: vi.fn(async () => ({ ok: true })),
  getInstanceAttachmentSettings: vi.fn(async () => ({ ok: true, values: {} })),
  attachmentUrl: (id) => `/api/v1/attachments/${id}`,
}));

vi.mock('../src/js/api-client.js', () => api);
vi.mock('../src/js/attachment-viewer.js', () => ({ openAttachmentViewer: vi.fn() }));
vi.mock('../src/js/proposals-panel.js', () => ({ confirmAction: vi.fn() }));
vi.mock('../src/js/toast.js', () => ({ toast: vi.fn() }));

import { createEventModal } from '../src/js/modal.js';
import { DEFAULT_SETTINGS } from '../src/js/store.js';

const START = new Date(2026, 10, 20, 9, 0, 0, 0).getTime();
const END = START + 60 * 60 * 1000;

const SINGLE = {
  id: 'ev1',
  calendarId: 'cal1',
  title: '绑定示例',
  start: START,
  end: END,
  color: 'blue',
  reminders: [],
};

const BOUND = { ...SINGLE, folder: '/vol1/docs' };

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
const flush = async () => {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

describe('0.9.17 U9 解除绑定独占一行', () => {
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

  it('已绑定文件夹：解除绑定在自己的一行里、是危险按钮、不在路径行内', async () => {
    api.listAttachments.mockResolvedValue({
      ok: true,
      items: [],
      totalBytes: 0,
      storage: 'linked',
      folder: '/vol1/docs',
    });
    modal.openEdit(BOUND);
    await flush();

    const row = $('.attach__unbind-row');
    expect(row).toBeTruthy();
    const btn = row.querySelector('button.attach__unbind');
    expect(btn).toBeTruthy();
    expect(btn.textContent.trim()).toBe('解除绑定');
    expect(btn.classList.contains('btn')).toBe(true);
    expect(btn.classList.contains('btn--danger')).toBe(true);
    expect(btn.hidden).toBe(false);

    // 路径行只留输入与「更换文件夹」两项，解除绑定不再挤在里面。
    const pathRow = $('.folder-field__row');
    expect(pathRow).toBeTruthy();
    expect(pathRow.contains(btn)).toBe(false);
    expect(pathRow.children).toHaveLength(2);
    expect(row.contains(btn)).toBe(true);
  });

  it('未绑定文件夹：解除绑定按钮隐藏（不占位）', async () => {
    modal.openEdit(SINGLE);
    await flush();
    const btn = $('.attach__unbind');
    expect(btn).toBeTruthy();
    expect(btn.hidden).toBe(true);
  });

  // 0.9.18 N7（用户 m00003「解除绑定的按钮应该左右顶到边缘」；口径
  // `product/0.9.18-批次口径.md` §1 表 N7 行与 §2「N7」小节）：N7 推翻
  // 0.9.17 U9 的「整行居中、按钮定宽」，改块级行 + 按钮铺满。原「display:flex +
  // justify-content:center」两条断言随该口径作废，改写为「块级 + 100% 宽」。
  it('样式口径：按钮左右铺满、触屏 44px 命中', () => {
    const css = read('src/styles/calendar.css');
    expect(css).toMatch(/\.attach__unbind-row\s*\{[^}]*display:\s*block/);
    expect(css).not.toMatch(/\.attach__unbind-row\s*\{[^}]*justify-content:\s*center/);
    expect(css).toMatch(/\.attach__unbind-row\s*\{[^}]*margin-top:\s*var\(--sp-2\)/);
    expect(css).toMatch(/\.attach__unbind\s*\{[^}]*width:\s*100%/);
    expect(css).toMatch(/@media \(hover: none\)\s*\{[^}]*\.attach__unbind[^{]*\{[^}]*min-height:\s*44px/);
  });
});
