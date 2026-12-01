/**
 * 0.9.13（用户 2026-11-23 第 7 条；口径 m02492 定结构）：设置 → 高级页拆成三个顶层节
 * 附件 → 备份 → 恢复。
 *
 * 口径：
 *   C13-a 高级页直接子级恰好三个 `section.settings__section`，标题依次是 附件 / 备份 / 恢复。
 *   C13-b 「恢复」不再是备份节里的子块：备份节内没有选文件下拉、没有「开始恢复」按钮。
 *   C13-c 恢复节里有选文件下拉、上传区、模式单选、「开始恢复」按钮。
 *   C13-d 恢复节首行说明「恢复前会自动写一份安全备份」。
 *
 * 行为不变：合并/覆盖、输入「恢复」二字、自动安全备份、恢复期 503 全部照旧（本文件不断言这些，
 * 由既有 ui-077 / 后端恢复用例覆盖）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  changePassword: vi.fn(),
  logoutAll: vi.fn(async () => ({ ok: true })),
  updateProfile: vi.fn(async () => ({ ok: true })),
  listAdminUsers: vi.fn(async () => []),
  createAdminUser: vi.fn(),
  updateAdminUser: vi.fn(),
  toast: vi.fn(),
  getBackupSettings: vi.fn(async () => ({ settings: {} })),
  getBackupStatus: vi.fn(async () => ({ status: {} })),
  listBackupFiles: vi.fn(async () => ({ items: [] })),
  putBackupSettings: vi.fn(async () => ({})),
  testBackupDestination: vi.fn(),
  runBackup: vi.fn(),
  restoreBackupFile: vi.fn(),
  restoreBackupUpload: vi.fn(),
}));

vi.mock('../src/js/api-client.js', async (importOriginal) => ({
  ...(await importOriginal()),
  ...mocks,
}));

vi.mock('../src/js/toast.js', () => ({ toast: mocks.toast }));

const { openAccountDialog } = await import('../src/js/account-dialog.js');
const { DEFAULT_SETTINGS } = await import('../src/js/store.js');

function makeStore() {
  const state = { ...DEFAULT_SETTINGS };
  const calendars = [{ id: 'default', displayName: '我的日历', type: 'vevent', color: '#3272d9' }];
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

function advancedPage() {
  const dialog = opened.dialog;
  const page = dialog.querySelector('.settings__page[aria-labelledby="settings-tab-advanced"]');
  expect(page).toBeTruthy();
  return page;
}

function topSections() {
  return [...advancedPage().children].filter(
    (node) => node.tagName === 'SECTION' && node.classList.contains('settings__section'),
  );
}

beforeEach(() => {
  document.body.replaceChildren();
  Object.values(mocks).forEach((fn) => fn.mockClear());
  mocks.listAdminUsers.mockResolvedValue([]);
  mocks.logoutAll.mockResolvedValue({ ok: true });
  mocks.updateProfile.mockResolvedValue({ ok: true });
  mocks.getBackupSettings.mockResolvedValue({ settings: {} });
  mocks.getBackupStatus.mockResolvedValue({ status: {} });
  mocks.listBackupFiles.mockResolvedValue({ items: [] });
  opened = openAccountDialog({ user: { username: 'alice', displayName: 'Alice', role: 'user' }, store: makeStore() });
});

afterEach(() => {
  if (opened) opened.close();
  opened = null;
  document.body.replaceChildren();
  vi.clearAllMocks();
});

describe('0.9.13 高级页三分区（C13）', () => {
  it('C13-a 顶层三节且顺序是 附件 → 备份 → 恢复', () => {
    const sections = topSections();
    expect(sections.length).toBe(3);
    const titles = sections.map((section) => section.querySelector('h3').textContent);
    expect(titles).toEqual(['附件', '备份', '恢复']);
  });

  it('C13-b 备份节里不再嵌恢复控件', () => {
    const [, backup] = topSections();
    expect(backup.querySelector('select[aria-label="选择备份文件"]')).toBeNull();
    const buttons = [...backup.querySelectorAll('button')].map((b) => b.textContent);
    expect(buttons).not.toContain('开始恢复');
  });

  it('C13-c 恢复节含选文件、上传、模式与执行按钮', () => {
    const recovery = topSections()[2];
    expect(recovery.querySelector('select[aria-label="选择备份文件"]')).toBeTruthy();
    expect(recovery.textContent).toContain('或上传备份包');
    expect(recovery.textContent).toContain('合并（默认）');
    expect(recovery.textContent).toContain('覆盖');
    const buttons = [...recovery.querySelectorAll('button')].map((b) => b.textContent);
    expect(buttons).toContain('开始恢复');
    // 输入「恢复」确认覆盖的输入框仍在恢复节内（覆盖模式时才显示）。
    const confirm = recovery.querySelector('input[aria-label="输入「恢复」确认覆盖"]');
    expect(confirm).toBeTruthy();
  });

  it('C13-d 恢复节首行说明会自动写安全备份', () => {
    const recovery = topSections()[2];
    expect(recovery.textContent).toContain('恢复前会自动写一份安全备份');
  });
});
