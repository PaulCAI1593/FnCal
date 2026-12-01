/**
 * 0.9.30 R56：高级设置三行限额统一成「小标题｜开关｜数字框｜单位切换」，
 * 「每个日程的附件总大小上限」补开关（关掉=该维度不限），MB/GB 只做显示与录入换算。
 *
 * 用户口径（2026-11-26）：
 * 1. 三行四列对齐，手机不溢出；
 * 2. 日程总量开关关掉即该维度不限，服务端默认开、旧配置按开处理；
 * 3. 单位切换只改显示与录入换算，不改已存值与判定阈值——反复切换后保存值不变，
 *    只有手动改数字才变。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const CSS = readFileSync(join(here, '../src/styles/calendar.css'), 'utf8');

const BASE_VALUES = {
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
};

const mocks = vi.hoisted(() => ({
  getBackupSettings: vi.fn(async () => ({ ok: true, settings: {} })),
  putBackupSettings: vi.fn(async () => ({ ok: true })),
  getBackupStatus: vi.fn(async () => ({ ok: true, status: {} })),
  listBackupFiles: vi.fn(async () => ({ ok: true, items: [] })),
  runBackup: vi.fn(async () => ({ ok: true })),
  testBackupDestination: vi.fn(async () => ({ ok: true })),
  restoreBackupFile: vi.fn(async () => ({ ok: true })),
  restoreBackupUpload: vi.fn(async () => ({ ok: true })),
  getInstanceAttachmentSettings: vi.fn(),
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

const flush = async (times = 8) => {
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

let opened = null;

async function openAdvanced(values = BASE_VALUES) {
  mocks.getInstanceAttachmentSettings.mockResolvedValue({ ok: true, canEdit: true, values: { ...values } });
  opened = openAccountDialog({ user: { username: 'admin', role: 'admin' }, store: makeStore(), tab: 'advanced', version: '0.9.30' });
  await flush();
}

function page() {
  return opened.dialog.querySelector('#settings-page-advanced');
}

/** 三行限额各自的「小标题 → 控制区」，按行标题定位，避免顺序变化把断言打歪。 */
function limitRowControl(labelText) {
  const label = [...page().querySelectorAll('.settings__label')].find((node) => node.textContent === labelText);
  return label ? label.parentElement.querySelector('.settings__control') : null;
}

function limitLine(labelText) {
  const control = limitRowControl(labelText);
  return control ? control.querySelector('.settings__limit') : null;
}

function limitInput(labelText) {
  const line = limitLine(labelText);
  return line ? line.querySelector('input.input--number') : null;
}

function unitButton(labelText, unit) {
  const line = limitLine(labelText);
  return line ? [...line.querySelectorAll('[role="radio"]')].find((node) => node.textContent === unit) : null;
}

function toggleInput(labelText) {
  const line = limitLine(labelText);
  return line ? line.querySelector('.switch input') : null;
}

function applyButton() {
  return [...opened.dialog.querySelectorAll('button')].find((node) => node.textContent.trim() === '应用');
}

async function commit(input, value) {
  input.value = String(value);
  input.dispatchEvent(new Event('change', { bubbles: true }));
  await flush();
}

describe('0.9.30 R56 三行限额四列与单位切换', () => {
  beforeEach(() => {
    document.body.replaceChildren();
    vi.clearAllMocks();
  });

  afterEach(() => {
    if (opened) opened.close();
    opened = null;
    document.body.replaceChildren();
  });

  it('R56-1 三行都是「开关｜数字框｜单位切换」同一套结构，行标题不带单位', async () => {
    await openAdvanced();
    const titles = ['每个日程的附件总大小上限', '单一文件大小上限', '每用户附件配额'];
    for (const title of titles) {
      const line = limitLine(title);
      expect(line, title).toBeTruthy();
      const slots = [...line.children].map((node) => node.className);
      expect(slots, title).toEqual([
        'settings__limit-slot settings__limit-slot--toggle',
        'settings__limit-slot settings__limit-slot--value',
        'settings__limit-slot settings__limit-slot--unit',
      ]);
      // 开关：共用件 switchToggle，不手写 switch__input。
      expect(line.querySelectorAll('.switch input[role="switch"]').length, title).toBe(1);
      expect(line.querySelector('.switch__input'), title).toBeNull();
      // 数字框 + 单位后缀同处一个 input-with-unit。
      expect(line.querySelector('.settings__limit-slot--value .input-with-unit input.input--number'), title).toBeTruthy();
      // 单位切换两个选项。
      const units = [...line.querySelectorAll('[role="radio"]')].map((node) => node.textContent);
      expect(units, title).toEqual(['MB', 'GB']);
    }
    // 行标题不再带单位（单位由第四列显示）。
    const labels = [...page().querySelectorAll('.settings__label')].map((node) => node.textContent);
    expect(labels.filter((text) => /（MB）|（GB）/.test(text))).toHaveLength(0);
    expect(labels.filter((text) => text === '每用户附件配额')).toHaveLength(1);
  });

  it('R56-2 旧配置没有 attachmentEventLimitEnabled 时开关按「开」显示', async () => {
    await openAdvanced();
    const toggle = toggleInput('每个日程的附件总大小上限');
    expect(toggle).toBeTruthy();
    expect(toggle.checked).toBe(true);
    expect(limitInput('每个日程的附件总大小上限').value).toBe('40');
    expect(limitInput('每个日程的附件总大小上限').disabled).toBe(false);
  });

  it('R56-3 日程总量开关关掉后，单文件上限不再受总量约束，且暂存 false', async () => {
    await openAdvanced();
    const toggle = toggleInput('每个日程的附件总大小上限');
    toggle.checked = false;
    toggle.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();

    // 开关关掉不影响单文件开关与数字框的可编辑性。
    expect(toggleInput('单一文件大小上限').checked).toBe(true);
    expect(limitInput('单一文件大小上限').disabled).toBe(false);

    // 单文件上限大于总量上限也不再拦（该维度已不限）。
    await commit(limitInput('单一文件大小上限'), 60);
    const invalid = [...page().querySelectorAll('p.settings__hint')]
      .find((node) => node.textContent.includes('不能大于日程总量上限'));
    expect(invalid).toBeUndefined();
    expect(limitInput('单一文件大小上限').value).toBe('60');

    const apply = applyButton();
    expect(apply.disabled).toBe(false);
    apply.click();
    await flush();
    const patch = mocks.putInstanceAttachmentSettings.mock.calls.at(-1)[0];
    expect(patch.attachmentEventLimitEnabled).toBe(false);
    expect(patch.attachmentFileLimitMB).toBe(60);
  });

  it('R56-4 单位切换只改显示值：反复切换后保存值与阈值不变', async () => {
    await openAdvanced();
    const input = limitInput('每个日程的附件总大小上限');
    expect(input.value).toBe('40');

    unitButton('每个日程的附件总大小上限', 'GB').click();
    await flush();
    // 40 MB → 0.04 GB（用户 2026-11-26 定 2 位小数；切单位本身不改存值）。
    expect(input.value).toBe('0.04');
    expect(limitLine('每个日程的附件总大小上限').querySelector('.input-with-unit__unit').textContent).toBe('GB');

    unitButton('每个日程的附件总大小上限', 'MB').click();
    await flush();
    unitButton('每个日程的附件总大小上限', 'GB').click();
    await flush();
    unitButton('每个日程的附件总大小上限', 'MB').click();
    await flush();
    expect(input.value).toBe('40');
    // 只切单位不产生暂存，应用按钮保持禁用。
    expect(applyButton().disabled).toBe(true);
    expect(mocks.putInstanceAttachmentSettings).not.toHaveBeenCalled();
  });

  it('R56-4b 已知取舍：GB 下重填显示值 0.04 按 41 MB 提交', async () => {
    await openAdvanced();
    const input = limitInput('每个日程的附件总大小上限');
    unitButton('每个日程的附件总大小上限', 'GB').click();
    await flush();
    expect(input.value).toBe('0.04');
    // 0.04 × 1024 = 40.96 → 规范单位（MB）取整为 41；切单位不提交，手改才提交。
    await commit(input, 0.04);
    const apply = applyButton();
    expect(apply.disabled).toBe(false);
    apply.click();
    await flush();
    const patch = mocks.putInstanceAttachmentSettings.mock.calls.at(-1)[0];
    expect(patch.attachmentEventLimitMB).toBe(41);
  });

  it('R56-5 在 GB 下改数字按规范单位换算后提交', async () => {
    await openAdvanced();
    unitButton('每个日程的附件总大小上限', 'GB').click();
    await flush();
    await commit(limitInput('每个日程的附件总大小上限'), 1);
    // 1 GB = 1024 MB。
    let apply = applyButton();
    expect(apply.disabled).toBe(false);
    apply.click();
    await flush();
    let patch = mocks.putInstanceAttachmentSettings.mock.calls.at(-1)[0];
    expect(patch.attachmentEventLimitMB).toBe(1024);

    // 配额反方向：GB 字段切到 MB 显示 5120，改 512 存 0.5 GB。
    unitButton('每用户附件配额', 'MB').click();
    await flush();
    const quota = limitInput('每用户附件配额');
    expect(quota.value).toBe('5120');
    await commit(quota, 512);
    apply = applyButton();
    apply.click();
    await flush();
    patch = mocks.putInstanceAttachmentSettings.mock.calls.at(-1)[0];
    expect(patch.attachmentUserQuotaGB).toBe(0.5);
  });

  it('R56-6 四列在同一套 grid 里，320px 不留横向溢出的固定宽度', () => {
    // jsdom 没有布局引擎：这里只锁「四列同一套 grid + 数字框撑满 + 单位按钮可缩」，
    // 像素对齐与 320px 真实溢出留给真机。
    expect(CSS).toMatch(/\.settings__limit\s*\{[^}]*grid-template-columns:\s*auto minmax\(0,\s*1fr\) auto/);
    expect(CSS).toMatch(/\.settings__limit-slot\s*\{[^}]*min-width:\s*0/);
    expect(CSS).toMatch(/\.settings__row \.settings__limit-slot--value \.input\s*\{[^}]*width:\s*100%/);
    expect(CSS).toMatch(/\.settings__limit-slot--value > \.input-with-unit\s*\{[^}]*width:\s*100%/);
    expect(CSS).toMatch(/@media \(max-width: 360px\)[\s\S]{0,400}\.settings__limit\s*\{[^}]*column-gap/);
  });

  it('R56-7 普通用户只读：三行控件全部禁用', async () => {
    mocks.getInstanceAttachmentSettings.mockResolvedValue({
      ok: true,
      canEdit: false,
      values: { ...BASE_VALUES, attachmentEventLimitEnabled: false },
    });
    opened = openAccountDialog({ user: { username: 'bob', role: 'user' }, store: makeStore(), tab: 'advanced', version: '0.9.30' });
    await flush();
    for (const title of ['每个日程的附件总大小上限', '单一文件大小上限', '每用户附件配额']) {
      expect(toggleInput(title).disabled, title).toBe(true);
      expect(limitInput(title).disabled, title).toBe(true);
    }
    // 服务端说关着就显示关着。
    expect(toggleInput('每个日程的附件总大小上限').checked).toBe(false);
  });
});
