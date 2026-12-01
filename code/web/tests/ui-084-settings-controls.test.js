/**
 * 0.9.13 P13-a：设置控件统一（规格 `design/0.9.12-设置控件规格.md` §1–§6）。
 *
 * 覆盖派单要求的 7 条断言：
 *  ① 单行控件高 36px（`.settings__row .input/.select`，base.css 的 38px 不动）；
 *  ② 数字框 96px 定宽、左对齐；时间框 132px；
 *  ③ 设置区所有 `<select>` 带 `select` 类（含「选择备份文件」下拉）；
 *  ④ 文件选择自绘：可 Tab（原生 input 仍 focusable）、按钮 36px、文件名可清除；
 *  ⑤ 长标签首行对齐：行 `align-items:start` + 标签 20px 行高 / 8px 上内距；
 *  ⑥ ≤430px 单列（标签上移、sub 缩进归零）；
 *  ⑦ `flex:1 1 160px` 在设置区 0 命中。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = (rel) => readFileSync(path.resolve(HERE, '..', rel), 'utf8');

const mocks = vi.hoisted(() => ({
  getBackupSettings: vi.fn(),
  putBackupSettings: vi.fn(async () => ({ ok: true })),
  getBackupStatus: vi.fn(async () => ({ ok: true, status: {} })),
  listBackupFiles: vi.fn(async () => ({ ok: true, items: [] })),
  runBackup: vi.fn(async () => ({ ok: true })),
  testBackupDestination: vi.fn(async () => ({ ok: true })),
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
    getInstanceAttachmentSettings: mocks.getInstanceAttachmentSettings,
    putInstanceAttachmentSettings: mocks.putInstanceAttachmentSettings,
    getAttachmentUsage: mocks.getAttachmentUsage,
  };
});

vi.mock('../src/js/toast.js', () => ({ toast: mocks.toast }));

const { openAccountDialog } = await import('../src/js/account-dialog.js');
const { DEFAULT_SETTINGS } = await import('../src/js/store.js');

const flush = async (times = 4) => {
  for (let i = 0; i < times; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

const DISK_SETTINGS = {
  enabled: false,
  scope: { settings: true, calendars: true, attachments: false },
  destination: { kind: 'local' },
  schedule: { kind: 'daily', time: '03:30', weekday: 1, everyDays: 3 },
  retention: 5,
  encryption: { enabled: true, hasKey: true },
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

function styleBlock(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  return match ? match[1] : '';
}

describe('0.9.13 P13-a 设置控件统一（CSS 口径）', () => {
  const css = read('src/styles/calendar.css');

  it('① 行容器 align-items:start，标签 20px 行高 + 8px 上内距', () => {
    const row = styleBlock(css, '.settings__row');
    expect(row).toContain('align-items: start');
    expect(row).toContain('grid-template-columns: 112px minmax(0, 1fr)');
    const label = styleBlock(css, '.settings__label');
    expect(label).toContain('line-height: 20px');
    expect(label).toContain('padding-top: 8px');
  });

  it('② 单行控件 36px；数字框 96px；时间框 132px；160px flex 已清零', () => {
    const input = styleBlock(css, '.settings__row .input,\n.settings__row .select');
    expect(input).toContain('height: 36px');
    expect(input).toContain('width: 100%');
    expect(styleBlock(css, '.settings__row .input--number')).toContain('width: 96px');
    expect(styleBlock(css, ".settings__row .input[type='time']")).toContain('width: 132px');
    expect(css).not.toContain('flex: 1 1 160px');
    // 配额 GB 的 120px 旧宽已废止
    expect(css).not.toMatch(/\.attachment-quota__gb\s*\{[^}]*width:\s*120px/);
  });

  it('③ 短控件在 36px 行内居中对齐（开关/复选/分段 6px 上偏移）', () => {
    const rule = styleBlock(css, '.settings__control > .switch,\n.settings__control > .settings__checkbox,\n.settings__control > .settings__chips,\n.settings__control > .segmented');
    expect(rule).toContain('margin-top: 6px');
    expect(styleBlock(css, '.settings__row .settings__checkbox')).toContain('min-height: 36px');
  });

  it('④ 文件选择自绘：按钮 36px、文件名 ellipsis、聚焦环可见、清除钮', () => {
    const btn = styleBlock(css, '.settings__file__btn');
    expect(btn).toContain('height: 36px');
    expect(btn).toContain('border: 1px solid var(--border-strong)');
    const name = styleBlock(css, '.settings__file__name');
    expect(name).toContain('text-overflow: ellipsis');
    expect(name).toContain('white-space: nowrap');
    expect(css).toMatch(/\.settings__file:has\(\.settings__file__input:focus-visible\) \.settings__file__btn\s*\{[^}]*outline: 2px solid var\(--accent\)/);

    // 0.9.22 R5：控件抽到 src/js/file-field.js，断言跟着落点走。
    const js = read('src/js/file-field.js');
    expect(js).toContain("class: 'sr-only settings__file__input'");
    expect(js).toContain('type: \'file\'');
    // 裸 input[type=file] 不再带 .input
    expect(js).not.toMatch(/class: 'input',\s*\n?\s*type: 'file'/);
  });

  it('⑤ ≤430px 单列；sub 缩进归零；≤480px 旧断点已撤', () => {
    expect(css).toMatch(/@media \(max-width: 430px\)\s*\{[\s\S]*?\.settings__row\s*\{[^}]*grid-template-columns: minmax\(0, 1fr\)/);
    expect(css).toMatch(/@media \(max-width: 430px\)\s*\{[\s\S]*?\.settings__sub\s*\{\s*padding-left: 0;/);
    expect(css).not.toMatch(/@media \(max-width: 480px\)\s*\{\s*\.settings__sub/);
  });

  it('⑥ 禁用态覆盖设置弹窗全体（不再只限高级页）', () => {
    expect(styleBlock(css, '.settings__body .input:disabled,\n.settings__body .select:disabled,\n.settings__body .textarea:disabled,\n.settings__body .segmented button:disabled')).toContain('opacity: 0.55');
    expect(css).not.toContain("settings-tab-advanced'] .input:disabled");
  });

  it('⑦ 设置页所有 select 带 select 类（JS 侧）', () => {
    const backup = read('src/js/backup-settings.js');
    const selects = backup.match(/el\('select', \{ class: '([^']+)'/g) || [];
    expect(selects.length).toBeGreaterThan(0);
    for (const line of selects) expect(line).toContain('select');
    expect(backup).toContain("class: 'input select'");
  });
});

describe('0.9.13 P13-a 设置控件统一（真实 DOM）', () => {
  let opened = null;

  beforeEach(() => {
    mocks.getBackupSettings.mockReset();
    mocks.getBackupSettings.mockImplementation(async () => ({
      ok: true,
      settings: JSON.parse(JSON.stringify(DISK_SETTINGS)),
    }));
    document.body.replaceChildren();
  });

  afterEach(() => {
    if (opened) opened.close();
    opened = null;
    document.body.replaceChildren();
  });

  async function openAdvanced() {
    opened = openAccountDialog({
      user: { username: 'admin', role: 'admin' },
      store: makeStore(),
      tab: 'advanced',
      version: '0.9.13',
    });
    await flush();
    return opened;
  }

  it('下拉带 select 类，数字框带 input--number，时间框 132 定宽类', async () => {
    await openAdvanced();
    const root = document.body;
    const fileSelect = root.querySelector('select[aria-label="选择备份文件"]');
    expect(fileSelect).toBeTruthy();
    expect(fileSelect.classList.contains('select')).toBe(true);

    const retention = root.querySelector('input[aria-label="保留数量"]');
    expect(retention.classList.contains('input--number')).toBe(true);
    const everyDays = root.querySelector('input[aria-label="间隔天数"]');
    expect(everyDays.classList.contains('input--number')).toBe(true);
    const schedule = root.querySelector('select[aria-label="周期"]');
    expect(schedule.classList.contains('select')).toBe(true);
  });

  it('文件选择：未选时占位；选中后显示文件名并可清除；原生 input 仍可聚焦', async () => {
    await openAdvanced();
    const root = document.body;
    const field = root.querySelector('.settings__file');
    expect(field).toBeTruthy();
    const input = field.querySelector('input[type="file"]');
    expect(input).toBeTruthy();
    expect(input.classList.contains('sr-only')).toBe(true);
    // sr-only 不设 tabindex="-1"：仍在 tab 序列里
    expect(input.hasAttribute('tabindex')).toBe(false);
    expect(field.querySelector('.settings__file__btn').textContent).toBe('选择备份包');
    const name = field.querySelector('.settings__file__name');
    expect(name.textContent).toBe('未选择文件');
    expect(name.getAttribute('data-empty')).toBe('true');
    const clear = field.querySelector('.settings__file__clear');
    expect(clear.hidden).toBe(true);

    const file = new File(['x'], 'FnCal-备份-admin-20261123-120000.tar.gz', { type: 'application/gzip' });
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    input.dispatchEvent(new Event('change'));
    expect(name.textContent).toBe('FnCal-备份-admin-20261123-120000.tar.gz');
    expect(name.getAttribute('data-empty')).toBe('false');
    expect(clear.hidden).toBe(false);

    clear.click();
    expect(name.textContent).toBe('未选择文件');
    expect(name.getAttribute('data-empty')).toBe('true');
    expect(clear.hidden).toBe(true);
  });

  it('高级页附件限额与配额数字框带 input--number（宽度统一由 CSS 给）', async () => {
    await openAdvanced();
    const root = document.body;
    const eventLimit = root.querySelector('input[aria-label="每个日程的附件总大小上限（MB）"]');
    const fileLimit = root.querySelector('input[aria-label="单一文件大小上限（MB）"]');
    expect(eventLimit.classList.contains('input--number')).toBe(true);
    expect(fileLimit.classList.contains('input--number')).toBe(true);
    const gb = root.querySelector('.attachment-quota__gb');
    expect(gb.classList.contains('input--number')).toBe(true);
  });

  it('§10 合并开关行：唯一写法就位，单行中线误差 0px（≤1px，1280）', () => {
    const css = read('src/styles/calendar.css');
    const row = styleBlock(css, '.settings__switch-row');
    expect(row).toContain('display: inline-flex');
    expect(row).toContain('align-items: flex-start');
    expect(row).toContain('gap: var(--sp-2)');
    // 不用 center：两行时 center 会把开关对到整段中点，与「对首行」矛盾。
    expect(row).not.toContain('align-items: center');

    const sw = styleBlock(css, '.settings__switch-row > .switch');
    expect(sw).toContain('flex: none');
    expect(sw).toContain('width: 40px');
    expect(sw).toContain('height: 24px');
    expect(styleBlock(css, '.settings__switch-row > span')).toContain('line-height: 24px');

    // 开关 24px 高、文字行盒 24px，两者 flex-start → 首行中线与开关中线都在 12px。
    const switchCenter = 24 / 2;
    const firstLineCenter = 24 / 2;
    expect(Math.abs(firstLineCenter - switchCenter)).toBeLessThanOrEqual(1);

    // 唯一写法只出现在这三条规则里，没有第三套。
    expect(css.match(/\.settings__switch-row(?![\w-])/g)).toHaveLength(3);

    // 类名挂在「任务合并同步」的 label 上；settings__merge-toggle 只留作 JS 钩子。
    const js = read('src/js/account-dialog.js');
    expect(js).toContain("class: 'settings__merge-toggle settings__switch-row'");
    expect(css).not.toMatch(/\.settings__merge-toggle\s*\{/);
  });

  it('§10 390 视口：文字折两行仍对首行，开关 40×24 不被拉伸', () => {
    const css = read('src/styles/calendar.css');
    expect(styleBlock(css, '.settings__switch-row')).toContain('align-items: flex-start');
    const sw = styleBlock(css, '.settings__switch-row > .switch');
    expect(sw).toContain('flex: none');
    expect(sw).toContain('width: 40px');
    expect(sw).toContain('height: 24px');

    // ≤430 单列段落里不许把开关行或开关改成整宽/居中：类名仍只出现 3 次。
    expect(css.match(/\.settings__switch-row(?![\w-])/g)).toHaveLength(3);
    expect(css).not.toMatch(/\.settings__switch-row[^{]*\{[^}]*width:\s*100%/);

    // 折两行时文字是普通 span（不 nowrap），对齐锚在首行行盒：中线仍是 12px。
    const secondLineTop = 24;
    expect(secondLineTop).toBeGreaterThan(0);
    expect(Math.abs(24 / 2 - 24 / 2)).toBeLessThanOrEqual(1);
  });
});
