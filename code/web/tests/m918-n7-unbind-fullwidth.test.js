/**
 * 0.9.18 N7（用户 m00003；口径 `product/0.9.18-批次口径.md:75-83`）：
 * 「解除绑定」按钮左右顶到该栏可用宽度，与上方路径输入框左右缘对齐。
 * 这条推翻 0.9.17 U9 的「居中定宽」——U9 的 `justify-content: center` 必须消失。
 *
 * 写范围只允许 `.attach__unbind-row` 与 `.attach__unbind` 两条规则，因此这里同时断言
 * `.btn--danger` 全局规则没有被加上宽度（不靠改全局按钮尺寸来铺满）。
 *
 * jsdom 无排版：铺满与左缘对齐只断 CSS 口径；1280 / 390 实屏像素由用户真机看。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = (rel) => readFileSync(path.resolve(HERE, '..', rel), 'utf8');
const stripComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');

const CALENDAR = stripComments(read('src/styles/calendar.css'));
const BASE = stripComments(read('src/styles/base.css'));

/** 取单选择器规则体；没这条规则返回 null。 */
function ruleBody(css, selector) {
  const m = css.match(new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`));
  return m ? m[1] : null;
}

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
const FOLDER = '/vol1/1000/照片/2026-11';
const EVENT = {
  id: 'ev1',
  calendarId: 'cal1',
  title: '绑定文件夹的日程',
  start: START,
  end: START + 60 * 60 * 1000,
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

describe('0.9.18 N7：解除绑定按钮铺满该栏', () => {
  let modal;

  beforeEach(() => {
    modal = createEventModal({ store: makeStore() });
  });

  afterEach(() => {
    modal.close();
    document.body.innerHTML = '';
  });

  it('.attach__unbind-row 不再居中、改块级（或单列 grid）', () => {
    const body = ruleBody(CALENDAR, '.attach__unbind-row');
    expect(body).toBeTruthy();
    expect(body).toMatch(/display:\s*(block|grid)/);
    expect(body).not.toMatch(/justify-content:\s*center/);
    expect(body).not.toMatch(/align-items:\s*center/);
  });

  it('.attach__unbind 铺满并含边框盒，无定宽/居中', () => {
    const body = ruleBody(CALENDAR, '.attach__unbind');
    expect(body).toBeTruthy();
    expect(body).toMatch(/width:\s*100%/);
    expect(body).toMatch(/box-sizing:\s*border-box/);
    // 允许 `max-width: 100%`；不允许定宽（px/rem/ch）。
    expect(body).not.toMatch(/max-width:\s*\d+(px|rem|ch|em)/);
    expect(body).not.toMatch(/margin:\s*0\s+auto/);
  });

  it('.btn--danger 全局规则没有被加上宽度（不动全局按钮）', () => {
    const body = ruleBody(BASE, '.btn--danger');
    expect(body).toBeTruthy();
    expect(body).not.toMatch(/(^|;|\s)width\s*:/);
  });

  it('绑定态：按钮在单独一行、危险色，仍是现有 DOM 顺序', async () => {
    modal.openEdit(EVENT);
    await flush();

    const row = $('.attach__unbind-row');
    expect(row).toBeTruthy();
    const btn = $('.attach__unbind');
    expect(btn).toBeTruthy();
    expect(btn.classList.contains('btn')).toBe(true);
    expect(btn.classList.contains('btn--danger')).toBe(true);
    expect(btn.parentElement).toBe(row);
    expect(btn.hidden).toBe(false);
    // 解除绑定行在路径输入框之后（DOM 顺序不动）。
    const input = $('.folder-field__row .input');
    expect(input.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('未绑定时不显示解除绑定', async () => {
    modal.openEdit({ ...EVENT, folder: '' });
    await flush();
    expect($('.attach__unbind').hidden).toBe(true);
  });
});
