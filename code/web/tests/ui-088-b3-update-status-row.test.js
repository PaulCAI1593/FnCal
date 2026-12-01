/**
 * 0.9.16 B3：检查更新弹窗的状态句与值列同一左起线
 * 依据：design/0.9.16-设置控件与更新行-规格.md §3.2–§3.3（规格 §7-4 裁定：失败态不用 --danger）
 *
 *   - 状态行改成标准 `.settings__row`：空标签占位 + 值列里的状态句
 *   - 右对齐规则删除；四状态同一左起线、单行不溢出
 *   - 「最新版本」行仍只放版本号（0.9.10 G2 不回归）
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const mocks = vi.hoisted(() => ({ checkForUpdate: vi.fn() }));

vi.mock('../src/js/api-client.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, checkForUpdate: mocks.checkForUpdate };
});

const { openUpdateDialog } = await import('../src/js/update-dialog.js');
const { __setAppVersionForTest } = await import('../src/js/app-version.js');
const { t } = await import('../src/i18n/index.js');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const cssSrc = readFileSync(path.join(HERE, '..', 'src/styles/calendar.css'), 'utf8');

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const settle = async () => {
  for (let i = 0; i < 5; i += 1) await flush();
};

const dialog = () => document.querySelector('.modal--update');
const statusRow = () => dialog().querySelector('.update__status-row');
const statusText = () => dialog().querySelector('.update__status-text');
const latestText = () => dialog().querySelector('.update__latest').textContent;
const rowOf = (labelKey) =>
  [...dialog().querySelectorAll('.settings__row')].find(
    (row) => row.querySelector('.settings__label')?.textContent === t(labelKey),
  );

const OK_UP_TO_DATE = { ok: true, current: '0.9.15', latest: '0.9.16', updateAvailable: false, sources: [] };
const OK_AVAILABLE = { ok: true, current: '0.9.15', latest: '0.9.16', updateAvailable: true, sources: [] };

beforeEach(() => {
  document.body.replaceChildren();
  mocks.checkForUpdate.mockReset();
  __setAppVersionForTest('0.9.15');
});

afterEach(() => {
  document.body.replaceChildren();
});

describe('0.9.16 B3：状态句进值列', () => {
  it('状态行是标准 settings__row：空标签占位 + 值列里的状态句', async () => {
    mocks.checkForUpdate.mockResolvedValue(OK_UP_TO_DATE);
    openUpdateDialog();
    await settle();
    const row = statusRow();
    expect(row.classList.contains('settings__row')).toBe(true);
    const kids = [...row.children];
    expect(kids).toHaveLength(2);
    expect(kids[0].classList.contains('settings__label')).toBe(true);
    expect(kids[0].classList.contains('settings__label--empty')).toBe(true);
    expect(kids[0].getAttribute('aria-hidden')).toBe('true');
    expect(kids[1].classList.contains('settings__control')).toBe(true);
    expect(kids[1].contains(statusText())).toBe(true);
    expect(statusText().getAttribute('aria-live')).toBe('polite');
  });

  it('CSS：右对齐规则删除，状态容器改 flex-start', async () => {
    mocks.checkForUpdate.mockResolvedValue(OK_UP_TO_DATE);
    openUpdateDialog();
    await settle();
    const rowBlock = cssSrc.match(/\.modal--update \.update__status-row \{[^}]*\}/s);
    expect(rowBlock).toBeTruthy();
    expect(rowBlock[0]).not.toContain('flex-end');
    expect(cssSrc).not.toMatch(/\.modal--update \.update__status-row \{[^}]*justify-content: flex-end/s);
    expect(cssSrc).toMatch(/\.modal--update \.update__status \{[\s\S]*?justify-content: flex-start;/);
    // 空标签占位有规则（不占位、不读屏）。
    expect(cssSrc).toMatch(/\.settings__label--empty\s*\{/);
    // 0.9.26：收起靠 hidden，.settings__row 是 grid，必须显式声明才生效。
    expect(cssSrc).toMatch(/\.modal--update \.update__status-row\[hidden\] \{\s*display: none;/);
  });

  it('四状态同一处：检查中 / 失败 走状态行；已是最新 / 可以更新 并进版本行', async () => {
    // ① 检查中：不解析请求，停在 checking 文案。
    mocks.checkForUpdate.mockReturnValue(new Promise(() => {}));
    openUpdateDialog();
    await flush();
    expect(statusText().textContent).toBe(t('update.checking'));
    expect(statusRow().hasAttribute('hidden')).toBe(false);
    document.body.replaceChildren();

    // ② 已是最新：0.9.26 起并进版本行，状态行整行收起。
    mocks.checkForUpdate.mockResolvedValue(OK_UP_TO_DATE);
    openUpdateDialog();
    await settle();
    expect(latestText()).toBe(`0.9.16（${t('update.upToDateInline')}）`);
    expect(statusText().textContent).toBe('');
    expect(statusRow().hasAttribute('hidden')).toBe(true);
    document.body.replaceChildren();

    // ③ 可以更新 0.9.16：同样并进版本行。
    mocks.checkForUpdate.mockResolvedValue(OK_AVAILABLE);
    openUpdateDialog();
    await settle();
    expect(latestText()).toBe(`0.9.16（${t('update.availableInline')}）`);
    expect(statusRow().hasAttribute('hidden')).toBe(true);
    document.body.replaceChildren();

    // ④ 检查失败：文案进值列，不用 danger 色（规格 §7-4），状态行回来。
    mocks.checkForUpdate.mockRejectedValue(new Error('offline'));
    openUpdateDialog();
    await settle();
    expect(statusText().textContent).toContain(t('update.failed'));
    expect(statusRow().hasAttribute('hidden')).toBe(false);
    expect(statusText().dataset.state).toBeUndefined();
    expect(statusText().style.color).toBe('');
  });

  it('「最新版本」行一行写完：版本号 + 括号短句，不再另起一行（0.9.26）', async () => {
    mocks.checkForUpdate.mockResolvedValue(OK_UP_TO_DATE);
    openUpdateDialog();
    await settle();
    const latest = rowOf('update.latest');
    expect(latest.querySelector('.settings__control').textContent).toBe('0.9.16（已是最新）');
    // 长句「已是最新版本」已经不在弹窗里了，避免和版本号重复。
    expect(dialog().textContent).not.toContain(t('update.upToDate'));
  });
});
