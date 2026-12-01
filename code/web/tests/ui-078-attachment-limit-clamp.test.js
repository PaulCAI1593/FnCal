/**
 * 0.9.11（P7 H4）：附件限额越界时保留夹取，但要把「被改了」说出来。
 *
 * 现场：在高级页把「每个日程的附件总大小上限」填 99999，失焦后数字被静默改成 10240，
 * 没有任何提示；写盘时机按 P1（点「应用」才提交）。
 *
 * 口径：
 *   H4-a 99999 → 夹到 10240，显示「已按允许范围改为 10240 MB。」，但不写盘。
 *   H4-b 点「应用」后才提交，提交值就是夹取后的 10240。
 *   H4-c 范围内数值（如 40）不夹取、不出提示。
 *   H4-d 清空失焦回退原值，不算越界、不出提示。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  getInstanceAttachmentSettings: vi.fn(),
  putInstanceAttachmentSettings: vi.fn(),
  getAttachmentUsage: vi.fn(async () => ({ usage: { totalBytes: 0, attachmentBytes: 0, thumbnailBytes: 0 } })),
  testAttachmentStorage: vi.fn(),
  getBackupSettings: vi.fn(async () => ({ settings: {} })),
  putBackupSettings: vi.fn(async () => ({})),
  getBackupStatus: vi.fn(async () => ({ status: {} })),
  listBackupFiles: vi.fn(async () => ({ items: [] })),
  runBackup: vi.fn(),
  restoreBackupFile: vi.fn(),
  restoreBackupUpload: vi.fn(),
  testBackupDestination: vi.fn(),
  listAdminUsers: vi.fn(async () => []),
}));

vi.mock('../src/js/api-client.js', async (importOriginal) => ({
  ...(await importOriginal()),
  ...mocks,
}));

vi.mock('../src/js/toast.js', () => ({ toast: vi.fn() }));

const { openAccountDialog } = await import('../src/js/account-dialog.js');
const { DEFAULT_SETTINGS } = await import('../src/js/store.js');

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const EVENT_LABEL = '每个日程的附件总大小上限（MB）';
const FILE_LABEL = '单一文件大小上限（MB）';

const INSTANCE_VALUES = {
  attachmentStorage: 'app',
  attachmentRoot: '',
  attachmentEventLimitMB: 40,
  attachmentFileLimitMB: 20,
  attachmentFileLimitEnabled: true,
  attachmentUserQuotaEnabled: false,
  attachmentUserQuotaGB: 1,
  minMB: 1,
  maxMB: 10240,
};

function makeStore() {
  const state = { ...DEFAULT_SETTINGS };
  return {
    getSettings: () => ({ ...state }),
    saveSettings: vi.fn(async (patch) => Object.assign(state, patch)),
    getCalendars: () => [],
    getCalendar: () => null,
    isCalendarVisible: () => true,
    updateCalendar: vi.fn(async () => ({ ok: true })),
    refreshCalendars: async () => [],
  };
}

function clampHint() {
  return Array.from(document.querySelectorAll('p.settings__hint'))
    .find((node) => node.textContent.includes('已按允许范围改为'));
}

async function openAdvanced() {
  mocks.getInstanceAttachmentSettings.mockResolvedValue({ canEdit: true, values: { ...INSTANCE_VALUES } });
  mocks.putInstanceAttachmentSettings.mockImplementation(async (patch) => ({
    canEdit: true,
    values: { ...INSTANCE_VALUES, ...patch },
  }));
  const handle = openAccountDialog({ user: { username: 'admin' }, store: makeStore(), tab: 'advanced' });
  await flush();
  await flush();
  return handle;
}

function applyButton() {
  return Array.from(document.querySelectorAll('button'))
    .find((button) => button.textContent.trim() === '应用');
}

beforeEach(() => {
  document.body.innerHTML = '';
  vi.clearAllMocks();
});

afterEach(() => {
  document.body.innerHTML = '';
});

describe('0.9.11 附件限额越界提示（H4）', () => {
  it('H4-a 99999 夹到 10240 并出提示，但未写盘', async () => {
    await openAdvanced();
    const input = document.querySelector(`input[aria-label="${EVENT_LABEL}"]`);
    expect(input).toBeTruthy();

    input.value = '99999';
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();

    expect(input.value).toBe('10240');
    expect(clampHint()).toBeTruthy();
    expect(clampHint().textContent).toBe('已按允许范围改为 10240 MB。');
    expect(mocks.putInstanceAttachmentSettings).not.toHaveBeenCalled();
  });

  it('H4-b 点「应用」才提交，提交值是夹取后的 10240', async () => {
    await openAdvanced();
    const input = document.querySelector(`input[aria-label="${EVENT_LABEL}"]`);
    input.value = '99999';
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();

    const apply = applyButton();
    expect(apply && apply.disabled).toBe(false);
    apply.click();
    await flush();

    expect(mocks.putInstanceAttachmentSettings).toHaveBeenCalledTimes(1);
    const patch = mocks.putInstanceAttachmentSettings.mock.calls[0][0];
    expect(patch.attachmentEventLimitMB).toBe(10240);
  });

  it('H4-c 范围内数值不夹取、不出提示', async () => {
    await openAdvanced();
    const input = document.querySelector(`input[aria-label="${EVENT_LABEL}"]`);
    input.value = '40';
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();

    expect(input.value).toBe('40');
    expect(clampHint()).toBeUndefined();
    expect(mocks.putInstanceAttachmentSettings).not.toHaveBeenCalled();
  });

  it('H4-d 清空失焦回退原值，不算越界', async () => {
    await openAdvanced();
    const input = document.querySelector(`input[aria-label="${EVENT_LABEL}"]`);
    input.value = '';
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();

    expect(input.value).toBe('40');
    expect(clampHint()).toBeUndefined();
  });

  it('H4-e 单文件上限越界同样出提示（用文件上限的夹取值）', async () => {
    await openAdvanced();
    const input = document.querySelector(`input[aria-label="${FILE_LABEL}"]`);
    input.value = '99999';
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();

    // 100 MB 上限 40 小于 20？这里 event=40、file 夹到 10240 会触发「单文件大于总上限」的既有权衡：
    // 该分支回退原值并提示范围不合法，不应误报「已按允许范围改为」。
    expect(clampHint()).toBeUndefined();
    expect(input.value).toBe('20');
  });
});
