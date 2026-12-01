/**
 * 0.9.29 R45：备份位置选「应用文件夹」时不显示「测试写入」按钮。
 *
 * 用户原话（2026-11-26）：「备份位置-应用文件夹不显示测试写入按钮」。
 * 根因：`src/js/backup-settings.js` 的 `renderDestination()` 只隐藏了 nasBox / webdavBox /
 * s3Box，从未处理 testButton，于是 local 态按钮仍然显示。
 * 口径与附件那行一致（`src/js/account-dialog.js` 的 attachmentRootTest：应用文件夹态隐藏）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getBackupSettings: vi.fn(),
  putBackupSettings: vi.fn(async () => ({})),
  testBackupDestination: vi.fn(async () => ({ ok: true })),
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

async function mount(settings) {
  mocks.getBackupSettings.mockResolvedValue({ settings });
  mocks.getBackupStatus.mockResolvedValue({ status: {} });
  mocks.listBackupFiles.mockResolvedValue({ items: [] });
  const section = createBackupSection();
  document.body.append(section.node);
  await section.load();
  await flush();
  return section;
}

/** 备份区里唯一的探针按钮（共用件默认 class `btn settings__btn`）。 */
const probeOf = (section) => section.node.querySelector('button.settings__btn');

beforeEach(() => {
  document.body.replaceChildren();
  Object.values(mocks).forEach((fn) => fn.mockClear());
});

afterEach(() => {
  document.body.replaceChildren();
  vi.clearAllMocks();
});

describe('0.9.29 R45 应用文件夹态隐藏测试写入', () => {
  it('R45-1 没有目的地配置（默认应用文件夹）时按钮隐藏', async () => {
    const section = await mount({});
    expect(probeOf(section)).not.toBeNull();
    expect(probeOf(section).hidden).toBe(true);
  });

  it('R45-2 NAS 目的地时按钮显示', async () => {
    const section = await mount({ destination: { kind: 'nas', root: '/vol1/备份/FnCal' } });
    expect(probeOf(section).hidden).toBe(false);
  });

  it('R45-3 切换目的地即翻转：nas → 应用文件夹 → nas', async () => {
    const section = await mount({ destination: { kind: 'nas', root: '/vol1/备份/FnCal' } });
    const probe = probeOf(section);
    expect(probe.hidden).toBe(false);

    section.node.querySelector('[role="radio"][data-kind="local"]').click();
    await flush();
    expect(probe.hidden).toBe(true);

    section.node.querySelector('[role="radio"][data-kind="nas"]').click();
    await flush();
    expect(probe.hidden).toBe(false);
  });
});
