/**
 * 0.9.16 B10（A 级）：备份口令行合并 + 哨兵掩码（派单 m01933）。
 *
 * 断言依据：
 *  - `design/0.9.16-B10-高级页排版与口令行-规格.md` §2.1（同一行）、§2.2（哨兵值 + 护栏）、§2.3（五态）、§2.6（验收）。
 *  - `product/0.9.16-批次口径.md` §B10 设计裁定 1–4（B 级整页重排、哨兵掩码、未设口令按钮禁用、状态句口径）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const MASK = '••••••••';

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

function diskSettings({ hasKey }) {
  return {
    enabled: false,
    scope: { settings: true, calendars: false, attachments: false },
    destination: { kind: 'local' },
    schedule: { kind: 'daily', time: '03:30', weekday: 1, everyDays: 3 },
    retention: 5,
    encryption: { enabled: hasKey, hasKey },
  };
}

async function openAdvanced() {
  const handle = openAccountDialog({
    user: { username: 'admin', role: 'admin' },
    store: makeStore(),
    tab: 'advanced',
    version: '0.9.16',
  });
  await flush();
  return handle;
}

async function setup({ hasKey = false } = {}) {
  mocks.getBackupSettings.mockImplementation(async () => ({ ok: true, settings: diskSettings({ hasKey }) }));
  await openAdvanced();
  const rows = Array.from(document.querySelectorAll('.settings__section--sub, .settings__section'));
  // 0.9.16 B10：目的地 WebDAV 也有密码框，必须按 aria-label 认准「备份口令」这一个。
  const passInput =
    document.querySelector('.settings__page input[aria-label="已设置备份口令，输入新口令可更换"]') ||
    document.querySelector('.settings__page input[aria-label="备份口令（至少 8 位）"]');
  return { passInput, root: document.body };
}

function changeButton() {
  return Array.from(document.querySelectorAll('button')).find((node) => node.textContent.trim() === '修改口令') || null;
}

describe('0.9.16 B10 备份口令行', () => {
  beforeEach(() => {
    mocks.getBackupSettings.mockReset();
    mocks.putBackupSettings.mockReset();
    mocks.putBackupSettings.mockImplementation(async (patch) => ({
      ok: true,
      settings: { ...diskSettings({ hasKey: false }), ...patch },
    }));
    mocks.toast.mockReset();
    document.body.replaceChildren();
  });

  afterEach(() => {
    document.body.replaceChildren();
  });

  it('口令输入框与「修改口令」按钮在同一行（folder-field__row），不再有独立按钮行', async () => {
    const { passInput } = await setup({ hasKey: false });
    const btn = changeButton();
    expect(passInput).toBeTruthy();
    expect(btn).toBeTruthy();
    const row = passInput.closest('.folder-field__row');
    expect(row).toBeTruthy();
    expect(row.contains(btn)).toBe(true);
    expect(row.querySelector('.input')).toBe(passInput);
    // 旧的独立按钮壳退役
    expect(document.querySelector('.settings__section-actions .btn')).toBeNull();
  });

  it('已设口令：输入框显示 8 点哨兵掩码，带 setAria 说明，按钮可用', async () => {
    const { passInput } = await setup({ hasKey: true });
    expect(passInput.value).toBe(MASK);
    expect(passInput.dataset.masked).toBe('1');
    expect(passInput.getAttribute('aria-label')).toBe('已设置备份口令，输入新口令可更换');
    expect(changeButton().disabled).toBe(false);
    expect(document.querySelector('.settings__hint[data-state="ok"]')?.textContent).toContain('备份加密已开启');
  });

  it('焦点进入掩码输入框即清空哨兵（进入输入新口令态）', async () => {
    const { passInput } = await setup({ hasKey: true });
    passInput.focus();
    passInput.dispatchEvent(new Event('focus'));
    await flush();
    expect(passInput.value).toBe('');
    expect(passInput.dataset.masked).toBeUndefined();
  });

  it('未编辑就失焦：掩码回到哨兵，不产生暂存', async () => {
    const { passInput } = await setup({ hasKey: true });
    passInput.focus();
    passInput.dispatchEvent(new Event('focus'));
    await flush();
    passInput.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
    expect(passInput.value).toBe(MASK);
    expect(document.querySelector('.settings__pending-count')?.textContent || '').not.toMatch(/1 项/);
  });

  it('哨兵值不会被当成新口令提交（护栏）', async () => {
    const { passInput } = await setup({ hasKey: true });
    // 模拟宿主把哨兵串直接塞进 value 后提交
    passInput.value = MASK;
    passInput.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
    expect(document.body.textContent).not.toContain('已暂存');
    expect(mocks.putBackupSettings).not.toHaveBeenCalledWith(expect.objectContaining({ encryptionPassphrase: MASK }));
  });

  it('输入 8 位以上新口令：进暂存，提示已暂存', async () => {
    const { passInput } = await setup({ hasKey: true });
    passInput.value = 'newpass-123';
    passInput.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
    expect(document.body.textContent).toContain('已暂存');
  });

  it('输入不足 8 位：提示至少 8 位，保留残字', async () => {
    const { passInput } = await setup({ hasKey: true });
    passInput.value = 'abc';
    passInput.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
    expect(document.body.textContent).toContain('备份口令至少 8 位');
    expect(passInput.value).toBe('abc');
  });

  it('未设口令：修改口令按钮禁用置灰', async () => {
    const { passInput } = await setup({ hasKey: false });
    expect(passInput.value).toBe('');
    expect(changeButton().disabled).toBe(true);
  });
});
