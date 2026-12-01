/**
 * 0.9.22 R8：附件存放位置说明区 6 条压到 3 条，去掉上屏的内部状态词「未确认」。
 *
 * 口径 `product/0.9.22-批次口径.md` §2 R8：
 *  - 常显 3 条：hint（合并 .ics 导出）、restartHint、aiHint；
 *  - exportHint / rootHint 两个 key 与挂载删除；
 *  - 读不到权限时用 testUnknown（「权限检测不可用…」），不再出现「未确认」。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const mocks = {
  getAttachmentUsage: vi.fn(),
  getInstanceAttachmentSettings: vi.fn(),
  putInstanceAttachmentSettings: vi.fn(),
  listFolderRoots: vi.fn(),
  toast: vi.fn(),
};

vi.mock('../src/js/api-client.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    getAttachmentUsage: mocks.getAttachmentUsage,
    getInstanceAttachmentSettings: mocks.getInstanceAttachmentSettings,
    putInstanceAttachmentSettings: mocks.putInstanceAttachmentSettings,
    listFolderRoots: mocks.listFolderRoots,
  };
});
vi.mock('../src/js/toast.js', () => ({ toast: mocks.toast }));
vi.mock('../src/js/folder-browser.js', () => ({ openFolderBrowser: vi.fn() }));
vi.mock('../src/js/proposals-panel.js', () => ({ confirmAction: vi.fn() }));

const { openAccountDialog } = await import('../src/js/account-dialog.js');
const { DEFAULT_SETTINGS } = await import('../src/js/store.js');

const flush = () => new Promise((r) => setTimeout(r, 0));
const SRC = path.join(process.cwd(), 'src');
const I18N = fs.readFileSync(path.join(SRC, 'i18n/zh-CN.js'), 'utf8');
const ACCOUNT = fs.readFileSync(path.join(SRC, 'js/account-dialog.js'), 'utf8');

const NEW = {
  hint: '附件随 FnCal 备份，不随 .ics 导出；直接拷进目录的未登记文件不算附件。',
  restart: '选一块 fnOS 已授权给 FnCal、可写入的文件夹；改过「可访问的文件」后需重启 FnCal。',
  ai: 'AI 读写的附件也会复制进附件库。',
  unknown: '权限检测不可用',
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

const USAGE = {
  usage: {
    totalBytes: 0,
    attachmentBytes: 0,
    thumbnailBytes: 0,
    count: 0,
    quota: { enabled: false, gb: 5, bytes: 5 * 1024 ** 3, percent: 0, warn: false, warning: '' },
  },
};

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

let opened = null;

beforeEach(() => {
  document.body.replaceChildren();
  document.head.replaceChildren();
  localStorage.clear();
  mocks.getAttachmentUsage.mockResolvedValue(USAGE);
  mocks.getInstanceAttachmentSettings.mockResolvedValue({ values: { ...SETTINGS }, canEdit: true });
  mocks.listFolderRoots.mockResolvedValue({ permission: { state: 'ok' }, roots: [], authorised: [] });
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

describe('0.9.22 R8 附件存放位置说明区', () => {
  it('说明区常显 3 条，文案逐字', async () => {
    opened = openAccountDialog({ user: { username: 'admin', role: 'admin' }, store: makeStore(), tab: 'advanced' });
    await flush();
    const label = Array.from(opened.dialog.querySelectorAll('.settings__label')).find(
      (n) => n.textContent === '附件存放位置',
    );
    expect(label).toBeTruthy();
    const row = label.closest('.settings__row');
    const texts = Array.from(row.querySelectorAll('p.settings__hint'))
      .map((n) => n.textContent.trim())
      .filter(Boolean)
      // 「fnOS 授权：…」是状态行，不是说明句；说明句只数新文案这三条。
      .filter((s) => !s.startsWith('fnOS 授权'));
    expect(texts).toHaveLength(3);
    expect(texts).toContain(NEW.hint);
    expect(texts).toContain(NEW.restart);
    expect(texts).toContain(NEW.ai);
  });

  it('旧两条不再渲染、key 已删', () => {
    expect(ACCOUNT).not.toContain('settings.attachmentStorage.exportHint');
    expect(ACCOUNT).not.toContain('settings.attachmentStorage.rootHint');
    expect(I18N).not.toContain("'settings.attachmentStorage.exportHint'");
    expect(I18N).not.toContain("'settings.attachmentStorage.rootHint'");
  });

  it('读不到权限时只说「权限检测不可用」，不再上屏「未确认」', () => {
    expect(I18N).toContain(`'settings.attachmentStorage.testUnknown': '${NEW.unknown}'`);
    const hits = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(js|css|json)$/.test(entry.name)) {
          const raw = fs.readFileSync(full, 'utf8');
          // 「上屏」判据：去掉注释与字符串保留原义，只查字符串字面量。
          const stripped = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
          if (stripped.includes('未确认')) hits.push(path.relative(SRC, full));
        }
      }
    };
    walk(SRC);
    expect(hits).toEqual([]);
  });

  it('hint 与 aiHint 仍是逐字新文案', () => {
    expect(I18N).toContain(`'settings.attachmentStorage.hint': '${NEW.hint}'`);
    expect(I18N).toContain(`'settings.attachmentStorage.aiHint': '${NEW.ai}'`);
    expect(I18N).toContain(`'settings.attachmentStorage.restartHint': '${NEW.restart}'`);
  });
});
