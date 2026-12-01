/**
 * 0.9.26 R37：管理员「安全设置」加「其他用户」页签，其他账号的两步验证搬到该页。
 *
 * 口径（用户 2026-11-26）：
 *   - 页签顺序：我的安全 → 其他用户 → 登录访问 → 加密证书 → 审计；
 *   - 「其他账号的两步验证」整块（含账号列表节点）从「登录访问」页搬到「其他用户」页，
 *     搬的是已经预渲染的节点，不重建；
 *   - 这一版不加「文件夹访问权限」（权限口径还没定）。
 *
 * 窄屏：5 枚页签在 320 宽每格 51.8px，4 字全称比按钮内容盒宽 10.2px（headless 实测），
 * 所以 ≤360px 换 2 字短文案（我的 / 其他 / 登录 / 证书 / 审计），aria-label 仍是全称；
 * 字号与内边距一律不动。390 宽实测超出 0.2px、1280 宽富余 64px，都不换文案。
 *
 * 说明：本仓测试跑在 jsdom，没有排版引擎，量不出真实像素。这里断言「结构 + CSS 契约」，
 * 像素数字来自 headless 浏览器实测，写在 0.9.26 批次口径 R37 里。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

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
  getProfile: vi.fn(async () => ({ username: 'me', role: 'admin' })),
  toast: vi.fn(),
}));

vi.mock('../src/js/api-client.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, ...mocks, toast: undefined };
});
vi.mock('../src/js/toast.js', () => ({ toast: mocks.toast }));
vi.mock('../src/js/offline.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, isBlocked: () => false };
});

const { openSecuritySettingsDialog } = await import('../src/js/security-settings.js');
const { t } = await import('../src/i18n/index.js');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '..', 'src');
const READ = (rel) => readFileSync(path.join(SRC, rel), 'utf8');

const CALENDAR_CSS = READ('styles/calendar.css');

const stripComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');

/** 拆出所有 `@media (...) { ... }` 块（按花括号配平，块内允许嵌套规则）。 */
function mediaBlocks(css) {
  const src = stripComments(css);
  const out = [];
  let i = 0;
  while ((i = src.indexOf('@media', i)) !== -1) {
    const open = src.indexOf('{', i);
    if (open === -1) break;
    let depth = 0;
    let end = -1;
    for (let j = open; j < src.length; j += 1) {
      const ch = src[j];
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          end = j;
          break;
        }
      }
    }
    if (end === -1) break;
    out.push({ query: src.slice(i + '@media'.length, open).trim(), body: src.slice(open + 1, end) });
    i = end + 1;
  }
  return out;
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const flushTwice = async () => {
  await flush();
  await flush();
};

function makeSettings(overrides = {}) {
  return {
    https: { enabled: false, httpPort: 5280, httpsPort: 5243, redirectHttp: true, allowHttp: false, hsts: false, hstsMaxAge: 31536000 },
    certificate: null,
    session: { idleMinutes: 720, absoluteDays: 7, revokeOnCredentialChange: true },
    lockout: { maxFailures: 5, lockMinutes: 15 },
    password: { minLength: 8, requireAlnum: false },
    whitelist: { enabled: false, entries: [] },
    ...overrides,
  };
}

function makeStatus(overrides = {}) {
  return {
    https: { active: false, httpsPort: 5243, redirectHttp: true, hsts: false },
    certificate: null,
    session: { idleMinutes: 720, absoluteDays: 7 },
    lockout: { maxFailures: 5, lockMinutes: 15, accounts: [], addresses: [] },
    password: { minLength: 8, requireAlnum: false },
    whitelist: { enabled: false, entries: [], blockedCurrent: false },
    totp: { enabledAccounts: 0, totalAccounts: 1 },
    recentLoginFailures: 0,
    ...overrides,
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

const modal = () => document.querySelector('.security-modal');
const tabsAll = () => [...modal().querySelectorAll('[role="tab"]')];
const panelsAll = () => [...modal().querySelectorAll('[role="tabpanel"]')];
const panelTitles = (panel) => [...panel.querySelectorAll('.security-section__title')].map((n) => n.textContent);
const sectionByTitle = (root, title) => [...root.querySelectorAll('.security-section')]
  .find((node) => node.querySelector('.security-section__title')?.textContent === title);

let openHandle = null;

beforeEach(() => {
  Object.values(mocks).forEach((fn) => fn.mockReset());
  mocks.getProfile.mockResolvedValue({ username: 'me', role: 'admin' });
  mocks.getSecuritySettings.mockResolvedValue({
    settings: makeSettings(),
    status: makeStatus(),
    accounts: [
      makeAccount({ id: 'acc-1', username: 'admin', displayName: '管理员' }),
      makeAccount({ id: 'acc-2', username: 'bob', displayName: 'Bob' }),
    ],
  });
  mocks.listAppPasswordsFor.mockResolvedValue([]);
  mocks.listOwnAppPasswords.mockResolvedValue([]);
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

describe('R37 页签：5 枚，顺序 我的安全 → 其他用户 → 登录访问 → 加密证书 → 审计', () => {
  it('页签与面板顺序、aria 关联、默认只选中第一页', async () => {
    await openAdmin();
    const tabs = tabsAll();
    expect(tabs).toHaveLength(5);
    expect(tabs.map((node) => node.getAttribute('aria-label'))).toEqual([
      t('security.tabs.self'),
      t('security.tabs.other'),
      t('security.tabs.login'),
      t('security.tabs.cert'),
      t('security.tabs.audit'),
    ]);
    expect(tabs.map((node) => node.id)).toEqual([
      'sec-tab-self', 'sec-tab-other', 'sec-tab-login', 'sec-tab-cert', 'sec-tab-audit',
    ]);
    expect(tabs.map((node) => node.getAttribute('aria-controls'))).toEqual([
      'sec-panel-self', 'sec-panel-other', 'sec-panel-login', 'sec-panel-cert', 'sec-panel-audit',
    ]);
    expect(panelsAll().map((node) => node.id)).toEqual([
      'sec-panel-self', 'sec-panel-other', 'sec-panel-login', 'sec-panel-cert', 'sec-panel-audit',
    ]);
    // 默认只开 ①「我的安全」，新加的 ② 是 hidden。
    expect(tabs[0].getAttribute('aria-selected')).toBe('true');
    expect(tabs.filter((node) => node.getAttribute('aria-selected') === 'true')).toHaveLength(1);
    expect(panelsAll().filter((node) => node.hidden).map((node) => node.id)).toEqual([
      'sec-panel-other', 'sec-panel-login', 'sec-panel-cert', 'sec-panel-audit',
    ]);
  });

  it('4 字页签在 ≤360px 有 2 字短文案节点，aria-label 仍是全称；审计只有一个文字节点', async () => {
    await openAdmin();
    const [self, other, login, cert, audit] = tabsAll();
    const pairs = [
      [self, '我的安全', '我的'],
      [other, '其他用户', '其他'],
      [login, '登录访问', '登录'],
      [cert, '加密证书', '证书'],
    ];
    for (const [tab, full, short] of pairs) {
      expect(tab.querySelector('.security-tabs__label-full').textContent).toBe(full);
      expect(tab.querySelector('.security-tabs__label-short').textContent).toBe(short);
      // 读屏与用例都按全称（短文案只在 CSS 里切显隐）。
      expect(tab.getAttribute('aria-label')).toBe(full);
    }
    // 「审计」本来 2 字，不再套短文案节点。
    expect(audit.querySelector('.security-tabs__label-short')).toBeNull();
    expect(audit.textContent.trim()).toBe('审计');
  });

  it('i18n 键齐：other 与四个短文案键都在', () => {
    expect(t('security.tabs.other')).toBe('其他用户');
    expect(t('security.tabs.self.short')).toBe('我的');
    expect(t('security.tabs.other.short')).toBe('其他');
    expect(t('security.tabs.login.short')).toBe('登录');
    expect(t('security.tabs.cert.short')).toBe('证书');
  });
});

describe('R37 节点搬移：其他账号的两步验证整块搬到 ② 其他用户', () => {
  it('该组在 ② 面板内，登录访问面板里已经没有它', async () => {
    await openAdmin();
    const [self, other, login, cert, audit] = panelsAll();
    expect(panelTitles(self)).toEqual([
      t('security.section.totp'),
      t('security.section.dav'),
      t('security.section.devices'),
    ]);
    expect(panelTitles(other)).toEqual([
      t('security.section.otherTotp'),
      t('security.section.folderGrants'),
    ]);
    expect(panelTitles(login)).toEqual([
      t('security.section.activity'),
      t('security.section.policy'),
      t('security.section.proxy'),
    ]);
    expect(panelTitles(cert)).toEqual([t('security.section.https'), t('security.section.cert')]);
    expect(panelTitles(audit)).toEqual([t('security.section.audit'), t('security.section.diag')]);
  });

  it('账号列表与一次性验证码节点就在 ② 的 section 里，不另建一份', async () => {
    await openAdmin();
    const [self, other, login] = panelsAll();
    const section = sectionByTitle(other, t('security.section.otherTotp'));
    expect(section).toBeTruthy();
    expect(section.closest('[role="tabpanel"]').id).toBe('sec-panel-other');
    // 账号行：管理员 + Bob，全部挂在这一组里。
    const rows = [...section.querySelectorAll('.security-account')];
    expect(rows.length).toBe(2);
    const text = rows.map((node) => node.textContent).join(' ');
    expect(text).toContain('管理员');
    expect(text).toContain('Bob');
    // 登录访问面板与「我的安全」面板都不再含账号行。
    expect(login.querySelectorAll('.security-account')).toHaveLength(0);
    expect(self.querySelectorAll('.security-account')).toHaveLength(0);
    // 全弹窗只有这一份（没有复制品）。
    expect(modal().querySelectorAll('.security-account')).toHaveLength(2);
    // 一次性验证码/恢复码宿主（预渲染节点）跟着整块一起搬过来。
    expect(section.querySelectorAll('.security-onetime')).toHaveLength(1);
    expect(modal().querySelectorAll('.security-onetime')).toHaveLength(1);
    expect(section.querySelector('.security-body')).toBeTruthy();
  });
});

describe('R37 CSS 契约：只在 ≤360px 换短文案，字号与内边距不动', () => {
  it('短文案默认隐藏；≤360px 切显隐', () => {
    const css = stripComments(CALENDAR_CSS);
    expect(css).toMatch(/\.security-tabs__label-short\s*\{\s*display:\s*none;?\s*\}/);
    const narrow = mediaBlocks(CALENDAR_CSS).filter((block) => block.query.includes('360px'));
    const switcher = narrow.find((block) => block.body.includes('.security-tabs__label-full'));
    expect(switcher).toBeTruthy();
    expect(switcher.body).toMatch(/\.security-tabs__label-full\s*\{\s*display:\s*none;?\s*\}/);
    expect(switcher.body).toMatch(/\.security-tabs__label-short\s*\{\s*display:\s*inline;?\s*\}/);
    // 这一条不许顺手改字号或内边距（短文案足够放下，不需要压）。
    expect(switcher.body).not.toContain('font-size');
    expect(switcher.body).not.toContain('padding');
  });

  it('361–389 这一档收 1px 字号 + 2px 内边距，补上两档之间的余量（375 实测改前超 3.2px）', () => {
    const band = mediaBlocks(CALENDAR_CSS)
      .find((block) => block.query.includes('361px') && block.query.includes('389px'));
    expect(band).toBeTruthy();
    expect(band.body).toMatch(/\.settings__tabs\.security-tabs button\s*\{[\s\S]*?font-size:\s*var\(--fs-sm\)/);
    expect(band.body).toMatch(/padding-inline:\s*4px/);
    // 用双类选择器压过下面 ≤400 的 6px 规则（同层单类会被后写的覆盖）。
    expect(band.body).toContain('.settings__tabs.security-tabs button');
  });

  it('0.3.10/0.9.23 的兜底还在：≤360px 页签字号 --fs-sm，≤400px 横向内边距 6px', () => {
    const narrow360 = mediaBlocks(CALENDAR_CSS)
      .filter((block) => block.query.includes('360px'))
      .map((block) => block.body)
      .join('\n');
    expect(narrow360).toMatch(/\.security-tabs button\s*\{\s*font-size:\s*var\(--fs-sm\);?\s*\}/);
    const narrow400 = mediaBlocks(CALENDAR_CSS)
      .filter((block) => block.query.includes('400px'))
      .map((block) => block.body)
      .join('\n');
    expect(narrow400).toMatch(/\.settings__tabs button\s*\{\s*padding-inline:\s*6px;?\s*\}/);
  });
});
