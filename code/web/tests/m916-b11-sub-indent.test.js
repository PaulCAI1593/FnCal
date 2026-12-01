/**
 * 0.9.16 B11：备份目的地三块与计划块去掉双重缩进（派单 m01933）。
 *
 * 依据 `design/0.9.16-B10-设置子容器缩进-规格.md` §2–§6：
 *  - 含标签行的容器改 `.settings__stack`（无缩进），NAS / WebDAV / S3 / scheduleBox 四处；
 *  - `encryptionPassRow` / `confirmRow`（无标签补充内容）保留 `.settings__sub`；
 *  - 零新增 CSS、零新令牌。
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

async function openAdvanced(kind = 's3') {
  mocks.getBackupSettings.mockImplementation(async () => ({
    ok: true,
    settings: {
      enabled: false,
      scope: { settings: true, calendars: false, attachments: false },
      destination: { kind, path: '', url: '', endpoint: '', bucket: '', accessKeyId: '', region: 'us-east-1', prefix: '' },
      schedule: { kind: 'daily', time: '03:30', weekday: 1, everyDays: 3 },
      retention: 5,
      encryption: { enabled: false, hasKey: false },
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

function blocksByRowCount() {
  return Array.from(document.querySelectorAll('.settings__stack')).map((node) => ({
    cls: node.className,
    rows: node.querySelectorAll('.settings__row').length,
  }));
}

describe('0.9.16 B11 子容器缩进', () => {
  beforeEach(() => {
    mocks.getBackupSettings.mockReset();
    document.body.replaceChildren();
  });

  afterEach(() => {
    document.body.replaceChildren();
  });

  it('NAS / WebDAV / S3 / schedule 四处含标签行的容器改用 settings__stack，不再套 settings__sub', async () => {
    await openAdvanced('s3');
    const stacks = blocksByRowCount();
    // NAS 1 行 + hint、WebDAV 3 行、S3 6 行、schedule 6 行（0.9.26 R25 加「日期」行；
    // weekly/everyNDays 行隐藏但仍在 DOM）
    expect(stacks.length).toBeGreaterThanOrEqual(4);
    const counts = stacks.map((s) => s.rows).sort((a, b) => a - b);
    expect(counts).toEqual(expect.arrayContaining([1, 3, 6, 6]));
    for (const stack of stacks) expect(stack.cls).toContain('settings__stack');
  });

  it('源码里四个容器不再用 settings__sub；口令行与确认行 0.9.17 U7/U8 改口径为标准行', () => {
    expect(SRC).toContain("const nasBox = el('div', { class: 'settings__stack' }");
    expect(SRC).toContain("const webdavBox = el('div', { class: 'settings__stack' }");
    expect(SRC).toContain("const s3Box = el('div', { class: 'settings__stack' }");
    // 0.9.25（R20）：备份表单加作用域类，宽度规则只在本区生效。
    expect(SRC).toContain("const scheduleBox = el('div', { class: 'settings__stack backup-schedule' }");
    // 0.9.17 U7/U8 改口径：口令行与二次确认行由缩进子区改为带标签的标准行。
    expect(SRC).toContain("const encryptionPassRow = el('div', { class: 'settings__row'");
    expect(SRC).toContain("const confirmRow = el('div', { class: 'settings__row'");
  });

  it('CSS：settings__sub 的 124px 缩进保留，settings__stack 无缩进（零新增）', () => {
    const sub = /\.settings__sub\s*\{([^}]*)\}/.exec(CSS);
    expect(sub).toBeTruthy();
    expect(sub[1]).toContain('padding-left: 124px');
    const stack = /\.settings__stack\s*\{([^}]*)\}/.exec(CSS);
    expect(stack).toBeTruthy();
    expect(stack[1]).toContain('display: flex');
    expect(stack[1]).not.toContain('padding-left');
  });

  it('S3 块内标签与参考行标签同一网格列（DOM 层级规则）', async () => {
    await openAdvanced('s3');
    const stack = Array.from(document.querySelectorAll('.settings__stack')).find((n) => n.querySelectorAll('.settings__row').length === 6);
    expect(stack).toBeTruthy();
    expect(stack.parentElement.contains(stack)).toBe(true);
    // 容器自身不是缩进壳：既不是 settings__sub，也没有内联 padding
    expect(stack.classList.contains('settings__sub')).toBe(false);
    expect(stack.getAttribute('style') || '').not.toContain('padding-left');
  });
});
