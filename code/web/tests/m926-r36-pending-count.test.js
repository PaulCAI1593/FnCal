/**
 * 0.9.26 R36（用户 2026-11-26「这里改动之后改回去还是显示未应用」）：
 * 每一类控件走「改成 A → 改回原值」，未应用计数必须回到 0。
 *
 * 根因（复现所得）：
 *   1. 备份「周期」从每月改回每天，暂存里仍留着只属于每月的 dayOfMonth；
 *   2. 备份位置选过 NAS 文件夹再改回「应用文件夹」，暂存里仍留着 root；
 *   3. 附件存放位置挑过 NAS 路径再切回「应用文件夹」，暂存的 attachmentRoot 与基线不等。
 * 修法：备份侧 prunePending 比较前按当前分支剪掉不适用子字段（BRANCH_FIELDS）；
 *       附件侧切回应用文件夹且基线本就非 library 时，root 退回基线。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const mocks = {
  getAttachmentUsage: vi.fn(),
  getInstanceAttachmentSettings: vi.fn(),
  putInstanceAttachmentSettings: vi.fn(),
  getBackupSettings: vi.fn(),
  getBackupStatus: vi.fn(),
  listBackupFiles: vi.fn(),
  putBackupSettings: vi.fn(),
  testBackupDestination: vi.fn(),
};

vi.mock('../src/js/api-client.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, ...mocks };
});
vi.mock('../src/js/toast.js', () => ({ toast: vi.fn() }));
vi.mock('../src/js/folder-browser.js', () => ({
  openFolderBrowser: vi.fn((opts) => {
    if (opts && typeof opts.onPick === 'function') opts.onPick('/vol2/1000/Docker/FnCal/备份');
  }),
}));
vi.mock('../src/js/proposals-panel.js', () => ({ confirmAction: vi.fn() }));

const { openAccountDialog } = await import('../src/js/account-dialog.js');
const { DEFAULT_SETTINGS } = await import('../src/js/store.js');

const flush = (n = 4) => new Promise((resolve) => {
  let i = 0;
  const step = () => (++i >= n ? resolve() : setTimeout(step, 0));
  setTimeout(step, 0);
});

const INSTANCE = {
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

const BACKUP = {
  enabled: false,
  retention: 5,
  auto: false,
  scope: { settings: true, calendars: true, attachments: false },
  schedule: { kind: 'daily', time: '03:30', weekday: 1, everyDays: 3 },
  destination: { kind: 'local' },
  encryption: { enabled: false, hasKey: false },
};

function makeStore() {
  const state = { ...DEFAULT_SETTINGS };
  const calendars = [{ id: 'default', displayName: '我的日历', type: 'vevent', color: '#3272d9', davAccess: 'rw' }];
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

function badge(dialog) {
  const node = dialog.querySelector('.settings__pending-count');
  if (!node || node.hidden) return 0;
  const m = /(\d+)/.exec(node.textContent || '');
  return m ? Number(m[1]) : 0;
}

function setValue(input, value) {
  input.value = String(value);
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('临时探针：改回原值后未应用计数归零', () => {
  let opened = null;
  beforeEach(() => {
    document.body.replaceChildren();
    document.head.replaceChildren();
    localStorage.clear();
    mocks.getAttachmentUsage.mockResolvedValue({
      usage: {
        totalBytes: 0, attachmentBytes: 0, thumbnailBytes: 0, count: 0,
        quota: { enabled: false, gb: 5, bytes: 0, percent: 0, warn: false, warning: '' },
      },
    });
    mocks.getInstanceAttachmentSettings.mockResolvedValue({ values: { ...INSTANCE }, canEdit: true });
    mocks.putInstanceAttachmentSettings.mockImplementation(async (patch) => ({
      values: { ...INSTANCE, ...patch }, canEdit: true,
    }));
    mocks.getBackupSettings.mockResolvedValue({ settings: { ...BACKUP } });
    mocks.getBackupStatus.mockResolvedValue({ status: {} });
    mocks.listBackupFiles.mockResolvedValue({ items: [] });
    mocks.putBackupSettings.mockImplementation(async (patch) => ({ settings: { ...BACKUP, ...patch } }));
    mocks.testBackupDestination.mockResolvedValue({ ok: true });
    opened = openAccountDialog({ user: { username: 'admin', role: 'admin' }, store: makeStore(), tab: 'advanced' });
  });
  afterEach(() => {
    if (opened) opened.close();
    opened = null;
    document.body.replaceChildren();
  });

  it('R36-1 逐类控件改成 A → 改回，计数都归零', async () => {
    await flush(6);
    const dialog = opened.dialog;
    const page = dialog.querySelector('#settings-page-advanced');
    expect(page).toBeTruthy();
    const report = [];
    expect(badge(dialog)).toBe(0);

    // ① 备份「保留数量」数字框
    let input = page.querySelector('input[aria-label="保留数量"]');
    if (input) {
      setValue(input, 7);
      report.push(['retention 改 7', badge(dialog)]);
      setValue(input, 5);
      report.push(['retention 改回 5', badge(dialog)]);
    } else report.push(['retention 未找到', -1]);

    // ② 备份位置分段：NAS → 应用文件夹
    let seg = page.querySelector('[aria-label="备份位置"]');
    if (seg) {
      const nas = [...seg.querySelectorAll('[role="radio"]')].find((b) => b.textContent.includes('NAS'));
      const local = [...seg.querySelectorAll('[role="radio"]')].find((b) => b.textContent.includes('应用文件夹'));
      nas.click();
      await flush(2);
      report.push(['备份位置 改 NAS', badge(dialog)]);
      local.click();
      await flush(2);
      report.push(['备份位置 改回应用文件夹', badge(dialog)]);
    } else report.push(['备份位置 未找到', -1]);

    // ②b 周期：每月 → 每天
    let kindSelect = page.querySelector('select[aria-label="周期"]');
    if (kindSelect) {
      setValue(kindSelect, 'monthly');
      await flush(2);
      report.push(['周期 改每月', badge(dialog)]);
      setValue(kindSelect, 'daily');
      await flush(2);
      report.push(['周期 改回每天', badge(dialog)]);
    } else report.push(['周期 未找到', -1]);

    // ②c 备份位置：选 NAS 文件夹 → 改回应用文件夹（此处是用户最可能的路径）
    seg = page.querySelector('[aria-label="备份位置"]');
    if (seg) {
      const radios = [...seg.querySelectorAll('[role="radio"]')];
      const nas = radios.find((b) => b.textContent.includes('NAS'));
      const local = radios.find((b) => b.textContent.includes('应用'));
      nas.click();
      await flush(2);
      const nasInput = page.querySelector('input[aria-label="NAS 文件夹路径"]');
      const pickRow = nasInput ? nasInput.closest('.folder-field__row') : null;
      const pickBtn = pickRow ? [...pickRow.querySelectorAll('button')].find((b) => b.textContent === '选择 NAS 文件夹') : null;
      if (pickBtn) { pickBtn.click(); await flush(2); report.push(['备份位置 选完文件夹', badge(dialog)]); }
      local.click();
      await flush(2);
      report.push(['备份位置 选过文件夹后改回应用', badge(dialog)]);
    }

    // ③ 自动备份开关
    const autoInput = page.querySelector('input[aria-label="自动备份"]');
    if (autoInput) {
      autoInput.click();
      await flush(2);
      report.push(['自动备份 开', badge(dialog)]);
      autoInput.click();
      await flush(2);
      report.push(['自动备份 改回关', badge(dialog)]);
    } else report.push(['自动备份 未找到', -1]);

    // ④ 附件存放位置分段：NAS 文件夹 → 应用文件夹
    seg = page.querySelector('[aria-label="附件存放位置"]');
    if (seg) {
      const radios = [...seg.querySelectorAll('[role="radio"]')];
      const nas = radios.find((b) => b.textContent.includes('NAS'));
      const app = radios.find((b) => b.textContent.includes('应用'));
      nas.click();
      await flush(2);
      report.push(['附件存放位置 改 NAS', badge(dialog)]);
      app.click();
      await flush(2);
      report.push(['附件存放位置 改回应用', badge(dialog)]);
    } else report.push(['附件存放位置 未找到', -1]);

    // ⑤ 每用户配额数字框
    input = page.querySelector('input[aria-label="每用户附件配额（GB）"]');
    if (input) {
      setValue(input, 6);
      report.push(['配额 改 6', badge(dialog)]);
      setValue(input, 5);
      report.push(['配额 改回 5', badge(dialog)]);
    } else report.push(['配额框 未找到（aria-label 变了）', -1]);

    // ⑥ 每用户配额开关
    const quotaToggle = page.querySelector('input[aria-label="启用每用户附件配额"]');
    if (quotaToggle) {
      quotaToggle.click();
      await flush(2);
      report.push(['配额开关 开', badge(dialog)]);
      quotaToggle.click();
      await flush(2);
      report.push(['配额开关 改回关', badge(dialog)]);
    } else report.push(['配额开关 未找到', -1]);

    // ⑦ 40 / 20 两个数字框
    for (const [label, id] of [['每个日程的附件总大小上限（MB）', 'event'], ['单一文件大小上限（MB）', 'file']]) {
      input = page.querySelector(`input[aria-label="${label}"]`);
      if (!input) { report.push([`${id} 未找到`, -1]); continue; }
      const base = input.value;
      setValue(input, Number(base) + 1);
      report.push([`${id} +1`, badge(dialog)]);
      setValue(input, base);
      report.push([`${id} 改回`, badge(dialog)]);
    }

    // 每条「改回」都必须回到 0；「改 A」必须升到 1（证明这条控件确实进了计数）。
    const backToZero = report.filter(([name]) => /改回|改回关$|改回应用|改回每天|改回应用文件夹/.test(name));
    expect(backToZero.length).toBeGreaterThanOrEqual(8);
    for (const [name, count] of backToZero) expect([name, count]).toEqual([name, 0]);
    const changed = report.filter(([name]) => /^(retention 改 7|备份位置 改 NAS|周期 改每月|自动备份 开|配额 改 6|event \+1|file \+1)$/.test(name));
    expect(changed.length).toBe(7);
    for (const [name, count] of changed) expect([name, count]).toEqual([name, 1]);
    expect(badge(dialog)).toBe(0);
  });
});
