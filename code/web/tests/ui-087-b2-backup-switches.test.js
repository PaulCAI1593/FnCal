/**
 * 0.9.16 B2：备份域的勾选框统一成开关；大项之间只留线；恢复模式改分段控件
 * 依据：design/0.9.16-设置控件与更新行-规格.md §2.2–§2.5（规格 §7-2/§7-3 裁定）
 *
 *   - 备份内容三项、自动备份、加密 = `.switch` 40×24，走 `.settings__row` 网格（标签列 + 值列）
 *   - 恢复模式 = `role=radiogroup` 的两段分段控件，总高 36，选「覆盖」出确认输入框
 *   - 备份大项内 0 条横线（子节选择器压过 `.settings__section + .settings__section`）
 *   - 子节标题降档 `--fs-base`/600/`--text-2`
 *   - 提交口径不变：开关只进暂存，点「应用」才写盘
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const mocks = vi.hoisted(() => ({
  getBackupSettings: vi.fn(),
  putBackupSettings: vi.fn(async () => ({})),
  testBackupDestination: vi.fn(),
  runBackup: vi.fn(),
  getBackupStatus: vi.fn(),
  listBackupFiles: vi.fn(),
  restoreBackupFile: vi.fn(),
  restoreBackupUpload: vi.fn(),
  toast: vi.fn(),
}));

vi.mock('../src/js/api-client.js', async (importOriginal) => ({
  ...(await importOriginal()),
  ...mocks,
}));
vi.mock('../src/js/toast.js', () => ({ toast: mocks.toast }));

const { createBackupSection } = await import('../src/js/backup-settings.js');
const { t } = await import('../src/i18n/index.js');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const cssSrc = readFileSync(path.join(HERE, '..', 'src/styles/calendar.css'), 'utf8');
const baseSrc = readFileSync(path.join(HERE, '..', 'src/styles/base.css'), 'utf8');

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

let section;

async function mount() {
  section = createBackupSection();
  document.body.append(section.node, section.recoveryNode);
  await section.load();
  await flush();
  return section;
}

const labelOf = (row) => row.querySelector('.settings__label')?.textContent || '';
const rowsOf = (root) => [...root.querySelectorAll('.settings__row')];
const switchRows = () =>
  rowsOf(section.node).filter((row) => row.querySelector('.switch'));

beforeEach(async () => {
  document.body.replaceChildren();
  Object.values(mocks).forEach((fn) => fn.mockClear());
  mocks.getBackupSettings.mockResolvedValue({ settings: {} });
  mocks.getBackupStatus.mockResolvedValue({ status: {} });
  mocks.listBackupFiles.mockResolvedValue({ items: [{ name: 'FnCal-备份-a.tar.gz', bytes: 4096 }] });
  mocks.restoreBackupFile.mockResolvedValue({ ok: true });
  await mount();
});

afterEach(() => {
  document.body.replaceChildren();
  vi.clearAllMocks();
});

describe('0.9.16 B2：备份域控件统一', () => {
  it('备份内容三项 + 自动备份 + 加密 = 5 个开关行，标签与值列同网格', () => {
    const labels = switchRows().map(labelOf);
    expect(labels).toEqual([
      t('settings.advanced.backup.scope.settings'),
      t('settings.advanced.backup.scope.calendars'),
      t('settings.advanced.backup.scope.attachments'),
      t('settings.advanced.backup.auto'),
      t('settings.advanced.backup.encrypt.toggle'),
    ]);
    for (const row of switchRows()) {
      expect(row.classList.contains('settings__row')).toBe(true);
      const control = row.querySelector('.settings__control');
      expect(control).toBeTruthy();
      // 开关在值列左起，与同行文字 flex-start（0.9.12 §10 同一套写法）。
      expect(control.classList.contains('settings__switch-row')).toBe(true);
      expect(control.querySelector('.switch').classList.contains('settings__switch-row__control')).toBe(false);
    }
    // 开关固定 40×24 由 base.css 的唯一规则给，行内不再另写尺寸。
    expect(baseSrc).toMatch(/\.switch \{[^}]*width: 40px;[^}]*height: 24px;/s);
  });

  it('恢复模式 = 两段分段控件（radiogroup），默认「合并」', () => {
    const group = section.recoveryNode.querySelector('[role="radiogroup"]');
    expect(group).toBeTruthy();
    expect(group.getAttribute('aria-label')).toBe(t('settings.advanced.backup.restore.mode'));
    expect(group.classList.contains('segmented')).toBe(true);
    const radios = [...group.querySelectorAll('[role="radio"]')];
    expect(radios).toHaveLength(2);
    expect(radios.map((n) => n.textContent)).toEqual([
      t('settings.advanced.backup.restore.merge'),
      t('settings.advanced.backup.restore.overwrite'),
    ]);
    expect(radios[0].getAttribute('aria-checked')).toBe('true');
    expect(radios[1].getAttribute('aria-checked')).toBe('false');
    // 备份/恢复域里不再有勾选框。
    expect(section.node.querySelector('.settings__checkbox')).toBeNull();
    expect(section.recoveryNode.querySelector('.settings__checkbox')).toBeNull();
    expect(section.recoveryNode.querySelector('input[type="radio"]')).toBeNull();
  });

  it('选「覆盖」出确认框且按钮转危险色；回「合并」复原', async () => {
    const radios = [...section.recoveryNode.querySelectorAll('[role="radio"]')];
    // 0.9.17 U8 改口径：二次确认是标准设置行（settings__row + 标签）。
    const confirmRow = [...section.recoveryNode.children].find(
      (n) => n.classList.contains('settings__row') && /二次确认/.test(n.textContent),
    );
    const restoreButton = [...section.recoveryNode.querySelectorAll('button')].find(
      (n) => n.textContent === t('settings.advanced.backup.restore.action'),
    );
    expect(confirmRow.hidden).toBe(true);
    expect(restoreButton.classList.contains('btn--danger')).toBe(false);

    radios[1].dispatchEvent(new Event('click', { bubbles: true }));
    await flush();
    expect(radios[0].getAttribute('aria-checked')).toBe('false');
    expect(radios[1].getAttribute('aria-checked')).toBe('true');
    expect(confirmRow.hidden).toBe(false);
    expect(restoreButton.classList.contains('btn--danger')).toBe(true);

    radios[0].dispatchEvent(new Event('click', { bubbles: true }));
    await flush();
    expect(confirmRow.hidden).toBe(true);
    expect(restoreButton.classList.contains('btn--danger')).toBe(false);
  });

  it('键盘 ←/→ 在分段控件内切换，不依赖鼠标', async () => {
    const group = section.recoveryNode.querySelector('[role="radiogroup"]');
    const radios = [...group.querySelectorAll('[role="radio"]')];
    radios[0].focus();
    group.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await flush();
    expect(radios[1].getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(radios[1]);
    group.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    await flush();
    expect(radios[0].getAttribute('aria-checked')).toBe('true');
  });

  it('CSS：子节压掉大节线；子节标题降档；开关行内对齐规则就位', () => {
    // 子节选择器必须与大节同权重且在后，才压得住 `.settings__section + .settings__section`。
    expect(cssSrc).toMatch(/\.settings__section \+ \.settings__section--sub\s*\{[^}]*border-top: 0;/s);
    expect(cssSrc).toMatch(/\.settings__section--sub,\s*\n?\.settings__section \+ \.settings__section--sub\s*\{/);
    expect(cssSrc).toMatch(
      /\.settings__section-title--sub \{[\s\S]*?font-size: var\(--fs-base\);[\s\S]*?font-weight: 600;[\s\S]*?color: var\(--text-2\);/,
    );
    const subs = [...section.node.querySelectorAll('.settings__section--sub')];
    expect(subs).toHaveLength(5);
    for (const sub of subs) expect(sub.querySelector('.settings__section-title--sub')).toBeTruthy();
    expect(cssSrc).toMatch(/\.settings__switch-row__control\s*\{[^}]*justify-content: flex-start;/s);
  });

  it('提交口径不变：开关只进暂存，点「应用」写一次', async () => {
    const row = switchRows()[2];
    const input = row.querySelector('.switch input');
    input.checked = true;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
    expect(mocks.putBackupSettings).not.toHaveBeenCalled();
    expect(section.pendingCount()).toBe(1);

    await section.applyStaged();
    expect(mocks.putBackupSettings).toHaveBeenCalledTimes(1);
    expect(mocks.putBackupSettings.mock.calls[0][0]).toEqual({ scope: { attachments: true } });
  });
});
