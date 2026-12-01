/**
 * 0.9.17 U6/U7/U8（规格 `design/0.9.17-附件区与设置控件-规格.md` §3/§4/§5）。
 *
 * 口径（§8.1 裁定）：
 *  ① 备份时间用站内 TimeField（24 小时制、不跟随系统），值仍是 "HH:MM"，
 *     改时间只进暂存，点「应用」才写盘；
 *  ② 加密口令行是标准两列 `.settings__row`（标签「加密口令」+ 值列内
 *     `.folder-field__row` 放输入与按钮）；
 *  ③ 恢复模式分段控件在值列里贴左（`align-self: flex-start`，不被列容器
 *     的 stretch 拉宽）；「二次确认」是标准行、只在选「覆盖」时出现。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(HERE, '..');
const read = (rel) => readFileSync(path.resolve(WEB, rel), 'utf8');

const mocks = vi.hoisted(() => ({
  getBackupSettings: vi.fn(),
  putBackupSettings: vi.fn(async () => ({ ok: true })),
  getBackupStatus: vi.fn(async () => ({ ok: true, status: {} })),
  listBackupFiles: vi.fn(async () => ({ ok: true, items: [] })),
  runBackup: vi.fn(async () => ({ ok: true })),
  testBackupDestination: vi.fn(async () => ({ ok: true })),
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
    getInstanceAttachmentSettings: mocks.getInstanceAttachmentSettings,
    putInstanceAttachmentSettings: mocks.putInstanceAttachmentSettings,
    getAttachmentUsage: mocks.getAttachmentUsage,
  };
});

vi.mock('../src/js/toast.js', () => ({ toast: mocks.toast }));

const { openAccountDialog } = await import('../src/js/account-dialog.js');
const { DEFAULT_SETTINGS } = await import('../src/js/store.js');

const flush = async (times = 4) => {
  for (let i = 0; i < times; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

const DISK_SETTINGS = {
  enabled: false,
  scope: { settings: true, calendars: true, attachments: false },
  destination: { kind: 'local' },
  schedule: { kind: 'daily', time: '03:30', weekday: 1, everyDays: 3 },
  retention: 5,
  encryption: { enabled: true, hasKey: true },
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

function buttonByText(root, text) {
  return Array.from(root.querySelectorAll('button')).find((node) => node.textContent.trim() === text) || null;
}

function labelNode(text) {
  return Array.from(document.querySelectorAll('.settings__label')).find((node) => node.textContent.trim() === text) || null;
}

describe('0.9.17 U6–U8 设置控件', () => {
  beforeEach(() => {
    mocks.getBackupSettings.mockReset();
    mocks.getBackupSettings.mockImplementation(async () => ({
      ok: true,
      settings: JSON.parse(JSON.stringify(DISK_SETTINGS)),
    }));
    mocks.putBackupSettings.mockReset();
    mocks.putBackupSettings.mockImplementation(async (patch) => ({
      ok: true,
      settings: { ...JSON.parse(JSON.stringify(DISK_SETTINGS)), ...patch },
    }));
    mocks.toast.mockReset();
    document.body.replaceChildren();
  });

  afterEach(() => {
    document.body.replaceChildren();
  });

  async function openAdvanced() {
    openAccountDialog({
      user: { username: 'admin', role: 'admin' },
      store: makeStore(),
      tab: 'advanced',
      version: '0.9.17',
    });
    await flush();
  }

  it('U6 备份时间用站内 TimeField：24 小时制、标签可读、初值 03:30', async () => {
    await openAdvanced();
    const field = document.querySelector('.time-field.settings__time-field');
    expect(field).toBeTruthy();
    const input = field.querySelector('input.time-field__input');
    expect(input).toBeTruthy();
    expect(input.getAttribute('aria-label')).toBe('时间');
    expect(field.classList.contains('settings__time-field')).toBe(true);
    expect(input.value).toBe('03:30');
    // 24 小时制：不出现 AM/PM 片段。
    expect(field.textContent).not.toMatch(/\b(AM|PM)\b/);
  });

  it('U6 改时间只进暂存，点「应用」提交 schedule.time="04:15"', async () => {
    await openAdvanced();
    const field = document.querySelector('.time-field.settings__time-field');
    const input = field.querySelector('input.time-field__input');
    input.value = '04:15';
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();

    expect(mocks.putBackupSettings).not.toHaveBeenCalled();
    const count = document.querySelector('.settings__pending-count');
    expect(count.hidden).toBe(false);

    buttonByText(document.body, '应用').click();
    await flush();
    expect(mocks.putBackupSettings).toHaveBeenCalledTimes(1);
    expect(mocks.putBackupSettings.mock.calls[0][0]).toEqual({
      schedule: { kind: 'daily', time: '04:15', weekday: 1, everyDays: 3 },
    });
  });

  it('U6 口径落在源码与样式：hour12:false、时间列宽 132px', async () => {
    const js = read('src/js/backup-settings.js');
    expect(js).toMatch(/createTimeField\(\{[\s\S]*?hour12: false/);
    const css = read('src/styles/calendar.css');
    expect(css).toMatch(/\.settings__row \.time-field\s*\{[^}]*width:\s*132px/);
  });

  it('U7 加密口令是标准两列行：标签「加密口令」+ 值列内 folder-field__row', async () => {
    await openAdvanced();
    const label = labelNode('加密口令');
    expect(label).toBeTruthy();
    const row = label.closest('.settings__row');
    expect(row).toBeTruthy();
    const control = row.querySelector(':scope > .settings__control');
    expect(control).toBeTruthy();
    const inner = control.querySelector(':scope > .folder-field__row');
    expect(inner).toBeTruthy();
    expect(inner.querySelector('input')).toBeTruthy();
    expect(inner.querySelector('button')).toBeTruthy();
  });

  it('U8 恢复模式分段控件在值列内贴左（align-self:flex-start）', async () => {
    await openAdvanced();
    const seg = document.querySelector('.settings__control > .segmented');
    expect(seg).toBeTruthy();
    expect(seg.getAttribute('role')).toBe('radiogroup');
    const css = read('src/styles/calendar.css');
    expect(css).toMatch(/\.settings__control > \.segmented\s*\{[^}]*align-self:\s*flex-start/);
  });

  it('U8「二次确认」是标准行、只在选「覆盖」时出现', async () => {
    await openAdvanced();
    const label = labelNode('二次确认');
    expect(label).toBeTruthy();
    const row = label.closest('.settings__row');
    expect(row).toBeTruthy();
    expect(row.hidden).toBe(true);

    const overwrite = Array.from(document.querySelectorAll('.settings__control .segmented button')).find(
      (node) => node.textContent.trim() === '覆盖',
    );
    expect(overwrite).toBeTruthy();
    overwrite.click();
    await flush();

    expect(row.hidden).toBe(false);
    expect(row.querySelector(':scope > .settings__control input')).toBeTruthy();
  });
});
