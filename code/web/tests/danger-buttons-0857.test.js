/**
 * 0.8.57（任务书第三节 / 第四节 / 第七节）：危险按钮按语义三档 + 触控命中区 + E1/E2。
 *
 * 覆盖：
 *  - 确认弹窗主按钮 = `.btn--danger-solid`，同排实心红恰好 1 个；
 *  - 编辑器页脚「删除」= `.btn--danger-outline`，不再裸红字；
 *  - 六处确认弹窗与两处页面级破坏动作的类名写死在源码里（逐文件断言）；
 *  - 两档危险按钮的 hover/active/focus-visible/disabled 齐全；
 *  - 四处触控命中区在 `pointer: coarse` 下 ≥ 44，且 ≤420 的 32px 规则之后仍生效；
 *  - 红字对比度 ≥ 4.5:1（浅色 / 深色两套 token）；
 *  - E1/E2：TypeError('Failed to fetch') 只出中文，英文不外露。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const mocks = vi.hoisted(() => ({
  listAdminUsers: vi.fn(),
  getSecuritySettings: vi.fn(),
}));

vi.mock('../src/js/api-client.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    listAdminUsers: mocks.listAdminUsers,
    getSecuritySettings: mocks.getSecuritySettings,
  };
});

const { t } = await import('../src/i18n/index.js');
const { confirmDialogThen } = await import('../src/js/security-settings.js');
const { openAdminUsersDialog } = await import('../src/js/admin-users.js');
const { createEventModal } = await import('../src/js/modal.js');
const { DEFAULT_SETTINGS } = await import('../src/js/store.js');

const SRC = path.join(process.cwd(), 'src');
const read = (rel) => fs.readFileSync(path.join(SRC, rel), 'utf8');
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const ADMIN = { id: 'a1', username: 'admin', displayName: 'Admin', role: 'admin' };

let dialog;

function makeStore(overrides = {}) {
  const settings = { ...DEFAULT_SETTINGS, ...overrides };
  return {
    getSettings: () => ({ ...settings }),
    getEvent: () => null,
    getTask: () => null,
    saveEvent: async (e) => e,
    saveTask: async (task) => task,
    deleteTask: async () => {},
    applyOutOfOffice: async () => ({ declined: [], undo() {} }),
  };
}

describe('危险按钮三档（0.8.57）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    mocks.listAdminUsers.mockReset();
    mocks.getSecuritySettings.mockReset();
  });
  afterEach(() => {
    if (dialog && typeof dialog.close === 'function') dialog.close();
    document.body.innerHTML = '';
  });

  it('确认弹窗主按钮是实心红，同排实心红恰好 1 个', () => {
    const confirm = confirmDialogThen('删除该凭据？', async () => {});
    const foot = document.querySelector('.security-confirm-modal .modal__foot');
    const solid = foot.querySelectorAll('.btn--danger-solid');
    expect(solid.length).toBe(1);
    expect(solid[0].textContent).toBe(t('security.confirm.ok'));
    // 不许再出现裸红字主按钮
    expect(foot.querySelectorAll('.btn--danger').length).toBe(0);
    confirm.close();
  });

  it('编辑器页脚「删除」是红描边，不是裸红字', () => {
    const modal = createEventModal({ store: makeStore() });
    modal.openEdit({
      id: 'e1',
      title: '评审',
      start: new Date(2026, 10, 22, 9, 0).getTime(),
      end: new Date(2026, 10, 22, 10, 0).getTime(),
      color: 'blue',
      reminders: [],
    });
    const foot = document.querySelector('.modal--editor .modal__foot');
    const del = foot.querySelector('.btn--danger-outline');
    expect(del).toBeTruthy();
    expect(del.textContent.trim()).toBe(t('common.delete'));
    expect(foot.querySelectorAll('.btn--danger').length).toBe(0);
    modal.close();
  });

  it('六处确认弹窗源码都用 btn--danger-solid', () => {
    expect(read('js/admin-users.js')).toMatch(
      /btn btn--danger-solid', type: 'submit', text: t\('admin\.delete\.confirm'\)/,
    );
    expect(read('js/calendar-dialog.js')).toMatch(
      /btn btn--danger-solid',\n\s+type: 'button',\n\s+text: t\('common\.delete'\)/,
    );
    expect(read('js/security-settings.js')).toMatch(
      /btn btn--danger-solid', type: 'button', text: confirmLabel/,
    );
    const tags = read('js/tags-settings.js');
    expect(tags).toMatch(/btn btn--danger-solid',\n\s+type: 'button',\n\s+text: t\('settings\.tags\.delete'\)/);
    expect(tags).toMatch(/btn btn--danger-solid',\n\s+type: 'button',\n\s+text: t\('settings\.tags\.groupDelete'\)/);
    expect(read('js/account-dialog.js')).toMatch(
      /btn btn--danger-solid', type: 'button', text: t\('settings\.discardLeave'\)/,
    );
  });

  it('页面级破坏动作是红描边，行内保持红字', () => {
    expect(read('js/ai-settings.js')).toMatch(/btn btn--danger-outline ai-trash__clear'/);
    expect(read('js/ai-settings.js')).toMatch(/btn btn--danger-outline ai-editor__delete'/);
    // 凭据行内「删除」与「编辑」成对，仍是红字（密排行内）
    expect(read('js/ai-settings.js')).toMatch(/btn btn--danger ai-cred-delete'/);
    // 标签表行内不动
    expect(read('js/tags-settings.js')).not.toMatch(/tag-table__action--danger[^']*btn--danger-solid/);
  });

  it('两档危险按钮的 hover / active / focus-visible / disabled 齐全', () => {
    const css = read('styles/calendar.css');
    for (const cls of ['btn--danger-outline', 'btn--danger-solid']) {
      expect(css, `${cls} hover`).toMatch(new RegExp(`\\.${cls}:hover`));
      expect(css, `${cls} active`).toMatch(new RegExp(`\\.${cls}:active`));
      expect(css, `${cls} focus-visible`).toMatch(new RegExp(`\\.${cls}:focus-visible`));
      expect(css, `${cls} disabled`).toMatch(new RegExp(`\\.${cls}:disabled`));
    }
  });

  it('四处触控命中区在触屏 ≥44，且压过 ≤420 的 32px 规则', () => {
    const css = read('styles/calendar.css');
    const layout = read('styles/layout.css');

    const searchCoarse = css.match(/@media \(pointer: coarse\) \{[^}]*\.search__date-btn,[^}]*\.search__filter-clear[^}]*\}/s);
    expect(searchCoarse, '搜索日期 / 清除的触屏块').toBeTruthy();
    expect(searchCoarse[0]).toMatch(/height: 44px/);

    const aiBase = css.indexOf('@media (max-width: 420px)', css.indexOf('.settings__section-actions'));
    const aiCoarse = css.indexOf('@media (pointer: coarse)', aiBase);
    expect(aiBase).toBeGreaterThan(-1);
    expect(aiCoarse, '触屏块必须排在 420 块之后').toBeGreaterThan(aiBase);
    const aiCoarseBlock = css.slice(aiCoarse, aiCoarse + 400);
    expect(aiCoarseBlock).toMatch(/\.settings__section-actions \.btn\s*\{[\s\S]*?width: 44px;[\s\S]*?height: 44px;[\s\S]*?min-height: 44px;/);

    expect(layout).toMatch(/\.modal--editor \.reminders__remove \{\s*width: 44px;\s*height: 44px;\s*\}/);
    // 桌面仍是 30（基础规则没被抬）
    expect(layout).toMatch(/\.modal--editor \.reminders__remove,[\s\S]*?width: 30px;\s*height: 30px;/);
  });

  it('E4：死 CSS .rr-ends-line .input[type="date"] 已删除', () => {
    expect(read('styles/layout.css')).not.toContain(".rr-ends-line .input[type='date']");
  });

  it('红字对背景对比度 ≥ 4.5:1（浅色与深色）', () => {
    const tokens = read('styles/tokens.css');
    const hex = (h) => [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
    const lum = (rgb) => {
      const [r, g, b] = rgb.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const ratio = (a, b) => {
      const [l1, l2] = [lum(a), lum(b)].sort((x, y) => y - x);
      return (l1 + 0.05) / (l2 + 0.05);
    };

    const lightInk = /--danger-ink:\s*#([0-9a-f]{6})/i.exec(tokens)[1];
    const lightSurface = /--gray-0:\s*#([0-9a-f]{6})/i.exec(tokens)[1];
    expect(ratio(hex(lightInk), hex(lightSurface))).toBeGreaterThanOrEqual(4.5);

    const darkStart = tokens.indexOf("[data-theme='dark']");
    const darkBlock = tokens.slice(darkStart, tokens.indexOf('@media (prefers-color-scheme: dark)'));
    expect(darkBlock).toMatch(/--danger-ink:\s*var\(--danger\)/);
    const darkInk = /--danger:\s*#([0-9a-f]{6})/i.exec(darkBlock)[1];
    const darkSurface = /--gray-0:\s*#([0-9a-f]{6})/i.exec(darkBlock)[1];
    expect(ratio(hex(darkInk), hex(darkSurface))).toBeGreaterThanOrEqual(4.5);
  });
});

describe('E1 / E2：英文异常不外露（0.8.57）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    mocks.listAdminUsers.mockReset();
    mocks.getSecuritySettings.mockReset();
  });
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('E1 管理员账号列表加载失败：只出中文', async () => {
    mocks.listAdminUsers.mockRejectedValue(new TypeError('Failed to fetch'));
    dialog = openAdminUsersDialog({ currentUser: ADMIN });
    await flush();
    await flush();
    const status = document.querySelector('.admin-status');
    expect(status).toBeTruthy();
    expect(status.textContent).not.toContain('Failed');
    expect(status.textContent).toBe(t('error.network'));
  });

  it('E2 安全设置加载失败：只出中文，源码走 friendlyError', async () => {
    mocks.getSecuritySettings.mockRejectedValue(new TypeError('Failed to fetch'));
    const { openSecuritySettingsDialog } = await import('../src/js/security-settings.js');
    dialog = openSecuritySettingsDialog({ user: ADMIN });
    await flush();
    await flush();
    const text = document.body.textContent;
    expect(text).not.toContain('Failed to fetch');
    expect(text).toContain(t('error.network'));

    const src = read('js/security-settings.js');
    expect(src).toContain("import { friendlyError } from './error-text.js';");
    expect(src).toMatch(/friendlyError\(err, fallbackKey\)/);
    expect(src).not.toContain('err.message ||');
  });
});
