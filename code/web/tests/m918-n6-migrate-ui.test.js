/**
 * 0.9.18 N6（口径 §2 N6��工令）：设置 → 高级 → 附件
 * 的「迁移附件」按钮。
 *
 * 六条最小验收里属于前端的那几条：
 *   ① 未迁移时按钮可见可点；
 *   ② 点击后显示「迁移中」、禁止再点；
 *   ③ 成功文案直接显示服务端中文回执（含条数与目标位置）；
 *   ④ 失败显示「迁移失败，已回滚到原位置：…」，按钮恢复可点；
 *   ⑤ 切「应用文件夹」时保留 NAS 路径（库→应用迁移靠它找源；见 account-dialog.js
 *      的 `attachmentRoot: instanceAttachment.root`）；
 *   ⑥ 打开设置页时若别的会话正在迁移，按钮直接进「迁移中」态。
 *
 * jsdom 无排版：像素由用户真机看（口径第 6 条）。上传侧 409 `attachment_migrating`
 * 由 `app/test/m918-n6-attachment-migrate.test.mjs` 覆盖，这里只测设置页。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
  confirmAction: vi.fn(),
  getInstanceAttachmentSettings: vi.fn(),
  putInstanceAttachmentSettings: vi.fn(),
  getAttachmentUsage: vi.fn(),
  listFolderRoots: vi.fn(),
  testAttachmentStorage: vi.fn(),
  getAttachmentMigrationStatus: vi.fn(),
  migrateAttachments: vi.fn(),
  changePassword: vi.fn(),
  logoutAll: vi.fn(async () => ({ ok: true })),
  updateProfile: vi.fn(async () => ({ ok: true })),
  listAdminUsers: vi.fn(async () => []),
}));

vi.mock('../src/js/api-client.js', async (importOriginal) => ({
  ...(await importOriginal()),
  ...mocks,
}));
vi.mock('../src/js/toast.js', () => ({ toast: mocks.toast }));
vi.mock('../src/js/proposals-panel.js', () => ({ confirmAction: mocks.confirmAction }));

const { openAccountDialog } = await import('../src/js/account-dialog.js');
const { DEFAULT_SETTINGS } = await import('../src/js/store.js');

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const MIGRATED = '已迁移 2 个附件到NAS 文件夹 /vol1/1000/FnCal';

const VALUES = {
  attachmentStorage: 'app',
  attachmentRoot: '',
  attachmentEventLimitMB: 25,
  attachmentFileLimitMB: 10,
  attachmentFileLimitEnabled: true,
  attachmentUserQuotaEnabled: false,
  attachmentUserQuotaGB: 5,
  minMB: 1,
  maxMB: 200,
  userQuotaMinGB: 1,
  userQuotaMaxGB: 10240,
};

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
  const page = opened.dialog.querySelector('.settings__page[aria-labelledby="settings-tab-advanced"]');
  expect(page).toBeTruthy();
  return page;
}

function migrateBtn() {
  return advancedPage().querySelector('.attachment-migrate [data-per-user="1"]');
}

function migrateState() {
  return advancedPage().querySelector('.attachment-migrate .settings__hint');
}

beforeEach(() => {
  document.body.replaceChildren();
  Object.values(mocks).forEach((fn) => fn.mockClear());
  mocks.getInstanceAttachmentSettings.mockResolvedValue({ ok: true, values: { ...VALUES }, canEdit: true });
  mocks.putInstanceAttachmentSettings.mockImplementation(async (patch) => ({
    ok: true,
    values: { ...VALUES, ...patch },
    canEdit: true,
  }));
  mocks.getAttachmentUsage.mockResolvedValue({ ok: true, total: 0, attachments: 0, thumbnails: 0 });
  mocks.listFolderRoots.mockResolvedValue({ authorisationEnabled: false, authorised: [], roots: [] });
  mocks.getAttachmentMigrationStatus.mockResolvedValue({ running: false, target: '', migrated: 0 });
  mocks.migrateAttachments.mockResolvedValue({
    ok: true,
    migrated: 2,
    target: 'library',
    targetLabel: '/vol1/1000/FnCal',
    message: MIGRATED,
  });
  mocks.confirmAction.mockImplementation(({ onConfirm }) => {
    if (onConfirm) onConfirm();
  });
  opened = openAccountDialog({ user: { username: 'alice', displayName: 'Alice', role: 'user' }, store: makeStore() });
});

afterEach(() => {
  if (opened) opened.close();
  opened = null;
  document.body.replaceChildren();
  vi.clearAllMocks();
});

describe('0.9.18 N6：附件迁移按钮（设置 → 高级 → 附件）', () => {
  it('N6-① 未迁移时按钮可见可点', async () => {
    await flush();
    const btn = migrateBtn();
    expect(btn).toBeTruthy();
    expect(btn.textContent).toBe('迁移附件');
    expect(btn.hidden).toBe(false);
    expect(btn.disabled).toBe(false);
  });

  it('N6-② 点击后确认、显示迁移中并禁再点', async () => {
    await flush();
    let resolveMigrate = null;
    mocks.migrateAttachments.mockImplementation(
      () => new Promise((resolve) => {
        resolveMigrate = resolve;
      }),
    );
    migrateBtn().click();
    await flush();

    expect(mocks.confirmAction).toHaveBeenCalledTimes(1);
    expect(mocks.migrateAttachments).toHaveBeenCalledTimes(1);
    const btn = migrateBtn();
    expect(btn.disabled).toBe(true);
    expect(btn.getAttribute('aria-busy')).toBe('true');
    expect(migrateState().textContent).toContain('正在迁移附件');
    expect(migrateState().dataset.state).toBe('running');

    resolveMigrate({ ok: true, migrated: 2, target: 'library', targetLabel: '/vol1/1000/FnCal', message: MIGRATED });
    await flush();
    expect(btn.disabled).toBe(false);
    expect(btn.hasAttribute('aria-busy')).toBe(false);
  });

  it('N6-③ 成功显示服务端中文回执（含条数与目标位置）', async () => {
    await flush();
    migrateBtn().click();
    await flush();
    expect(migrateState().textContent).toBe(MIGRATED);
    expect(migrateState().dataset.state).toBe('done');
  });

  it('N6-④ 失败显示已回滚文案，按钮恢复可点', async () => {
    await flush();
    mocks.migrateAttachments.mockRejectedValueOnce(new Error('磁盘空间不足'));
    migrateBtn().click();
    await flush();
    expect(migrateState().textContent).toBe('迁移失败，已回滚到原位置：磁盘空间不足');
    expect(migrateState().dataset.state).toBe('fail');
    expect(migrateBtn().disabled).toBe(false);
  });

  it('N6-⑤ 切「应用文件夹」时保留 NAS 路径（库→应用迁移靠它找源）', async () => {
    opened.close();
    document.body.replaceChildren();
    mocks.getInstanceAttachmentSettings.mockResolvedValue({
      ok: true,
      values: { ...VALUES, attachmentStorage: 'library', attachmentRoot: '/vol1/1000/FnCal' },
      canEdit: true,
    });
    opened = openAccountDialog({ user: { username: 'alice', role: 'admin' }, store: makeStore() });
    await flush();

    const radios = [...advancedPage().querySelectorAll('.settings__stack [role="radio"]')];
    const appRadio = radios.find((node) => node.textContent === '应用文件夹');
    const nasRadio = radios.find((node) => node.textContent === 'NAS 文件夹');
    expect(appRadio).toBeTruthy();
    expect(nasRadio).toBeTruthy();
    nasRadio.click();
    appRadio.click();
    await flush();

    const apply = [...opened.dialog.querySelectorAll('button')].find((node) => node.textContent === '应用');
    expect(apply).toBeTruthy();
    apply.click();
    await flush();

    const patch = mocks.putInstanceAttachmentSettings.mock.calls.at(-1)[0];
    expect(patch.attachmentStorage).toBe('app');
    // 保留 = 不显式清空：要么原样带上旧路径，要么干脆不带（服务端 merge 保留原值）。
    // 改坏的样子是 `attachmentRoot: ''`——那会把库根清掉，之后库→应用迁移找不到源。
    expect(patch.attachmentRoot).not.toBe('');
    expect(patch.attachmentRoot === undefined ? '/vol1/1000/FnCal' : patch.attachmentRoot).toBe('/vol1/1000/FnCal');
  });

  it('N6-⑥ 打开设置页时正在迁移 → 按钮禁用并显示迁移中', async () => {
    opened.close();
    document.body.replaceChildren();
    mocks.getAttachmentMigrationStatus.mockResolvedValue({
      running: true,
      target: 'library',
      migrated: 0,
      startedAt: new Date().toISOString(),
    });
    opened = openAccountDialog({ user: { username: 'alice', role: 'user' }, store: makeStore() });
    await flush();

    expect(migrateBtn().disabled).toBe(true);
    expect(migrateState().textContent).toContain('正在迁移附件');
    expect(migrateState().dataset.state).toBe('running');
  });
});
