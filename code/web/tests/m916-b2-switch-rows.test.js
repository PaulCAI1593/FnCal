/**
 * 0.9.16 B2：备份域勾选框统一成开关；大项间只留线（派单 m01933）。
 *
 * 依据 `design/0.9.16-设置控件与更新行-规格.md` §2（2.2 开关行 / 2.3 恢复模式分段 / 2.4 分割线）、§7 四条裁定。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const SRC = readFileSync(join(here, '../src/js/backup-settings.js'), 'utf8');
const CSS = readFileSync(join(here, '../src/styles/calendar.css'), 'utf8');

const mocks = vi.hoisted(() => ({
  getBackupSettings: vi.fn(),
  putBackupSettings: vi.fn(),
  getBackupStatus: vi.fn(async () => ({ ok: true, status: {} })),
  listBackupFiles: vi.fn(async () => ({ ok: true, items: [] })),
  runBackup: vi.fn(async () => ({ ok: true })),
  testBackupDestination: vi.fn(async () => ({ ok: true })),
  restoreBackupFile: vi.fn(async () => ({ ok: true })),
  restoreBackupUpload: vi.fn(async () => ({ ok: true })),
  getInstanceAttachmentSettings: vi.fn(async () => ({
    ok: true,
    canEdit: true,
    values: {
      attachmentStorage: 'app',
      attachmentRoot: '',
      attachmentEventLimitMB: 40,
      attachmentFileLimitMB: 20,
      attachmentFileLimitEnabled: true,
      attachmentUserQuotaEnabled: false,
      attachmentUserQuotaGB: 5,
      attachmentUserQuotaMinGB: 0.001,
      attachmentUserQuotaMaxGB: 10240,
      minMB: 1,
      maxMB: 10240,
    },
  })),
  putInstanceAttachmentSettings: vi.fn(async (patch) => ({ ok: true, canEdit: true, values: patch })),
  getAttachmentUsage: vi.fn(async () => ({
    ok: true,
    usage: {
      attachmentBytes: 0,
      thumbnailBytes: 0,
      totalBytes: 0,
      count: 0,
      quota: { enabled: false, gb: 5, bytes: 0, percent: 0, warn: false, warning: '' },
    },
  })),
  toast: vi.fn(),
}));

vi.mock('../src/js/api-client.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    getBackupSettings: mocks.getBackupSettings,
    putBackupSettings: mocks.putBackupSettings,
    getBackupStatus: mocks.getBackupStatus,
    listBackupFiles: mocks.listBackupFiles,
    runBackup: mocks.runBackup,
    testBackupDestination: mocks.testBackupDestination,
    restoreBackupFile: mocks.restoreBackupFile,
    restoreBackupUpload: mocks.restoreBackupUpload,
    getInstanceAttachmentSettings: mocks.getInstanceAttachmentSettings,
    putInstanceAttachmentSettings: mocks.putInstanceAttachmentSettings,
    getAttachmentUsage: mocks.getAttachmentUsage,
  };
});

vi.mock('../src/js/toast.js', () => ({ toast: mocks.toast }));

const { openAccountDialog } = await import('../src/js/account-dialog.js');
const { DEFAULT_SETTINGS } = await import('../src/js/store.js');

const flush = async (times = 6) => {
  for (let i = 0; i < times; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

function makeStore() {
  const state = { ...DEFAULT_SETTINGS };
  return {
    getSettings: () => ({ ...state }),
    saveSettings: async (patch) => Object.assign(state, patch),
    getCalendars: () => [],
    getCalendar: () => null,
    isCalendarVisible: () => true,
    updateCalendar: vi.fn(async () => ({ ok: true })),
    refreshCalendars: async () => [],
  };
}

async function openAdvanced() {
  mocks.getBackupSettings.mockImplementation(async () => ({
    ok: true,
    settings: {
      enabled: true,
      scope: { settings: true, calendars: true, attachments: false },
      destination: { kind: 'local' },
      schedule: { kind: 'daily', time: '03:30', weekday: 1, everyDays: 3 },
      retention: 5,
      encryption: { enabled: true, hasKey: true },
    },
  }));
  openAccountDialog({
    user: { username: 'admin', role: 'admin' },
    store: makeStore(),
    tab: 'advanced',
    version: '0.9.16',
  });
  await flush();
}

function advancedPage() {
  return document.querySelector('.settings__page[role="tabpanel"]:not([hidden])') || document.body;
}

describe('0.9.16 B2 备份域开关与大项分割线', () => {
  beforeEach(() => {
    mocks.getBackupSettings.mockReset();
    document.body.replaceChildren();
  });

  afterEach(() => {
    document.body.replaceChildren();
  });

  it('备份内容三行、自动备份、加密都是开关行，备份域内没有勾选框', async () => {
    await openAdvanced();
    const page = advancedPage();
    const labels = Array.from(page.querySelectorAll('.settings__row .settings__label')).map((n) => n.textContent.trim());
    for (const text of ['我的设置', '我的日程', '我的附件', '自动备份', '启用备份加密']) {
      expect(labels).toContain(text);
    }
    // 备份域内 0 个原生勾选框
    const backupSections = Array.from(page.querySelectorAll('.settings__section')).filter((section) =>
      section.textContent.includes('备份内容'),
    );
    expect(backupSections.length).toBeGreaterThan(0);
    for (const section of backupSections) {
      expect(section.querySelectorAll('input[type="checkbox"]').length).toBeGreaterThan(0);
      expect(section.querySelectorAll('.settings__checkbox').length).toBe(0);
      for (const input of section.querySelectorAll('input[type="checkbox"]')) {
        expect(input.getAttribute('role')).toBe('switch');
        expect(input.closest('.switch')).toBeTruthy();
      }
    }
  });

  it('源码里 backups 域不再使用 checkbox() helper（旧写法退役）', () => {
    expect(SRC).not.toMatch(/function checkbox\(/);
    expect(SRC).not.toContain('settings__checkbox');
  });

  it('恢复模式是两段分段控件（radiogroup），选「覆盖」才出确认输入框', async () => {
    await openAdvanced();
    const page = advancedPage();
    // 附件存放位置也有 radiogroup，按 aria-label 认准恢复模式那一个。
    const group = page.querySelector('.segmented[role="radiogroup"][aria-label="恢复模式"]');
    expect(group).toBeTruthy();
    const buttons = Array.from(group.querySelectorAll('button[role="radio"]'));
    expect(buttons.length).toBe(2);
    expect(buttons.map((b) => b.textContent.trim())).toEqual(['合并（默认）', '覆盖']);
    expect(buttons[0].getAttribute('aria-checked')).toBe('true');

    const confirmInput = page.querySelector('input[placeholder*="恢复"]');
    expect(confirmInput).toBeTruthy();
    // 0.9.17 U8 改口径：二次确认是标准设置行（settings__row）。
    expect(confirmInput.closest('.settings__row').hidden).toBe(true);

    buttons[1].click();
    await flush();
    expect(buttons[1].getAttribute('aria-checked')).toBe('true');
    expect(buttons[0].getAttribute('aria-checked')).toBe('false');
    expect(confirmInput.closest('.settings__row').hidden).toBe(false);
  });

  it('CSS：子节横线被同权重选择器压掉，子节标题降一档', () => {
    expect(CSS).toMatch(/\.settings__section \+ \.settings__section--sub\s*\{[^}]*border-top: 0/);
    expect(CSS).toMatch(/\.settings__section-title--sub\s*\{[^}]*font-size: var\(--fs-base\)[^}]*color: var\(--text-2\)/);
  });
});
