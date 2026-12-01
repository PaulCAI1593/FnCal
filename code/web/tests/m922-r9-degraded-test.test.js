/**
 * 0.9.22 R9 最终口径（用户 2026-11-25 定稿，m00612）：测试写入的结果由按钮本体表达。
 * 0.9.26 R30：按钮默认文案与备份位置统一为「测试写入」（原「测试可写」）。
 *
 * 四态：默认「测试写入」→ 请求中禁用「测试中…」→ 成功绿底白字「可写」/ 失败红底白字
 * 「不可用」→ 结束恢复可点，再点重新探测。下方不出结果行；degraded 与非 degraded 同口径。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const mocks = {
  getAttachmentUsage: vi.fn(),
  getInstanceAttachmentSettings: vi.fn(),
  putInstanceAttachmentSettings: vi.fn(),
  listFolderRoots: vi.fn(),
  testAttachmentStorage: vi.fn(),
  toast: vi.fn(),
};

vi.mock('../src/js/api-client.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    getAttachmentUsage: mocks.getAttachmentUsage,
    getInstanceAttachmentSettings: mocks.getInstanceAttachmentSettings,
    putInstanceAttachmentSettings: mocks.putInstanceAttachmentSettings,
    listFolderRoots: mocks.listFolderRoots,
    testAttachmentStorage: mocks.testAttachmentStorage,
  };
});
vi.mock('../src/js/toast.js', () => ({ toast: mocks.toast }));
vi.mock('../src/js/folder-browser.js', () => ({ openFolderBrowser: vi.fn() }));
vi.mock('../src/js/proposals-panel.js', () => ({ confirmAction: vi.fn() }));

const { openAccountDialog } = await import('../src/js/account-dialog.js');
const { DEFAULT_SETTINGS } = await import('../src/js/store.js');

const flush = () => new Promise((r) => setTimeout(r, 0));
const CSS = fs.readFileSync(path.join(process.cwd(), 'src/styles/calendar.css'), 'utf8');
const ACCOUNT = fs.readFileSync(path.join(process.cwd(), 'src/js/account-dialog.js'), 'utf8');

const SETTINGS = {
  attachmentStorage: 'library',
  attachmentRoot: '/vol1/1000/attachments',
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
    totalBytes: 0,
    attachmentBytes: 0,
    thumbnailBytes: 0,
    count: 0,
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
// 0.9.26 R30：「测试写入」从路径行挪到「迁移附件」同一行（.attachment-actions），
// 不再挂在 .attachment-root 里。
const testBtn = () => opened.dialog.querySelector('.attachment-actions .settings__btn');

async function open() {
  opened = openAccountDialog({ user: { username: 'admin', role: 'admin' }, store: makeStore(), tab: 'advanced' });
  await flush();
  await flush();
  return testBtn();
}

describe('0.9.22 R9 测试可写：按钮三态', () => {
  beforeEach(() => {
    document.body.replaceChildren();
    document.head.replaceChildren();
    localStorage.clear();
    mocks.getAttachmentUsage.mockResolvedValue(USAGE);
    mocks.getInstanceAttachmentSettings.mockResolvedValue({ values: { ...SETTINGS }, canEdit: true });
    mocks.listFolderRoots.mockResolvedValue({
      permission: { state: 'unknown' },
      roots: [SETTINGS.attachmentRoot],
      authorised: ['/vol1/1000'],
    });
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
    mocks.testAttachmentStorage.mockReset();
  });

  it('默认态：「测试写入」可点、无 data-state、下方无结果行', async () => {
    const btn = await open();
    expect(btn.textContent.trim()).toBe('测试写入');
    expect(btn.disabled).toBe(false);
    expect(btn.dataset.state).toBeUndefined();
    // 结果行已删；`.attachment-root` 里只剩 restartHint 与 aiHint 两条说明。
    expect(opened.dialog.querySelectorAll('.attachment-root p[data-state]').length).toBe(0);
    expect(opened.dialog.querySelectorAll('.attachment-root .settings__hint').length).toBe(2);
  });

  it('请求中：禁用 + 「测试中…」，且先清掉上次结果色', async () => {
    let resolveProbe;
    mocks.testAttachmentStorage.mockReturnValue(new Promise((r) => { resolveProbe = r; }));
    const btn = await open();
    btn.click();
    await flush();
    expect(btn.disabled).toBe(true);
    expect(btn.textContent.trim()).toBe('测试中…');
    expect(btn.dataset.state).toBeUndefined();

    resolveProbe({ writable: true, readable: true, degraded: true });
    await flush();
    await flush();
    expect(btn.disabled).toBe(false);
    expect(btn.textContent.trim()).toBe('可写');
    expect(btn.dataset.state).toBe('ok');
  });

  it('degraded + 写入成功/失败：绿「可写」/ 红「不可用」两态一致', async () => {
    mocks.testAttachmentStorage.mockResolvedValue({ writable: true, readable: true, degraded: true });
    const btn = await open();
    btn.click();
    await flush();
    await flush();
    expect(btn.textContent.trim()).toBe('可写');
    expect(btn.dataset.state).toBe('ok');

    mocks.testAttachmentStorage.mockResolvedValue({ writable: false, readable: false, degraded: true });
    btn.click();
    await flush();
    await flush();
    expect(btn.textContent.trim()).toBe('不可用');
    expect(btn.dataset.state).toBe('fail');
  });

  it('非 degraded 同口径；结束后连点两次发两次请求', async () => {
    mocks.testAttachmentStorage.mockResolvedValue({ writable: true, readable: true });
    const btn = await open();

    btn.click();
    await flush();
    await flush();
    expect(btn.dataset.state).toBe('ok');

    btn.click();
    await flush();
    await flush();
    expect(mocks.testAttachmentStorage).toHaveBeenCalledTimes(2);
    expect(btn.textContent.trim()).toBe('可写');
    expect(btn.disabled).toBe(false);
  });

  it('失败给「不可用」并在结束恢复可点（按可编辑，不按上次结果）', async () => {
    mocks.testAttachmentStorage.mockRejectedValue(new Error('network down'));
    const btn = await open();
    btn.click();
    await flush();
    await flush();
    expect(btn.textContent.trim()).toBe('不可用');
    expect(btn.dataset.state).toBe('fail');
    expect(btn.disabled).toBe(false);
    expect(mocks.toast).toHaveBeenCalled();

    mocks.testAttachmentStorage.mockResolvedValue({ writable: true, readable: true });
    btn.click();
    await flush();
    await flush();
    expect(btn.textContent.trim()).toBe('可写');
  });

  it('重新聚焦不丢样式：blur 再 focus，文字与 data-state 不变', async () => {
    mocks.testAttachmentStorage.mockResolvedValue({ writable: true, readable: true });
    const btn = await open();
    btn.click();
    await flush();
    await flush();

    const other = opened.dialog.querySelector('.attachment-root input');
    other.focus();
    btn.focus();
    expect(btn.dataset.state).toBe('ok');
    expect(btn.textContent.trim()).toBe('可写');
    // 源码里没有 blur/focus 处理去重置状态。
    expect(ACCOUNT).not.toMatch(/attachmentRootTest\.addEventListener\('blur'/);
  });

  it('上色规则：成功绿底白字、失败红底白字，颜色取自 token，按钮不折行', () => {
    expect(CSS).toMatch(/\.settings__btn\[data-state='ok'\]\s*\{[^}]*background:\s*var\(--success-ink\)[^}]*color:\s*#fff/);
    expect(CSS).toMatch(/\.settings__btn\[data-state='fail'\]\s*\{[^}]*background:\s*var\(--danger-ink\)[^}]*color:\s*#fff/);
    // 不折行由 B9 的 `.attachment-root .folder-field__row .btn` nowrap 保底，断言它还在。
    expect(CSS).toMatch(/\.attachment-root \.folder-field__row \.btn\s*\{[^}]*white-space:\s*nowrap/);
  });
});
