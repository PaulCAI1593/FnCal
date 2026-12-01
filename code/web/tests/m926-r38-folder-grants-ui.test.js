/**
 * 0.9.26 R38：管理员「安全设置 → 其他用户 → 文件夹访问权限」。
 *
 * 口径（用户 2026-11-26 04:27 确认）：
 *   - 管理员给某个账号勾选可用的目录，选项就是「允许的文件夹」；
 *   - 其他用户「选择 NAS 文件夹」「绑定文件夹」只能用被勾选的目录；
 *   - 一个都不勾 = 看不到任何目录，不回退到全部授权目录；
 *   - 管理员自己不受此限制。
 *
 * 本文件只验前端：开关初值来自授予集、点击发 PUT（整体替换路径）、失败回滚开关、
 * 空态文案、页签里这一块的挂载位置。服务端断言在 app/test/m926-r38-folder-grants.test.mjs。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getSecuritySettings: vi.fn(),
  updateSecuritySettings: vi.fn(),
  generateSelfSignedCertificate: vi.fn(),
  uploadSecurityCertificate: vi.fn(),
  deleteSecurityCertificate: vi.fn(),
  getSecurityAudit: vi.fn(),
  unlockSecurityTarget: vi.fn(),
  beginTotpFor: vi.fn(),
  confirmTotpFor: vi.fn(),
  disableTotpFor: vi.fn(),
  regenerateRecoveryCodesFor: vi.fn(),
  listAppPasswordsFor: vi.fn(),
  createAppPasswordFor: vi.fn(),
  revokeAppPasswordFor: vi.fn(),
  beginOwnTotp: vi.fn(),
  confirmOwnTotp: vi.fn(),
  disableOwnTotp: vi.fn(),
  regenerateOwnRecoveryCodes: vi.fn(),
  listOwnAppPasswords: vi.fn(),
  createOwnAppPassword: vi.fn(),
  revokeOwnAppPassword: vi.fn(),
  listAuthSessions: vi.fn(),
  revokeAuthSession: vi.fn(),
  listAuthConnections: vi.fn(),
  revokeAuthConnection: vi.fn(),
  getFolderGrants: vi.fn(),
  putFolderGrants: vi.fn(),
  getProfile: vi.fn(),
  toast: vi.fn(),
}));

vi.mock('../src/js/api-client.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, ...mocks };
});
vi.mock('../src/js/toast.js', () => ({ toast: mocks.toast }));
vi.mock('../src/js/offline.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, isBlocked: () => false };
});

const { openSecuritySettingsDialog } = await import('../src/js/security-settings.js');
const { t } = await import('../src/i18n/index.js');

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const flushTwice = async () => { await flush(); await flush(); };

function makeSettings() {
  return {
    https: { enabled: false, httpPort: 5280, httpsPort: 5243, redirectHttp: true, allowHttp: false, hsts: false, hstsMaxAge: 31536000 },
    certificate: null,
    session: { idleMinutes: 720, absoluteDays: 7, revokeOnCredentialChange: true },
    lockout: { maxFailures: 5, lockMinutes: 15 },
    password: { minLength: 8, requireAlnum: false },
    whitelist: { enabled: false, entries: [] },
  };
}

function makeStatus() {
  return {
    https: { active: false, httpsPort: 5243, redirectHttp: true, hsts: false },
    certificate: null,
    session: { idleMinutes: 720, absoluteDays: 7 },
    lockout: { maxFailures: 5, lockMinutes: 15, accounts: [], addresses: [] },
    password: { minLength: 8, requireAlnum: false },
    whitelist: { enabled: false, entries: [], blockedCurrent: false },
    totp: { enabledAccounts: 0, totalAccounts: 1 },
    recentLoginFailures: 0,
  };
}

function makeAccount(overrides = {}) {
  return {
    id: 'acc-1',
    username: 'admin',
    displayName: '管理员',
    role: 'admin',
    totp: { enabled: false, confirmedAt: null, pending: false, recoveryCodesLeft: 0, recoveryCodesTotal: 0 },
    appPasswords: [],
    ...overrides,
  };
}

const ROOTS = [
  { path: '/vol1/photos', readable: true },
  { path: '/vol1/docs', readable: true },
];

function grantsPayload(users) {
  return { ok: true, grants: {}, users, roots: ROOTS, updatedAt: null, updatedBy: null };
}

const modal = () => document.querySelector('.security-modal');
const grantsSection = () => [...modal().querySelectorAll('.security-section')]
  .find((node) => node.querySelector('.security-section__title')?.textContent === t('security.section.folderGrants'));
const grantBlocks = () => [...grantsSection().querySelectorAll('.security-account')];
const switchesIn = (block) => [...block.querySelectorAll('input[role="switch"]')];

let openHandle = null;

beforeEach(() => {
  Object.values(mocks).forEach((fn) => fn.mockReset());
  mocks.getProfile.mockResolvedValue({ username: 'me', role: 'admin' });
  mocks.getSecuritySettings.mockResolvedValue({
    settings: makeSettings(),
    status: makeStatus(),
    accounts: [
      makeAccount({ id: 'acc-1', username: 'admin', displayName: '管理员' }),
      makeAccount({ id: 'acc-2', username: 'bob', displayName: 'Bob', role: 'user' }),
    ],
  });
  mocks.listAppPasswordsFor.mockResolvedValue([]);
  mocks.listOwnAppPasswords.mockResolvedValue([]);
  mocks.listAuthSessions.mockResolvedValue({ sessions: [] });
  mocks.listAuthConnections.mockResolvedValue({ connections: [] });
  mocks.getSecurityAudit.mockResolvedValue({ records: [] });
  window.matchMedia = () => ({
    matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
  });
  document.body.replaceChildren();
});

afterEach(() => {
  if (openHandle && typeof openHandle.close === 'function') openHandle.close();
  openHandle = null;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

async function openAdmin() {
  openHandle = openSecuritySettingsDialog({ user: { id: 'me', role: 'admin', username: 'me' } });
  await flushTwice();
}

describe('R38 文件夹访问权限：位置与授予初值', () => {
  it('长在「其他用户」页签里，标题与说明齐备', async () => {
    mocks.getFolderGrants.mockResolvedValue(grantsPayload([
      { id: 'acc-2', username: 'bob', displayName: 'Bob', role: 'user', paths: [] },
    ]));
    await openAdmin();
    const panel = modal().querySelector('#sec-panel-other');
    const section = [...panel.querySelectorAll('.security-section')]
      .find((node) => node.querySelector('.security-section__title')?.textContent === t('security.section.folderGrants'));
    expect(section).toBeTruthy();
    const hint = section.querySelector('.security-hint');
    expect(hint.textContent).toBe(t('security.folderGrants.hint'));
  });

  it('只列非管理员账号，每个允许根一枚开关', async () => {
    mocks.getFolderGrants.mockResolvedValue(grantsPayload([
      { id: 'acc-1', username: 'admin', displayName: '管理员', role: 'admin', paths: [] },
      { id: 'acc-2', username: 'bob', displayName: 'Bob', role: 'user', paths: ['/vol1/docs'] },
    ]));
    await openAdmin();
    const blocks = grantBlocks();
    expect(blocks).toHaveLength(1);
    expect(blocks[0].querySelector('.security-account__name').textContent).toBe('Bob');
    const switches = switchesIn(blocks[0]);
    expect(switches).toHaveLength(2);
    // 已授予的 /vol1/docs 默认开，未授予的 /vol1/photos 默认关。
    expect(switches.map((node) => node.checked)).toEqual([false, true]);
    expect(switches[1].getAttribute('aria-label'))
      .toBe(t('security.folderGrants.grantAria', { name: 'Bob', path: '/vol1/docs' }));
  });

  it('没勾任何目录时给空态说明', async () => {
    mocks.getFolderGrants.mockResolvedValue(grantsPayload([
      { id: 'acc-2', username: 'bob', displayName: 'Bob', role: 'user', paths: [] },
    ]));
    await openAdmin();
    const empty = grantBlocks()[0].querySelector('.security-hint:last-child');
    expect(empty.hidden).toBe(false);
    expect(empty.textContent).toBe(t('security.folderGrants.empty'));
  });
});

describe('R38 文件夹访问权限：保存与失败回滚', () => {
  it('打开一枚开关 → PUT 携带完整路径清单', async () => {
    mocks.getFolderGrants.mockResolvedValue(grantsPayload([
      { id: 'acc-2', username: 'bob', displayName: 'Bob', role: 'user', paths: ['/vol1/docs'] },
    ]));
    mocks.putFolderGrants.mockResolvedValue({ ok: true, userId: 'acc-2', paths: ['/vol1/docs', '/vol1/photos'] });
    await openAdmin();
    const photos = switchesIn(grantBlocks()[0])[0];
    photos.checked = true;
    photos.dispatchEvent(new window.Event('change'));
    await flushTwice();
    expect(mocks.putFolderGrants).toHaveBeenCalledWith('acc-2', ['/vol1/docs', '/vol1/photos']);
    expect(mocks.toast).toHaveBeenCalledWith(
      t('security.folderGrants.saved', { name: 'Bob' }),
      { variant: 'success' },
    );
    expect(photos.checked).toBe(true);
    expect(photos.disabled).toBe(false);
  });

  it('收回一枚开关 → PUT 里去掉该路径', async () => {
    mocks.getFolderGrants.mockResolvedValue(grantsPayload([
      { id: 'acc-2', username: 'bob', displayName: 'Bob', role: 'user', paths: ['/vol1/photos', '/vol1/docs'] },
    ]));
    mocks.putFolderGrants.mockResolvedValue({ ok: true, userId: 'acc-2', paths: ['/vol1/docs'] });
    await openAdmin();
    const photos = switchesIn(grantBlocks()[0])[0];
    photos.checked = false;
    photos.dispatchEvent(new window.Event('change'));
    await flushTwice();
    expect(mocks.putFolderGrants).toHaveBeenCalledWith('acc-2', ['/vol1/docs']);
  });

  it('保存失败 → 开关回到原状态并给失败提示', async () => {
    mocks.getFolderGrants.mockResolvedValue(grantsPayload([
      { id: 'acc-2', username: 'bob', displayName: 'Bob', role: 'user', paths: [] },
    ]));
    mocks.putFolderGrants.mockRejectedValue(Object.assign(new Error('boom'), { status: 500 }));
    await openAdmin();
    const photos = switchesIn(grantBlocks()[0])[0];
    photos.checked = true;
    photos.dispatchEvent(new window.Event('change'));
    await flushTwice();
    expect(photos.checked).toBe(false);
    expect(photos.disabled).toBe(false);
    expect(mocks.toast).toHaveBeenCalledWith(expect.any(String), { variant: 'danger' });
  });

  it('没有「允许的文件夹」时给配置引导，不渲染账号块', async () => {
    mocks.getFolderGrants.mockResolvedValue({
      ok: true, grants: {}, users: [], roots: [], updatedAt: null, updatedBy: null,
    });
    await openAdmin();
    expect(grantBlocks()).toHaveLength(0);
    expect(grantsSection().textContent).toContain(t('security.folderGrants.noRoots'));
  });
});
