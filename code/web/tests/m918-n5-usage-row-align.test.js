/**
 * 0.9.18 N5：附件用量行标签与值列首行同基线
 * 依据：`product/0.9.18-批次口径.md` §2 N5 节
 *
 *   - 根因：`.settings__row--split` 覆写 `align-items:center`，该行值列多行（用量 + 关联文件夹说明），
 *     标签被垂直居中；`.settings__label` 的 8px 上内边距按 36px 控件算，值列首行是提示句，对不上。
 *   - 修法只限这一行：给 `.attachment-usage` 自己的对齐规则，不改 `.settings__row--split` 全局。
 *   - 像素（≤1px）由用户真机看；这里锁 CSS 结构与 DOM 形态。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const mocks = {
  getAttachmentUsage: vi.fn(),
  getInstanceAttachmentSettings: vi.fn(),
  putInstanceAttachmentSettings: vi.fn(),
  toast: vi.fn(),
};

vi.mock('../src/js/api-client.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    getAttachmentUsage: mocks.getAttachmentUsage,
    getInstanceAttachmentSettings: mocks.getInstanceAttachmentSettings,
    putInstanceAttachmentSettings: mocks.putInstanceAttachmentSettings,
  };
});
vi.mock('../src/js/toast.js', () => ({ toast: mocks.toast }));
vi.mock('../src/js/folder-browser.js', () => ({ openFolderBrowser: vi.fn() }));
vi.mock('../src/js/proposals-panel.js', () => ({ confirmAction: vi.fn() }));

const { openAccountDialog } = await import('../src/js/account-dialog.js');
const { DEFAULT_SETTINGS } = await import('../src/js/store.js');

const flush = () => new Promise((r) => setTimeout(r, 0));
const cssSrc = fs.readFileSync(path.join(process.cwd(), 'src/styles/calendar.css'), 'utf8');

const ruleBody = (selector) => {
  const start = cssSrc.indexOf(`${selector} {`);
  if (start < 0) return '';
  const open = cssSrc.indexOf('{', start);
  const end = cssSrc.indexOf('}', open);
  return cssSrc.slice(open, end + 1);
};

const SETTINGS = {
  attachmentStorage: 'app',
  attachmentRoot: '',
  attachmentEventLimitMB: 40,
  attachmentFileLimitEnabled: true,
  attachmentFileLimitMB: 20,
  attachmentUserQuotaEnabled: false,
  attachmentUserQuotaGB: 5,
  minMB: 1,
  maxMB: 10240,
  userQuotaMinGB: 0.001,
  userQuotaMaxGB: 10240,
};

const USAGE = {
  usage: {
    totalBytes: 3 * 1024 ** 3,
    attachmentBytes: 2.5 * 1024 ** 3,
    thumbnailBytes: 512 * 1024 ** 2,
    count: 4,
    quota: { enabled: false, gb: 5, bytes: 5 * 1024 ** 3, percent: 0, warn: false, warning: '' },
  },
};

function makeStore() {
  const state = { ...DEFAULT_SETTINGS };
  const calendars = [
    { id: 'default', displayName: '我的日历', type: 'vevent', color: '#3272d9', davAccess: 'rw' },
  ];
  return {
    getSettings: () => ({ ...state }),
    saveSettings: async (patch) => Object.assign(state, patch),
    getCalendars: () => calendars.map((c) => ({ ...c })),
    getCalendar: (id) => calendars.find((c) => c.id === id) || null,
    isCalendarVisible: () => true,
    updateCalendar: vi.fn(async () => ({ ok: true })),
    refreshCalendars: async () => calendars.map((c) => ({ ...c })),
  };
}

let opened = null;

beforeEach(() => {
  document.body.replaceChildren();
  document.head.replaceChildren();
  localStorage.clear();
  mocks.getAttachmentUsage.mockResolvedValue(USAGE);
  mocks.getInstanceAttachmentSettings.mockResolvedValue({ values: { ...SETTINGS }, canEdit: true });
  mocks.putInstanceAttachmentSettings.mockImplementation(async (patch) => ({
    values: { ...SETTINGS, ...patch },
    canEdit: true,
  }));
});

afterEach(() => {
  if (opened) opened.close();
  opened = null;
  document.body.replaceChildren();
  mocks.toast.mockClear();
});

describe('0.9.18 N5：附件用量行对齐', () => {
  it('DOM：标签 + 值列，值列首行是提示句（多行来源）', async () => {
    opened = openAccountDialog({ user: { username: 'admin', role: 'admin' }, store: makeStore(), tab: 'advanced' });
    await flush();
    const row = opened.dialog.querySelector('.attachment-usage');
    expect(row).toBeTruthy();
    expect(row.classList.contains('settings__row--split')).toBe(true);
    const label = row.querySelector(':scope > .settings__label');
    const control = row.querySelector(':scope > .settings__control');
    expect(label.textContent).toBe('附件用量');
    // 值列首行必须是提示句本身，不是 36px 控件；这决定标签要对齐的是文字首行。
    expect(control.firstElementChild.classList.contains('settings__hint')).toBe(true);
    expect(control.firstElementChild.classList.contains('attachment-usage__text')).toBe(true);
  });

  it('CSS：该行自身改为基线对齐（不再被 --split 的居中覆盖）', () => {
    const bodyText = ruleBody('.attachment-usage');
    // 0.9.19 O4（2026-11-24 口径 §O4）：0.9.18 N5 的 `align-items:start` 只能让
    // 盒顶相同，标签 13px 与提示 12px 的字形顶仍差约 1px；本批改为 baseline，
    // 首行基线一致。原断言按新口径改写，用例本身保留。
    expect(bodyText).toContain('align-items: baseline');
  });

  it('CSS：该行值列提示字号与标签同档（0.9.22 R7 提档；首行同基线，误差 ≤1px 由真机确认）', () => {
    // 0.9.18 N5 原口径是「行高 20px 与标签一致」；0.9.22 R7 改为字号同档 + 行高 1.6。
    expect(cssSrc).toMatch(
      /\.attachment-usage\s+\.settings__hint\s*\{[^}]*font-size:\s*var\(--fs-base\)[^}]*line-height:\s*1\.6/,
    );
  });

  it('CSS：不改 .settings__row--split 全局行为（单行行仍是垂直居中）', () => {
    expect(ruleBody('.settings__row--split')).toContain('align-items: center');
    // 全局规则里不得出现 start，避免影响「周数算法」等单行行。
    expect(ruleBody('.settings__row--split')).not.toContain('align-items: start');
  });

  it('同类走查：本仓库只有两行用 --split，另一行（周数算法）值列首行是控件，保持居中', async () => {
    opened = openAccountDialog({ user: { username: 'admin', role: 'admin' }, store: makeStore(), tab: 'advanced' });
    await flush();
    const rows = [...opened.dialog.querySelectorAll('.settings__row--split')];
    expect(rows.length).toBe(2);
    const usage = rows.find((row) => row.classList.contains('attachment-usage'));
    expect(usage).toBeTruthy();
    const other = rows.find((row) => row !== usage);
    expect(other.querySelector('.settings__label').textContent).toBe('周数算法');
    // 另一行值列首行是分段控件（按钮组），不是多行提示 → 不需要改对齐。
    expect(other.querySelector('.settings__control').firstElementChild.matches('.segmented, [role="group"], .segmented__btn')).toBe(true);
  });
});
