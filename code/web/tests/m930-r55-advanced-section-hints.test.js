/**
 * 0.9.30 R55（用户 2026-11-26）：高级设置三个顶层节，标题下各一行说明。
 *
 * 口径：
 *   R55-a 附件节标题下第一行说明是「管理员可设置，所有用户应用」。
 *   R55-b 备份节标题下第一行说明以「备份只包含本用户数据」开头，并保留「管理员也看不到别人的备份」。
 *   R55-c 恢复节标题下第一行说明写明「恢复只包含本用户数据」「不会写入其他用户的日历」，
 *         且原有「恢复前会自动写一份安全备份」这句承诺仍在。
 *   R55-d 三行说明都紧跟在各自 h3 之后（nextElementSibling），不是塞在节尾。
 *
 * 文案键在 `src/i18n/zh-CN.js`：settings.advanced.attachHint / backup.desc / recoveryHint。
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

function topSections() {
  const page = opened.dialog.querySelector('.settings__page[aria-labelledby="settings-tab-advanced"]');
  expect(page).toBeTruthy();
  return [...page.children].filter(
    (node) => node.tagName === 'SECTION' && node.classList.contains('settings__section'),
  );
}

/** 节标题下第一行说明。 */
function hintAfterTitle(section) {
  const title = section.querySelector('h3.settings__section-title');
  expect(title).toBeTruthy();
  return title.nextElementSibling;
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

describe('0.9.30 R55 高级页三节说明', () => {
  it('R55-a 附件节标题下有「管理员可设置，所有用户应用」', () => {
    const sec = topSections()[0];
    // 节里有两行 hint：先是「仅管理员可修改」（管理员态隐藏），再是本批新加的这行。
    const hints = [...sec.querySelectorAll('.settings__hint')];
    const hint = hints.find((n) => n.textContent.includes('管理员可设置，所有用户应用'));
    expect(hint).toBeTruthy();
    expect(hint.className).toContain('settings__hint');
    // 位置：紧贴标题（中途只可能隔着一行隐藏的管理员提示）。
    const title = sec.querySelector('.settings__section-title');
    const between = [...sec.children].slice(
      [...sec.children].indexOf(title) + 1,
      [...sec.children].indexOf(hint),
    );
    expect(between.every((n) => n.classList.contains('settings__hint'))).toBe(true);
  });

  it('R55-b 备份节说明写「备份只包含本用户数据」并保留不跨用户那句', () => {
    const hint = hintAfterTitle(topSections()[1]);
    expect(hint.textContent).toContain('备份只包含本用户数据');
    expect(hint.textContent).toContain('管理员也看不到别人的备份');
  });

  it('R55-c 恢复节说明写「恢复只包含本用户数据」「不会写入其他用户的日历」，安全备份那句仍在', () => {
    const hint = hintAfterTitle(topSections()[2]);
    expect(hint.textContent).toContain('恢复只包含本用户数据');
    expect(hint.textContent).toContain('不会写入其他用户的日历');
    expect(hint.textContent).toContain('恢复前会自动写一份安全备份');
  });

  it('R55-d 三行说明都紧跟在 h3 之后，不是节尾', () => {
    const sections = topSections();
    expect(sections.length).toBe(3);
    for (const section of sections) {
      const hint = hintAfterTitle(section);
      expect(hint).toBeTruthy();
      expect(hint.tagName).toBe('P');
      expect(hint.classList.contains('settings__hint')).toBe(true);
      expect(section.lastElementChild).not.toBe(hint);
    }
  });
});
