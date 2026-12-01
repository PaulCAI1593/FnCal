/**
 * 0.9.14 规格 2 裁定（口径 m02585）：高级页 → 备份 / 恢复的排版与反馈。
 *
 * 覆盖裁定与规格 §2.3/§2.4/§4/§5/§7：
 *   L1 备份大项内 5 个子节带 `settings__section--sub`；两个顶层节不带；退役类不出现。
 *   L2 恢复行序 = 选文件 → 上传 → 模式 → 口令 → 口令说明 → 确认输入 → 开始恢复。
 *   L3 覆盖态「开始恢复」带 `btn--danger`，合并态不带。
 *   L4 恢复进行中：按钮 disabled + `aria-busy="true"` + 文案「正在恢复…」；结束后复原。
 *   L5 立即备份的暂存提示不再挂退役类 `settings__run-pending`。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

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

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

let section;

async function mount() {
  section = createBackupSection();
  document.body.append(section.node, section.recoveryNode);
  await section.load();
  await flush();
  return section;
}

const rowsOf = (root) => [...root.children].filter((node) => node.classList.contains('settings__row'));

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

describe('0.9.14 备份 / 恢复排版（规格 2）', () => {
  it('L1 备份内 5 个子节是 --sub；顶层两节不带；退役类不出现', () => {
    const subs = [...section.node.children].filter((node) => node.classList.contains('settings__section--sub'));
    expect(subs.length).toBe(5);
    expect(section.node.classList.contains('settings__section')).toBe(true);
    expect(section.node.classList.contains('settings__section--sub')).toBe(false);
    expect(section.node.classList.contains('backup')).toBe(false);
    expect(section.recoveryNode.classList.contains('settings__section')).toBe(true);
    expect(section.recoveryNode.classList.contains('settings__section--recovery')).toBe(false);
    expect(document.body.querySelector('.settings__run-pending')).toBeNull();
  });

  it('L2 恢复行序：选文件 → 上传 → 模式 → 口令 → 说明 → 确认 → 执行', () => {
    const children = [...section.recoveryNode.children];
    const pick = children.find((n) => n.classList.contains('settings__row') && n.querySelector('select'));
    const upload = children.find(
      (n) => n.classList.contains('settings__row') && /或上传备份包/.test(n.textContent),
    );
    // 0.9.16（B2）：恢复模式已从 settings__chips 两个 radio 改成分段控件，模式行仍是设置行。
    const mode = children.find((n) => n.classList.contains('settings__row') && n.querySelector('[role="radiogroup"]'));
    const pass = children.find(
      (n) => n.classList.contains('settings__row') && n.querySelector('input[type="password"]'),
    );
    const passHint = children.find((n) => n.classList.contains('settings__hint') && /明文包留空即可/.test(n.textContent));
    // 0.9.17 U8 改口径：二次确认是标准设置行（settings__row + 标签）。
    const confirm = children.find(
      (n) => n.classList.contains('settings__row') && /二次确认/.test(n.textContent),
    );
    const action = children.find((n) => n.tagName === 'BUTTON');
    const order = [pick, upload, mode, pass, passHint, confirm, action].map((n) => children.indexOf(n));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // 确认输入紧贴执行按钮之前。
    expect(children.indexOf(confirm)).toBe(children.indexOf(action) - 1);
    // 0.9.17 U8：多「二次确认」这一行。
    expect(rowsOf(section.recoveryNode).length).toBe(5);
  });

  it('L3 覆盖态按钮切 btn--danger，合并态回普通', () => {
    const action = [...section.recoveryNode.children].find((n) => n.tagName === 'BUTTON');
    // 0.9.16（B2）：模式按钮是 role=radio 的 button，点选即切（active 态由 is-on 与 aria-checked 表达）。
    const overwrite = section.recoveryNode.querySelector('[role="radio"][data-mode="overwrite"]');
    const merge = section.recoveryNode.querySelector('[role="radio"][data-mode="merge"]');
    expect(action.classList.contains('btn--danger')).toBe(false);
    overwrite.click();
    expect(action.classList.contains('btn--danger')).toBe(true);
    merge.click();
    expect(action.classList.contains('btn--danger')).toBe(false);
  });

  it('L4 恢复中按钮 aria-busy + 文案「正在恢复…」，结束后复原', async () => {
    let release;
    mocks.restoreBackupFile.mockImplementation(
      () => new Promise((resolve) => {
        release = () => resolve({ ok: true });
      }),
    );
    const select = section.recoveryNode.querySelector('select[aria-label="选择备份文件"]');
    select.value = 'FnCal-备份-a.tar.gz';
    const action = [...section.recoveryNode.children].find((n) => n.tagName === 'BUTTON');
    action.click();
    await flush();
    expect(action.disabled).toBe(true);
    expect(action.getAttribute('aria-busy')).toBe('true');
    expect(action.textContent).toBe('正在恢复…');
    release();
    await flush();
    expect(action.disabled).toBe(false);
    expect(action.getAttribute('aria-busy')).toBeNull();
    expect(action.textContent).toBe('开始恢复');
    expect(mocks.toast).toHaveBeenCalledWith(expect.stringContaining('恢复完成'));
  });
});
