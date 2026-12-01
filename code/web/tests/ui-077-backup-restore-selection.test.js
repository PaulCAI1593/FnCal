/**
 * 0.9.11（P7 H3）：恢复下拉重建时保留用户原来选中的那份备份。
 *
 * 现场：点「备份 / 恢复」读回列表后，`renderFiles()` 用 `replaceChildren()` 重建选项，
 * 浏览器把 select 的选中值重置成第一项，于是刚选好的文件跳到最新的安全备份。
 *
 * 口径：
 *   H3-a 列表刷新后，原选中项还在列表里 → 仍选中它。
 *   H3-b 原选中项已经不在列表里（被轮换删掉）→ 选第一项。
 *   H3-c 列表为空 → 只剩占位项，恢复按钮禁用。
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
}));

vi.mock('../src/js/api-client.js', async (importOriginal) => ({
  ...(await importOriginal()),
  ...mocks,
}));

vi.mock('../src/js/toast.js', () => ({ toast: vi.fn() }));

const { createBackupSection } = await import('../src/js/backup-settings.js');

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const filesOf = (...names) => names.map((name) => ({ name, bytes: 4 * 1024 * 1024 }));

function fileSelectIn(node) {
  const select = node.querySelector('select[aria-label="选择备份文件"]');
  expect(select).toBeTruthy();
  return select;
}

async function mount() {
  const section = createBackupSection();
  // 0.9.13（口径 m02492）：恢复控件搬到 `recoveryNode`（高级页第三个顶层节），
  // 挂载时两节都进 DOM；本文件断言未改。
  document.body.append(section.node, section.recoveryNode);
  await section.load();
  await flush();
  return section;
}

beforeEach(() => {
  document.body.innerHTML = '';
  mocks.getBackupSettings.mockResolvedValue({ settings: {} });
  mocks.getBackupStatus.mockResolvedValue({ status: {} });
  mocks.listBackupFiles.mockResolvedValue({ items: [] });
});

afterEach(() => {
  document.body.innerHTML = '';
  vi.clearAllMocks();
});

describe('0.9.11 恢复下拉保留选中项（H3）', () => {
  it('H3-a 原选中项仍在列表里时保持选中', async () => {
    const files = filesOf('FnCal-备份-a-20261123-010101.tar.gz', 'FnCal-备份-b-20261123-020202.tar.gz', 'FnCal-安全备份-c-20261123-030303.tar.gz');
    mocks.listBackupFiles.mockResolvedValue({ items: files });
    const section = await mount();

    const select = fileSelectIn(section.recoveryNode);
    expect(select.options.length).toBe(3);
    select.value = 'FnCal-备份-b-20261123-020202.tar.gz';

    // 再读一次列表（同内容，模拟刷新状态后重绘）。
    mocks.listBackupFiles.mockResolvedValue({ items: files });
    await section.load();
    await flush();

    expect(select.value).toBe('FnCal-备份-b-20261123-020202.tar.gz');
    expect(select.options[select.selectedIndex].text).toContain('FnCal-备份-b-20261123-020202.tar.gz');
  });

  it('H3-b 原选中项已不在列表里时回到第一项', async () => {
    mocks.listBackupFiles.mockResolvedValue({
      items: filesOf('FnCal-备份-a-20261123-010101.tar.gz', 'FnCal-备份-b-20261123-020202.tar.gz'),
    });
    const section = await mount();
    const select = fileSelectIn(section.recoveryNode);
    select.value = 'FnCal-备份-b-20261123-020202.tar.gz';

    mocks.listBackupFiles.mockResolvedValue({
      items: filesOf('FnCal-安全备份-c-20261123-030303.tar.gz', 'FnCal-备份-d-20261123-040404.tar.gz'),
    });
    await section.load();
    await flush();

    expect(select.value).toBe('FnCal-安全备份-c-20261123-030303.tar.gz');
  });

  it('H3-c 列表为空时只留占位项并禁用恢复按钮', async () => {
    const section = await mount();
    const select = fileSelectIn(section.recoveryNode);
    mocks.listBackupFiles.mockResolvedValue({ items: [] });
    await section.load();
    await flush();

    expect(select.options.length).toBe(1);
    expect(select.options[0].value).toBe('');
    expect(select.value).toBe('');
    const restore = Array.from(section.recoveryNode.querySelectorAll('button'))
      .find((button) => button.textContent.includes('恢复'));
    expect(restore && restore.disabled).toBe(true);
  });
});
