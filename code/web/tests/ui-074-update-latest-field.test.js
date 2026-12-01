/**
 * 0.9.10（G2）：检查更新弹窗里「最新版本」显示版本号，不再是整句状态。
 * 0.9.26（用户 2026-11-26「这里没对齐，改成一行 0.8.53（已是最新）」）：结果态并进
 * 版本行，写成一行 `0.9.10（已是最新）` / `0.9.11（可以更新）`；独立状态行只在
 * 「检查中 / 失败 / 限流」出现。
 *
 * 验收：
 *   ① 结果态：「最新版本」行 = `版本号（结果短句）`；独立状态行整行收起。
 *   ② 检查中没有结果：「最新版本」行显示 `—`，状态行显示「检查中…」。
 *   ③ 状态不是结果态时，版本行只放最近一次已知版本号；未知则 `—`。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ checkForUpdate: vi.fn() }));

vi.mock('../src/js/api-client.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, checkForUpdate: mocks.checkForUpdate };
});

const { openUpdateDialog } = await import('../src/js/update-dialog.js');
const { __setAppVersionForTest } = await import('../src/js/app-version.js');
const { t } = await import('../src/i18n/index.js');

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const settle = async () => {
  for (let i = 0; i < 5; i += 1) await flush();
};

const dialog = () => document.querySelector('.modal--update');
const latestRow = () => [...dialog().querySelectorAll('.settings__row')]
  .find((row) => row.querySelector('.settings__label')?.textContent === t('update.latest'));
const latestValue = () => latestRow()?.querySelector('.settings__control')?.textContent;
const statusText = () => dialog().querySelector('.update__status-text')?.textContent;
const statusNode = () => dialog().querySelector('.update__status-text');
const statusRow = () => dialog().querySelector('.update__status-row');

const OK_UP_TO_DATE = {
  ok: true,
  current: '0.9.9',
  latest: '0.9.10',
  updateAvailable: false,
  sources: [],
};

const OK_AVAILABLE = {
  ok: true,
  current: '0.9.9',
  latest: '0.9.11',
  updateAvailable: true,
  sources: [],
};

describe('0.9.10 G2：检查更新弹窗的版本字段与状态行分开', () => {
  beforeEach(() => {
    document.body.replaceChildren();
    mocks.checkForUpdate.mockReset();
    __setAppVersionForTest('0.9.9');
  });

  afterEach(() => {
    document.body.replaceChildren();
  });

  it('① 已是最新：版本行一行写 `0.9.10（已是最新）`，独立状态行收起', async () => {
    mocks.checkForUpdate.mockResolvedValue(OK_UP_TO_DATE);
    openUpdateDialog();
    await settle();
    expect(latestValue()).toBe(`0.9.10（${t('update.upToDateInline')}）`);
    expect(statusText()).toBe('');
    expect(statusRow().hasAttribute('hidden')).toBe(true);
    // 状态节点不能还在「最新版本」那一行里
    expect(latestRow().contains(statusNode())).toBe(false);
  });

  it('① 检查中没有结果：最新版本行显示 —，状态是检查中', async () => {
    let resolveCheck;
    mocks.checkForUpdate.mockImplementation(() => new Promise((resolve) => { resolveCheck = resolve; }));
    openUpdateDialog();
    await settle();
    expect(latestValue()).toBe('—');
    expect(statusText()).toBe(t('update.checking'));
    resolveCheck(OK_UP_TO_DATE);
    await settle();
    expect(latestValue()).toBe(`0.9.10（${t('update.upToDateInline')}）`);
  });

  it('② 可以更新：版本行一行写 `0.9.11（可以更新）`', async () => {
    mocks.checkForUpdate.mockResolvedValue(OK_AVAILABLE);
    openUpdateDialog();
    await settle();
    expect(latestValue()).toBe(`0.9.11（${t('update.availableInline')}）`);
    expect(statusText()).toBe('');
    expect(statusRow().hasAttribute('hidden')).toBe(true);
  });

  it('③ 检查失败：没有已知版本时版本行为 —，状态是失败', async () => {
    mocks.checkForUpdate.mockResolvedValue(null);
    openUpdateDialog();
    await settle();
    expect(latestValue()).toBe('—');
    expect(statusText()).toBe(t('update.failed'));
  });

  it('③ 先成功后失败：版本行保留最近一次已知版本，短句去掉', async () => {
    mocks.checkForUpdate.mockResolvedValue(OK_UP_TO_DATE);
    openUpdateDialog();
    await settle();
    expect(latestValue()).toBe(`0.9.10（${t('update.upToDateInline')}）`);
    mocks.checkForUpdate.mockResolvedValue(null);
    dialog().querySelector('.update__recheck').click();
    await settle();
    expect(latestValue()).toBe('0.9.10');
    expect(statusText()).toBe(t('update.failed'));
    expect(statusRow().hasAttribute('hidden')).toBe(false);
  });

  it('② 结果句可被读屏念到：版本节点带 aria-live，状态节点保留 aria-live', async () => {
    mocks.checkForUpdate.mockResolvedValue(OK_UP_TO_DATE);
    openUpdateDialog();
    await settle();
    expect(latestRow().querySelector('.update__latest').getAttribute('aria-live')).toBe('polite');
    expect(statusNode().getAttribute('aria-live')).toBe('polite');
  });
});
