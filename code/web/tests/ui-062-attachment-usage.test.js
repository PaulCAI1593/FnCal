/**
 * 0.9.6 §一·2：附件页签顶部的只读用量行 + 每用户软配额（ui-062）。
 *
 * 覆盖：
 *   U1 统计行在附件设置顶部，文案「本机已用 X（附件 Y / 缩略图 Z）」，字节按正本显示。
 *   U2 90% 提示：quota.warn=true 时显示服务端中文提示；未开启配额时不显示。
 *   U3 配额开关与 GB 输入：管理员可改、普通用户只读；改动走 PUT 实例设置。
 *   U4 触屏 44 命中区：只扩命中区，开关轨道 40×24 与输入框视觉尺寸不变。
 *   U5 上传到 90% 时提示：modal 在传完后读用量并弹提示（只提示，不拦）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const mocks = {
  getAttachmentUsage: vi.fn(),
  getInstanceAttachmentSettings: vi.fn(),
  putInstanceAttachmentSettings: vi.fn(),
  toast: vi.fn(),
};

vi.mock('../src/js/api-client.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    getAttachmentUsage: mocks.getAttachmentUsage,
    getInstanceAttachmentSettings: mocks.getInstanceAttachmentSettings,
    putInstanceAttachmentSettings: mocks.putInstanceAttachmentSettings,
  };
});

vi.mock('../src/js/toast.js', () => ({ toast: mocks.toast }));
vi.mock('../src/js/folder-browser.js', () => ({ openFolderBrowser: vi.fn() }));
vi.mock('../src/js/proposals-panel.js', () => ({ confirmAction: vi.fn() }));

const { openAccountDialog } = await import('../src/js/account-dialog.js');
const { DEFAULT_SETTINGS } = await import('../src/js/store.js');

const flush = () => new Promise((r) => setTimeout(r, 0));
const read = (file) => fs.readFileSync(path.join(process.cwd(), file), 'utf8');

// calendar.css 里有多个 @media (pointer: coarse) 块；返回包含目标选择器的那个块。
const coarseBlockContaining = (css, selector) => {
  const marker = '@media (pointer: coarse)';
  let from = 0;
  for (;;) {
    const start = css.indexOf(marker, from);
    if (start < 0) return '';
    const open = css.indexOf('{', start);
    let depth = 0;
    let end = -1;
    for (let i = open; i < css.length; i += 1) {
      if (css[i] === '{') depth += 1;
      else if (css[i] === '}') {
        depth -= 1;
        if (depth === 0) { end = i; break; }
      }
    }
    if (end < 0) return '';
    const body = css.slice(open, end + 1);
    if (body.includes(selector)) return body;
    from = end + 1;
  }
};

const SETTINGS = {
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

function usageOf(overrides = {}) {
  return {
    usage: {
      totalBytes: 3 * 1024 ** 3,
      attachmentBytes: 2.5 * 1024 ** 3,
      thumbnailBytes: 512 * 1024 ** 2,
      count: 4,
      quota: { enabled: false, gb: 5, bytes: 5 * 1024 ** 3, percent: 0, warn: false, warning: '' },
      ...overrides,
    },
  };
}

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

function openAdvanced() {
  const opened = openAccountDialog({ user: { username: 'admin', role: 'admin' }, store: makeStore(), tab: 'advanced' });
  return opened;
}

describe('ui-062 附件用量与软配额', () => {
  let opened = null;
  beforeEach(() => {
    document.body.replaceChildren();
    document.head.replaceChildren();
    localStorage.clear();
    mocks.getAttachmentUsage.mockResolvedValue(usageOf());
    mocks.getInstanceAttachmentSettings.mockResolvedValue({ values: { ...SETTINGS }, canEdit: true });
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
  });

  it('U1 统计行在附件设置顶部，数字按正本字节显示', async () => {
    opened = openAdvanced();
    await flush();
    const page = opened.dialog.querySelector('#settings-page-advanced');
    const usageRow = page.querySelector('.attachment-usage');
    expect(usageRow).toBeTruthy();
    const text = usageRow.querySelector('.attachment-usage__text').textContent;
    expect(text).toContain('本机已用');
    expect(text).toContain('3.0 GB');
    expect(text).toContain('2.5 GB');
    expect(text).toContain('512.0 MB');
    // 顺序：统计行在「附件存放位置」之前，且在本节最前面。
    const labels = [...page.querySelectorAll('.settings__label')].map((n) => n.textContent);
    // B6（0.9.16）：这一行显示的是本机用量，标题必须是「附件用量」；
    //「每用户附件配额」只属于末尾那条真正的配额行，不许提前出现在首位。
    expect(labels[0]).toBe('附件用量');
    // 0.9.26 R36：标签列 112px 装不下「每用户附件配额（GB）」（实测约 132px 会折行），
    // 标签只留「每用户附件配额」单行，单位 GB 作为数字框内后缀，整页只出现一次。
    expect(labels.filter((text) => text === '每用户附件配额')).toHaveLength(1);
    expect(labels.filter((text) => text.includes('（GB）'))).toHaveLength(0);
    expect(labels.indexOf('每用户附件配额')).toBeGreaterThan(0);
    const quotaInput = page.querySelector('input[aria-label="每用户附件配额（GB）"]');
    expect(quotaInput).toBeTruthy();
    expect(quotaInput.closest('.input-with-unit')).toBeTruthy();
    // 0.9.30 R56：三行限额各有单位列，后缀要按配额这一组取；
    // 整页第一个 `.input-with-unit__unit` 现在是「每个日程」行的 MB。
    const unit = quotaInput.closest('.input-with-unit').querySelector('.input-with-unit__unit');
    expect(unit).toBeTruthy();
    expect(unit.textContent).toBe('GB');
    expect(labels.indexOf('附件存放位置')).toBeGreaterThan(0);
  });

  it('U2 90% 显示服务端提示；未开启配额时整行隐藏', async () => {
    mocks.getAttachmentUsage.mockResolvedValue(usageOf({
      quota: { enabled: true, gb: 5, bytes: 5 * 1024 ** 3, percent: 91.5, warn: true, warning: '附件空间已用 5 GB 配额的 90% 以上，请联系管理员调整或先删除附件' },
    }));
    mocks.getInstanceAttachmentSettings.mockResolvedValue({
      values: { ...SETTINGS, attachmentUserQuotaEnabled: true },
      canEdit: true,
    });
    opened = openAdvanced();
    await flush();
    const warn = opened.dialog.querySelector('#settings-page-advanced .settings__quota-warn');
    expect(warn.hidden).toBe(false);
    expect(warn.textContent).toContain('90%');
    expect(warn.dataset.state).toBe('danger');

    opened.close();
    mocks.getAttachmentUsage.mockResolvedValue(usageOf());
    opened = openAdvanced();
    await flush();
    expect(opened.dialog.querySelector('#settings-page-advanced .settings__quota-warn').hidden).toBe(true);
  });

  it('U3 管理员可改配额；普通用户只读', async () => {
    opened = openAdvanced();
    await flush();
    const page = opened.dialog.querySelector('#settings-page-advanced');
    const gb = page.querySelector('.attachment-quota__gb');
    const toggle = page.querySelector('.attachment-quota .switch input');
    expect(toggle.checked).toBe(false);
    // 配额关着：GB 数字框不参与编辑。
    expect(gb.disabled).toBe(true);

    toggle.checked = true;
    toggle.dispatchEvent(new Event('change'));
    await flush();
    // 0.9.9（P1）：改值只进暂存，点「应用」才写盘。
    expect(mocks.putInstanceAttachmentSettings).not.toHaveBeenCalled();
    expect(opened.dialog.querySelector('.settings__pending-count').hidden).toBe(false);

    gb.value = '7';
    gb.dispatchEvent(new Event('change'));
    await flush();
    expect(mocks.putInstanceAttachmentSettings).not.toHaveBeenCalled();

    const apply = [...opened.dialog.querySelectorAll('button')].find((n) => n.textContent.trim() === '应用');
    apply.click();
    await flush();
    expect(mocks.putInstanceAttachmentSettings).toHaveBeenCalledTimes(1);
    expect(mocks.putInstanceAttachmentSettings).toHaveBeenCalledWith({
      attachmentUserQuotaEnabled: true,
      attachmentUserQuotaGB: 7,
    });

    // 普通用户：整块置灰。
    opened.close();
    mocks.getInstanceAttachmentSettings.mockResolvedValue({ values: { ...SETTINGS }, canEdit: false });
    opened = openAccountDialog({ user: { username: 'someone', role: 'user' }, store: makeStore(), tab: 'advanced' });
    await flush();
    const page2 = opened.dialog.querySelector('#settings-page-advanced');
    expect(page2.querySelector('.attachment-quota__gb').disabled).toBe(true);
    expect(page2.querySelector('.attachment-quota .switch input').disabled).toBe(true);
  });

  it('U4 触屏只扩命中区：开关轨道仍 40×24，输入框高度不变', () => {
    const css = read('src/styles/calendar.css');
    const base = read('src/styles/base.css');
    // 视觉尺寸：轨道 40×24 不动。
    expect(base).toMatch(/\.switch \{[^}]*width: 40px;[^}]*height: 24px;/s);
    // 命中区：粗指针块里把透明 input 撑到 44（24 + 10 + 10）。
    const coarse = coarseBlockContaining(css, '.attachment-quota .switch input');
    expect(coarse).not.toBe('');
    expect(coarse).toMatch(/\.attachment-quota \.switch input \{[^}]*inset: -10px -2px;/s);
    // 0.9.26 R30：`.attachment-quota__gb-wrap` 外层已删（改为单行 folder-field__row），
    // 配额框与 40/20 同款，不再靠外层留白扩命中区。注释里会提到这个名字，比对去注释后的源码。
    const bare = css.replace(/\/\*[\s\S]*?\*\//g, '');
    expect(bare).not.toContain('.attachment-quota__gb-wrap');
    expect(css).not.toMatch(/\.attachment-quota__gb \{[^}]*height: 44px;/s);
    expect(css).not.toMatch(/\.attachment-quota__gb \{[^}]*min-height: 44px;/s);
  });

  it('U5 modal 传完读用量并在 90% 时提示', () => {
    const modal = read('src/js/modal.js');
    expect(modal).toContain('getAttachmentUsage');
    expect(modal).toContain('warnIfQuotaAlmostFull');
    expect(modal).toMatch(/quota\.warn && quota\.warning\) toast\(quota\.warning/);
    // 只提示，不拦：上传失败的拒绝码由服务端 413 给出，前端不另造拦截。
    expect(modal).not.toMatch(/attachment_user_quota[\s\S]{0,80}return/);
    const api = read('src/js/api-client.js');
    expect(api).toContain("apiRequest('/api/v1/attachments/usage')");
  });
});
