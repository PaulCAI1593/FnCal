/**
 * 0.9.16 B9（口径 §B9；用户 m00175/m00176「这边不留空」）：设置→一般→附件存放位置，
 * NAS 行左侧空白。
 *
 * 背景：`attachmentRootRow` 原用 `.settings__row settings__row--split` + 空
 * `settings__label` 占位，空标签占住标签列，值列被推到右边。
 *
 * 覆盖：
 *   1 结构：NAS 行是纯值列容器 `.attachment-root`，没有空标签、不是 split 行。
 *   2 层级：`.attachment-root` 直接挂在「附件存放位置」行的 `.settings__stack` 里。
 *   3 铺满：`.folder-field__row` 在值列内，输入框吃剩余宽；0.9.26 R30 后这一行只剩
 *     「选择 NAS 文件夹」一个按钮。
 *   4 CSS：`.attachment-root` 纵向排列 + `[hidden]` 真正隐藏。
 *   5 「应用文件夹」态：整行隐藏。
 *   6 0.9.26 R30：「测试写入」与「迁移附件」同一行、两钮等宽均分。
 *   7 0.9.26 R30：「应用文件夹」态「测试写入」隐藏，「迁移附件」仍在。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const mocks = vi.hoisted(() => ({
  listFolder: vi.fn(),
  testAttachmentStorage: vi.fn(),
  getAttachmentUsage: vi.fn(),
  getInstanceAttachmentSettings: vi.fn(),
  putInstanceAttachmentSettings: vi.fn(),
  listFolderRoots: vi.fn(),
}));

vi.mock('../src/js/api-client.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    listFolder: mocks.listFolder,
    testAttachmentStorage: mocks.testAttachmentStorage,
    getAttachmentUsage: mocks.getAttachmentUsage,
    getInstanceAttachmentSettings: mocks.getInstanceAttachmentSettings,
    putInstanceAttachmentSettings: mocks.putInstanceAttachmentSettings,
    listFolderRoots: mocks.listFolderRoots,
  };
});
vi.mock('../src/js/toast.js', () => ({ toast: vi.fn() }));
vi.mock('../src/js/proposals-panel.js', () => ({ confirmAction: vi.fn() }));

const { openAccountDialog } = await import('../src/js/account-dialog.js');
const { DEFAULT_SETTINGS } = await import('../src/js/store.js');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '..', 'src');
const READ = (rel) => readFileSync(path.join(SRC, rel), 'utf8');
const CALENDAR_CSS = READ('styles/calendar.css');

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const settle = async () => {
  for (let i = 0; i < 6; i += 1) await flush();
};

function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function declsOf(css, selector) {
  const out = [];
  const src = stripComments(css);
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(src))) {
    const sel = m[1].trim();
    if (sel.split(',').map((s) => s.trim()).includes(selector)) {
      for (const part of m[2].split(';')) {
        const idx = part.indexOf(':');
        if (idx > 0) out.push(`${part.slice(0, idx).trim()}:${part.slice(idx + 1).trim()}`);
      }
    }
  }
  return out;
}

function makeStore(storage) {
  const state = { ...DEFAULT_SETTINGS, attachmentStorage: storage, attachmentRoot: '/vol1/1000/Photo' };
  return {
    getSettings: () => ({ ...state }),
    saveSettings: async (patch) => Object.assign(state, patch),
    getCalendars: () => [{ id: 'default', displayName: '我的日历', type: 'vevent', color: '#3272d9' }],
    getCalendar: (id) => (id === 'default' ? { id: 'default', displayName: '我的日历' } : null),
    isCalendarVisible: () => true,
    updateCalendar: vi.fn(async () => ({ ok: true })),
    refreshCalendars: async () => [],
  };
}

const SETTINGS = {
  attachmentStorage: 'library',
  attachmentRoot: '/vol1/1000/Photo',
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

const rootRow = () => document.querySelector('.attachment-root');
const storageRow = () => {
  const node = rootRow();
  return node ? node.closest('.settings__row') : null;
};

describe('B9 设置→附件存放位置：NAS 行不留空', () => {
  let opened = null;

  beforeEach(() => {
    document.body.replaceChildren();
    document.head.replaceChildren();
    localStorage.clear();
    mocks.getAttachmentUsage.mockResolvedValue({ ok: true, bytes: 0, thumbnailBytes: 0, quota: null });
    mocks.getInstanceAttachmentSettings.mockResolvedValue({ values: { ...SETTINGS }, canEdit: true });
    mocks.putInstanceAttachmentSettings.mockResolvedValue({ values: { ...SETTINGS }, canEdit: true });
    mocks.listFolderRoots.mockResolvedValue({ ok: true, authorisationEnabled: true, authorised: [], roots: [] });
  });

  afterEach(() => {
    if (opened) opened.close();
    opened = null;
    document.body.replaceChildren();
  });

  async function open(storage = 'library') {
    // 对话框读的是服务端实例设置，不是本地 store；两处都设成同一值。
    mocks.getInstanceAttachmentSettings.mockResolvedValue({
      values: { ...SETTINGS, attachmentStorage: storage },
      canEdit: true,
    });
    opened = openAccountDialog({ user: { username: 'admin', role: 'admin' }, store: makeStore(storage), tab: 'general' });
    await settle();
    return opened;
  }

  it('1 NAS 行是纯值列：没有空标签，不是 split 行', async () => {
    await open();
    const row = storageRow();
    expect(row).toBeTruthy();
    expect(row.textContent).toContain('附件存放位置');
    const holder = rootRow();
    expect(holder).toBeTruthy();
    expect(holder.classList.contains('settings__label')).toBe(false);
    expect(holder.classList.contains('settings__row--split')).toBe(false);
    // 空标签占位必须消失：这一行里不应再出现空文本的 settings__label
    const labels = [...row.querySelectorAll('.settings__label')].filter((n) => !n.textContent.trim());
    expect(labels).toHaveLength(0);
  });

  it('2 挂在附件存放位置行的值列 stack 里，与分段控件同一列', async () => {
    await open();
    const holder = rootRow();
    const stack = holder.parentElement;
    expect(stack.classList.contains('settings__stack')).toBe(true);
    const seg = stack.querySelector('.segmented');
    expect(seg).toBeTruthy();
    expect(seg.parentElement).toBe(stack);
  });

  it('3 路径行只剩输入框 + 「选择 NAS 文件夹」（0.9.26 R30）', async () => {
    await open();
    const holder = rootRow();
    const fieldRow = holder.querySelector('.folder-field__row');
    expect(fieldRow).toBeTruthy();
    expect(fieldRow.querySelector('.input')).toBeTruthy();
    // R30：测试写入已下移到迁移附件那一行，路径行不再有它。
    const buttons = [...fieldRow.querySelectorAll('button')];
    expect(buttons.map((b) => b.textContent.trim())).toEqual(['选择 NAS 文件夹']);
  });

  it('4 CSS：纵向排列、hidden 真隐藏、行内按钮不换行不压缩', () => {
    expect(declsOf(CALENDAR_CSS, '.attachment-root')).toEqual(
      expect.arrayContaining(['display:flex', 'flex-direction:column', 'min-width:0']),
    );
    expect(declsOf(CALENDAR_CSS, '.attachment-root[hidden]')).toEqual(expect.arrayContaining(['display:none']));
    expect(declsOf(CALENDAR_CSS, '.attachment-root .folder-field__row')).toEqual(
      expect.arrayContaining(['flex-wrap:nowrap']),
    );
    expect(declsOf(CALENDAR_CSS, '.attachment-root .folder-field__row .btn')).toEqual(
      expect.arrayContaining(['flex:0 0 auto', 'white-space:nowrap']),
    );
    // 手机档：输入框独占一行、按钮换行但保持原宽（否则输入框只剩约 30px）
    const narrow = CALENDAR_CSS.slice(CALENDAR_CSS.indexOf('@media (max-width: 520px)', CALENDAR_CSS.indexOf('.attachment-root')));
    const narrowBlock = narrow.slice(0, narrow.indexOf('\n}') + 2);
    expect(narrowBlock).toContain('.attachment-root .folder-field__row');
    expect(narrowBlock).toContain('flex-wrap: wrap');
    expect(narrowBlock).toContain('flex: 1 1 100%');
  });

  it('5 「应用文件夹」态：NAS 行隐藏', async () => {
    await open('app');
    expect(rootRow().hidden).toBe(true);
  });

  it('6 「测试写入」与「迁移附件」同一行、两钮等宽均分（0.9.26 R30）', async () => {
    await open();
    const actions = document.querySelector('.attachment-actions');
    expect(actions).toBeTruthy();
    expect(actions.classList.contains('folder-field__row')).toBe(true);
    const buttons = [...actions.querySelectorAll('button')];
    expect(buttons.map((b) => b.textContent.trim())).toEqual(['迁移附件', '测试写入']);
    // 两钮同属这一行；路径行里不再出现它们。
    const pathRow = rootRow().querySelector('.folder-field__row');
    expect(pathRow.contains(buttons[0])).toBe(false);
    expect(pathRow.contains(buttons[1])).toBe(false);
    // CSS：等宽均分、不换行。
    expect(declsOf(CALENDAR_CSS, '.attachment-actions')).toEqual(
      expect.arrayContaining(['flex-wrap:nowrap']),
    );
    expect(declsOf(CALENDAR_CSS, '.attachment-actions .btn')).toEqual(
      expect.arrayContaining(['flex:1 1 0', 'min-width:0']),
    );
  });

  it('7 「应用文件夹」态「测试写入」隐藏，「迁移附件」仍在', async () => {
    await open('app');
    const actions = document.querySelector('.attachment-actions');
    expect(actions).toBeTruthy();
    const byText = (text) =>
      [...actions.querySelectorAll('button')].find((b) => b.textContent.trim() === text);
    const migrate = byText('迁移附件');
    const probe = [...actions.querySelectorAll('button')].find((b) => b.hidden);
    expect(migrate).toBeTruthy();
    expect(migrate.hidden).toBe(false);
    // 隐藏的那个就是测试写入（默认文案已是「测试写入」）。
    expect(probe).toBeTruthy();
    expect(probe.textContent.trim()).toBe('测试写入');
  });
});
