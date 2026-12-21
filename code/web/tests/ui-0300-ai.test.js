/**
 * 0.3.0（P4）：设置 →「AI」页签
 *
 * 设计侧唯一真源：`design/M8-AI接入设置页-规范.md`。本文件锁的是三类东西：
 *   1. 结构：五个页签的顺序与文案、AI 页三块（服务 / 凭据 / 提案队列）在不在；
 *   2. 行为：只读用户的开关不可改、权限矩阵默认全「不可见」、写入模式 direct 要过二次确认、
 *      新建凭据返回的明文令牌只在一次性面板里出现一次、提案的过期/冲突态；
 *   3. 样式与文案：窄屏五页签不换行不横滚（≤400px 收到 6px）、i18n 键全量存在、只用既有变量。
 *
 * 断言写数值和 DOM 事实，不写「实现了什么函数」，这样回归时能真的变红。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';

const mocks = vi.hoisted(() => ({
  // 账户页既有依赖（挂载时就会调，缺一个就抛）
  changePassword: vi.fn(),
  logoutAll: vi.fn(async () => ({ ok: true })),
  updateProfile: vi.fn(async () => ({ ok: true })),
  listAdminUsers: vi.fn(async () => []),
  createAdminUser: vi.fn(),
  updateAdminUser: vi.fn(),
  getCalDavSyncStatus: vi.fn(async () => ({ ok: true })),
  exportDiagnostics: vi.fn(async () => ({ ok: true })),
  fixCalDavDavAccess: vi.fn(async () => ({ ok: true })),
  // 0.3.0（P4）：AI 页依赖
  getAiSettings: vi.fn(),
  updateAiSettings: vi.fn(),
  listAiCredentials: vi.fn(),
  createAiCredential: vi.fn(),
  updateAiCredential: vi.fn(),
  deleteAiCredential: vi.fn(),
  listAiProposals: vi.fn(),
  acceptAiProposal: vi.fn(),
  rejectAiProposal: vi.fn(),
  toast: vi.fn(),
}));

vi.mock('../src/js/api-client.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    changePassword: mocks.changePassword,
    logoutAll: mocks.logoutAll,
    updateProfile: mocks.updateProfile,
    listAdminUsers: mocks.listAdminUsers,
    createAdminUser: mocks.createAdminUser,
    updateAdminUser: mocks.updateAdminUser,
    getCalDavSyncStatus: mocks.getCalDavSyncStatus,
    exportDiagnostics: mocks.exportDiagnostics,
    fixCalDavDavAccess: mocks.fixCalDavDavAccess,
    getAiSettings: mocks.getAiSettings,
    updateAiSettings: mocks.updateAiSettings,
    listAiCredentials: mocks.listAiCredentials,
    createAiCredential: mocks.createAiCredential,
    updateAiCredential: mocks.updateAiCredential,
    deleteAiCredential: mocks.deleteAiCredential,
    listAiProposals: mocks.listAiProposals,
    acceptAiProposal: mocks.acceptAiProposal,
    rejectAiProposal: mocks.rejectAiProposal,
  };
});

vi.mock('../src/js/toast.js', () => ({ toast: mocks.toast }));

const {
  createAiSettingsPage,
  mcpAddress,
  mcpPlaceholderUrl,
  placeholderScheme,
  permLabel,
  credentialSummary,
  relativeUsedAt,
  proposalIsExpired,
  proposalHoursLeft,
  proposalDiff,
  sortProposals,
  clampDays,
  PERM_LEVELS,
  WRITE_MODES,
  DEFAULT_TIME_WINDOW,
  DEFAULT_FIELD_MASK,
  PAST_DAYS_LIMITS,
  FUTURE_DAYS_LIMITS,
} = await import('../src/js/ai-settings.js');
const { openAccountDialog } = await import('../src/js/account-dialog.js');
const { DEFAULT_SETTINGS } = await import('../src/js/store.js');
const { hasKey, missingKeys } = await import('../src/i18n/index.js');

const readSrc = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');

const TOKEN = 'fncal_ai_abcdefghijklmnopqrstuvwxyz012345';

function makeStore() {
  const state = { ...DEFAULT_SETTINGS };
  const calendars = [
    { id: 'default', displayName: '我的日历', type: 'vevent', color: '#3272d9' },
    { id: 'work', displayName: '工作', type: 'vevent', color: '#2f855a' },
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

function credential(overrides = {}) {
  return {
    id: 'cred-1',
    label: 'Claude',
    grants: { default: 'read', work: 'write' },
    grantSummary: { read: 1, write: 1, hidden: 0 },
    timeWindow: { pastDays: 7, futureDays: 90 },
    fieldMask: { location: true, description: false, attendees: false },
    writeMode: 'proposal',
    rateLimit: 60,
    createdAt: '2026-10-01T00:00:00.000Z',
    lastUsedAt: null,
    revokedAt: null,
    tokenHint: 'abcd',
    ...overrides,
  };
}

const tick = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};
// 0.6.13（首包拆分）：AI 页模块改为 `import()`，点页签后要等它挂载并拉完首屏数据。
// account-dialog 在 `refresh()` 成功后给外壳写 `data-loaded="true"`，按它等最稳。
const aiReady = async (dialog) => {
  for (let i = 0; i < 100; i++) {
    const host = dialog.querySelector('#settings-page-ai');
    if (host && host.dataset.loaded === 'true') return;
    await tick();
    // 动态 import 要走真实任务队列，只 microtask 转圈会在模块到达前用完次数。
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
};

/** 0.4.23（S11）：PIN 区块只在「允许代办批准」打开后出现；打开要先过一次确认。 */
async function enableAgentApproval(editor) {
  const box = editor.querySelector('.ai-approval__switch input[type="checkbox"]');
  box.checked = true;
  box.dispatchEvent(new Event('change', { bubbles: true }));
  await tick();
  const confirm = document.querySelector('.settings-confirm');
  const okBtn = [...confirm.querySelectorAll('.btn')].find((b) => b.textContent.trim() === '允许');
  okBtn.click();
  await tick();
}

describe('0.3.0 P4 · 设置 →「AI」页签', () => {
  let opened = null;

  beforeEach(() => {
    document.body.replaceChildren();
    Object.values(mocks).forEach((fn) => fn.mockClear());
    mocks.getAiSettings.mockImplementation(async () => ({
      ok: true,
      settings: { enabled: false, mcpPath: '/mcp', updatedAt: null, updatedBy: null },
    }));
    mocks.updateAiSettings.mockImplementation(async (enabled) => ({
      ok: true,
      settings: { enabled: Boolean(enabled), mcpPath: '/mcp' },
    }));
    mocks.listAiCredentials.mockResolvedValue({ ok: true, credentials: [] });
    mocks.listAiProposals.mockResolvedValue({ ok: true, proposals: [] });
    mocks.createAiCredential.mockResolvedValue({ ok: true, credential: credential(), token: TOKEN });
    mocks.updateAiCredential.mockResolvedValue({ ok: true, credential: credential() });
    mocks.deleteAiCredential.mockResolvedValue({ ok: true, deleted: true });
    mocks.acceptAiProposal.mockResolvedValue({ ok: true });
    mocks.rejectAiProposal.mockResolvedValue({ ok: true });
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn(async () => {}) },
    });
  });

  afterEach(() => {
    if (opened) opened.close();
    opened = null;
    document.body.replaceChildren();
  });

  function open(user = { username: 'alice', displayName: 'Alice', role: 'admin' }) {
    opened = openAccountDialog({ user, store: makeStore() });
    return opened.dialog;
  }

  async function openAiTab(dialog) {
    dialog.querySelector('#settings-tab-ai').click();
    await tick();
    await aiReady(dialog);
    await aiReady(dialog);
  }

  it('五个页签：顺序是 一般 / 高级 / 标签 / CalDAV / AI，文案不裁', () => {
    const dialog = open();
    const buttons = [...dialog.querySelectorAll('.settings__tabs button')];
    // 0.6.2：删除「卡片」页签（卡片跟随 App 登录态，不再发令牌）。
    // 0.6.4（用户）：「日历」页签收进 CalDAV 页，页签 5→4；CalDAV 是第 2 枚。
    // 0.6.15（用户）：快捷键页签搬到头像菜单，设置退回三页签。
    // 0.7.0 起（用户）：新增「标签」第 2 页签，CalDAV 第 3、AI 第 4。
    // 0.9.1（F.4C，用户 2026-11-20）：附件设置搬进「高级」，插在「一般」与「标签」之间。
    expect(buttons.map((b) => b.textContent.trim())).toEqual(['一般', '高级', '标签', 'CalDAV', 'AI']);
      // 其余页签不带 aria-label（可见文字即全称）
    expect(buttons[3].getAttribute('aria-label')).toBe(null);
    expect(buttons.map((b) => b.id)).toEqual([
      'settings-tab-general',
      'settings-tab-advanced',
      'settings-tab-tags',
      'settings-tab-account',
      'settings-tab-ai',
    ]);
    // 第 2 枚不再是「CalDAV 账户」（窄屏就是它把页签撑爆的）
    expect(buttons[2].textContent).not.toContain('账户');
    // 页签与页一一对应
    buttons.forEach((button, i) => {
      const panelId = button.getAttribute('aria-controls');
      expect(dialog.querySelector(`#${panelId}`)).not.toBe(null);
      expect(button.getAttribute('role')).toBe('tab');
      expect(button.getAttribute('aria-selected')).toBe(String(i === 0));
    });
  });

  it('AI 页默认隐藏；切过去后可见，且页内标题是「AI 接入」而不是「AI」', async () => {
    const dialog = open();
    const page = dialog.querySelector('#settings-page-ai');
    expect(page).not.toBe(null);
    expect(page.hidden).toBe(true);
    await openAiTab(dialog);
    expect(page.hidden).toBe(false);
    expect(dialog.querySelector('#settings-tab-ai').getAttribute('aria-selected')).toBe('true');
    // 0.6.6（用户）：页签已写「AI」，页内大标题「AI 接入」语义重复，已删；
    // 页面第一块直接是「服务」卡片（旧断言 `0.3.0 起` 要求标题文字为「AI 接入」）。
    expect(dialog.querySelector('.ai-page__title')).toBe(null);
    expect(page.firstElementChild.classList.contains('settings__section--service')).toBe(true);
  });

  it('AI 页只有两块：服务 / 凭据（提案队列与回收站小节都不在页里）', async () => {
    const dialog = open();
    await openAiTab(dialog);
    const page = dialog.querySelector('#settings-page-ai');
    expect(page.querySelector('.settings__section--service')).not.toBe(null);
    expect(page.querySelector('.settings__section--creds')).not.toBe(null);
    // 0.4.9（用户）：「设置里这行字不要」——第三块整块删除，不留空壳。
    expect(page.querySelector('.settings__section--proposals')).toBe(null);
    expect(page.textContent).not.toContain('提案队列');
    // 0.4.14（M4 §2 硬规则 4、M21 第 3 版 §2.4）：回收站移入凭据编辑器，AI 页底部不再有独立小节、
    // 也不留空容器，故结构固定为 2 块。
    expect(page.querySelectorAll('.settings__section')).toHaveLength(2);
    expect(page.querySelector('.settings__section--trash')).toBe(null);
    expect(page.querySelector('.ai-block--trash')).toBe(null);
    // 服务块：开关 + 只读 MCP 地址 + 复制
    const address = page.querySelector('input.ai-mcp-address');
    expect(address.readOnly).toBe(true);
    expect(address.value.endsWith('/mcp')).toBe(true);
    expect(page.querySelector('.ai-mcp-copy')).not.toBe(null);
    // 凭据块：新建入口（服务关着时禁用）
    expect(page.querySelector('.ai-new-cred')).not.toBe(null);
  });

  it('只读用户看不到可编辑的开关，且有「仅管理员可修改」说明', async () => {
    const dialog = open({ username: 'bob', displayName: 'Bob', role: 'user' });
    await openAiTab(dialog);
    const input = dialog.querySelector('#settings-page-ai .settings__section--service .switch input');
    expect(input).not.toBe(null);
    expect(input.disabled).toBe(true);
    expect(dialog.querySelector('#settings-page-ai .ai-hint-inline').textContent).toContain('仅管理员可修改');
    // 只读用户也不该看到「新建凭据」可用
    expect(dialog.querySelector('#settings-page-ai .ai-new-cred').disabled).toBe(true);
  });

  // 0.3.2（用户）：「AI设置修改，直接应用了，应该要点底下的应用按钮才应用」
  // 行为从「切开关即落库」改成「切开关只暂存，点页脚『应用』才落库」。
  // 本断言按新口径改，不是放宽：下面仍然断言落库次数与参数，另加「未点应用前一次都不调」。
  // 暂存细节与放弃路径在 tests/ui-0302-ai.test.js。
  it('管理员切服务开关只暂存，点「应用」才调用 updateAiSettings(enabled)', async () => {
    const dialog = open();
    await openAiTab(dialog);
    const input = dialog.querySelector('#settings-page-ai .settings__section--service .switch input');
    expect(input.disabled).toBe(false);
    input.checked = true;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await tick();
    expect(mocks.updateAiSettings).not.toHaveBeenCalled();
    const buttons = [...dialog.querySelectorAll('.settings__actions .btn')];
    buttons[buttons.length - 1].click();
    await tick();
    await tick();
    expect(mocks.updateAiSettings).toHaveBeenCalledTimes(1);
    expect(mocks.updateAiSettings.mock.calls[0][0]).toBe(true);
  });

  it('新建凭据：矩阵默认全「不可见」，写入模式默认 proposal，时间窗默认 7/90', async () => {
    mocks.getAiSettings.mockResolvedValue({ ok: true, settings: { enabled: true, mcpPath: '/mcp' } });
    const dialog = open();
    await openAiTab(dialog);
    dialog.querySelector('#settings-page-ai .ai-new-cred').click();
    await tick();
    const editor = dialog.querySelector('.ai-editor');
    expect(editor).not.toBe(null);
    const rows = [...editor.querySelectorAll('.ai-matrix__row')];
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      const hidden = row.querySelector('.segmented button[data-value="hidden"]');
      expect(hidden.getAttribute('aria-checked')).toBe('true');
      // 三档的其余两档不能是选中态
      expect(row.querySelector('.segmented button[data-value="read"]').getAttribute('aria-checked')).toBe('false');
      expect(row.querySelector('.segmented button[data-value="write"]').getAttribute('aria-checked')).toBe('false');
    }
    // 写入模式默认 proposal（direct 不能是默认值）；0.4.13 第 2 版起「操作方式」是两组，
    // 不能再用 `.pop()` 取最后一段——按 data-mode 精确定位到「新建、修改」组。
    const modeGroup = editor.querySelector('.ai-mode-row[data-mode="writeMode"] .segmented.ai-seg');
    expect(modeGroup.querySelector('button[data-value="proposal"]').getAttribute('aria-checked')).toBe('true');
    expect(modeGroup.querySelector('button[data-value="direct"]').getAttribute('aria-checked')).toBe('false');
    // 删除组默认同样是「提案」（回收站不能是默认值）。
    const deleteGroup = editor.querySelector('.ai-mode-row[data-mode="deleteMode"] .segmented.ai-seg');
    expect(deleteGroup.querySelector('button[data-value="proposal"]').getAttribute('aria-checked')).toBe('true');
    expect(deleteGroup.querySelector('button[data-value="trash"]').getAttribute('aria-checked')).toBe('false');
    // 时间窗默认值 = 7 / 90
    const [past, future] = editor.querySelectorAll('.ai-window__input');
    expect(past.value).toBe('7');
    expect(future.value).toBe('90');
    // 空名称不允许保存
    expect(editor.querySelector('.ai-editor__save').disabled).toBe(true);
  });

  it('写入模式 direct 需要二次确认；取消后回滚到 proposal', async () => {
    mocks.getAiSettings.mockResolvedValue({ ok: true, settings: { enabled: true, mcpPath: '/mcp' } });
    const dialog = open();
    await openAiTab(dialog);
    dialog.querySelector('#settings-page-ai .ai-new-cred').click();
    await tick();
    // 0.4.13 第 2 版：编辑器有「新建、修改」与「删除」两组，按 data-mode 定位；
    // 确认按钮文案也改成 M21 §2.2 的「改用直接通过」。
    // 0.4.13 第 2 版：没有任何 write 档时两组会被禁用（M21 §2.4），先给第一个日历开写档。
    dialog.querySelector('.ai-editor .ai-matrix__row .segmented button[data-value="write"]').click();
    await tick();
    const modeGroup = () => dialog.querySelector('.ai-editor .ai-mode-row[data-mode="writeMode"] .segmented.ai-seg');
    modeGroup().querySelector('button[data-value="direct"]').click();
    await tick();
    const confirm = document.querySelector('.settings-confirm');
    expect(confirm).not.toBe(null);
    expect(confirm.getAttribute('role')).toBe('alertdialog');
    // 危险动作默认焦点在「取消」（规范 §6）
    expect(document.activeElement.textContent.trim()).toBe('取消');
    // 取消 → 视觉回滚
    document.activeElement.click();
    await tick();
    expect(modeGroup().querySelector('button[data-value="proposal"]').getAttribute('aria-checked')).toBe('true');
    expect(modeGroup().querySelector('button[data-value="direct"]').getAttribute('aria-checked')).toBe('false');
    // 再来一次并确认 → direct 生效，并出现「立即生效」警示
    modeGroup().querySelector('button[data-value="direct"]').click();
    await tick();
    const ok = [...document.querySelectorAll('.settings-confirm .btn')].find((b) => b.textContent.trim() === '改用直接通过');
    ok.click();
    await tick();
    expect(modeGroup().querySelector('button[data-value="direct"]').getAttribute('aria-checked')).toBe('true');
    expect(dialog.querySelector('.ai-editor .ai-mode-row[data-mode="writeMode"] .ai-danger-hint')).not.toBe(null);
  });

  it('新建成功后明文令牌只出现在一次性面板里，关闭后列表与编辑器都不回显', async () => {
    mocks.getAiSettings.mockResolvedValue({ ok: true, settings: { enabled: true, mcpPath: '/mcp' } });
    const dialog = open();
    await openAiTab(dialog);
    dialog.querySelector('#settings-page-ai .ai-new-cred').click();
    await tick();
    const editor = dialog.querySelector('.ai-editor');
    const name = editor.querySelector('.ai-editor__name');
    name.value = 'Claude';
    name.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    expect(editor.querySelector('.ai-editor__save').disabled).toBe(false);
    editor.querySelector('.ai-editor__save').click();
    await tick();

    // 提交体：默认值原样带上，矩阵是全 hidden
    expect(mocks.createAiCredential).toHaveBeenCalledTimes(1);
    const payload = mocks.createAiCredential.mock.calls[0][0];
    expect(payload.label).toBe('Claude');
    expect(payload.grants).toEqual({ default: 'hidden', work: 'hidden' });
    expect(payload.writeMode).toBe('proposal');
    expect(payload.timeWindow).toEqual({ pastDays: 7, futureDays: 90 });
    expect(payload.fieldMask).toEqual({ location: true, description: false, attendees: false });

    // 一次性面板：明文在输入框里，aria-live 宣告
    const panel = dialog.querySelector('.ai-token');
    expect(panel).not.toBe(null);
    expect(panel.getAttribute('aria-live')).toBe('polite');
    expect(dialog.querySelector('.ai-token__value').value).toBe(TOKEN);
    expect(dialog.querySelector('.ai-editor')).toBe(null);

    // 关闭面板 → 列表里只有名称/摘要，没有明文
    dialog.querySelector('.ai-token__ack').click();
    await tick();
    expect(dialog.querySelector('.ai-token')).toBe(null);
    const page = dialog.querySelector('#settings-page-ai');
    expect(page.textContent).toContain('Claude');
    expect(page.innerHTML).not.toContain(TOKEN);
    expect(dialog.querySelector('input.ai-token__value')).toBe(null);
  });

  it('0.4.23 PIN：掩码 4 位数字、提示不要告诉 AI；有值才进提交体', async () => {
    mocks.getAiSettings.mockResolvedValue({ ok: true, settings: { enabled: true, mcpPath: '/mcp' } });
    const dialog = open();
    await openAiTab(dialog);
    dialog.querySelector('#settings-page-ai .ai-new-cred').click();
    await tick();
    const editor = dialog.querySelector('.ai-editor');
    await enableAgentApproval(editor);
    const input = editor.querySelector('.ai-pin .ai-pin__input');
    expect(input).not.toBe(null);
    expect(input.type).toBe('password');
    expect(input.getAttribute('inputmode')).toBe('numeric');
    expect(input.getAttribute('maxlength')).toBe('4');
    expect(editor.querySelector('.ai-pin').textContent).toContain('不要告诉 AI 助手');

    const name = editor.querySelector('.ai-editor__name');
    name.value = 'Claude';
    name.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();

    // 只保留数字，且最多 4 位
    input.value = 'a1b2c3d4e5';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    expect(input.value).toBe('1234');

    editor.querySelector('.ai-editor__save').click();
    await tick();
    const payload = mocks.createAiCredential.mock.calls[0][0];
    expect(payload.pin).toBe('1234');
  });

  it('0.4.23 PIN：不足 4 位不提交，编辑器给错误文案', async () => {
    mocks.getAiSettings.mockResolvedValue({ ok: true, settings: { enabled: true, mcpPath: '/mcp' } });
    const dialog = open();
    await openAiTab(dialog);
    dialog.querySelector('#settings-page-ai .ai-new-cred').click();
    await tick();
    const editor = dialog.querySelector('.ai-editor');
    await enableAgentApproval(editor);
    const name = editor.querySelector('.ai-editor__name');
    name.value = 'Claude';
    name.dispatchEvent(new Event('input', { bubbles: true }));
    const input = editor.querySelector('.ai-pin .ai-pin__input');
    input.value = '12';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    editor.querySelector('.ai-editor__save').click();
    await tick();
    expect(mocks.createAiCredential).not.toHaveBeenCalled();
    expect(dialog.querySelector('.ai-editor__error').textContent).toContain('PIN 必须是 4 位数字');
  });

  it('0.4.23 PIN：已设置时不回显、只靠占位与「清除」表达，清除要二次确认（0.4.24 S17 去掉重复「已设置」）', async () => {
    mocks.getAiSettings.mockResolvedValue({ ok: true, settings: { enabled: true, mcpPath: '/mcp' } });
    mocks.listAiCredentials.mockResolvedValue({
      ok: true,
      credentials: [credential({ agentApproval: true, pinSet: true })],
    });
    mocks.updateAiCredential.mockResolvedValue({ ok: true, credential: credential({ pinSet: false }) });
    const dialog = open();
    await openAiTab(dialog);
    dialog.querySelector('.ai-cred-row .ai-cred-edit').click();
    await tick();
    const editor = dialog.querySelector('.ai-editor');
    await enableAgentApproval(editor);
    const input = editor.querySelector('.ai-pin .ai-pin__input');
    expect(input.value).toBe('');
    expect(input.placeholder).toContain('已设置');
    const state = editor.querySelector('.ai-pin__state');
    // 0.4.24 S17：占位已写「已设置（留空不改）」，状态字不再重复「已设置」。
    //   旧断言（0.4.23）：expect(state.textContent).toBe('已设置')；
    //   改动原因：用户真机截图指出同一行出现两处「已设置」，S17 要求去掉该分支，
    //   已设置且未点清除时状态元素保持空并 hidden，只保留占位与右侧「清除」。
    expect(state.textContent).toBe('');
    expect(state.hidden).toBe(true);
    const clearBtn = editor.querySelector('.ai-pin__clear');
    expect(clearBtn.hidden).toBe(false);

    clearBtn.click();
    await tick();
    const confirm = document.querySelector('.settings-confirm');
    expect(confirm).not.toBe(null);
    expect(confirm.textContent).toContain('任何拿到审批链接的人都能直接批准');
    const okBtn = [...confirm.querySelectorAll('.btn')].find((b) => b.textContent.trim() === '清除');
    okBtn.click();
    await tick();
    expect(editor.querySelector('.ai-pin__state').textContent).toBe('保存后清除');
    expect(editor.querySelector('.ai-pin__clear').hidden).toBe(true);

    editor.querySelector('.ai-editor__save').click();
    await tick();
    expect(mocks.updateAiCredential).toHaveBeenCalledTimes(1);
    const payload = mocks.updateAiCredential.mock.calls[0][1];
    expect(payload.clearPin).toBe(true);
    expect('pin' in payload).toBe(false);
  });

  /* 0.4.24（M4-0.4.24 §S14/S15）：用户真机截图反馈「清除 / 重置令牌」折到输入框下一行。
     前端 DOM 测试环境没有真实布局，所以这里锁两件事：
       1. 结构——行容器带 `ai-row--inline`，按钮在控件容器最后一个（=最右），不再独占一行；
       2. 规则——容器与控件行 `flex-wrap: nowrap`、输入可压缩、按钮不压缩靠右且 ≥44px。
     真实几何（320/375/430 的同行、按钮 44、占位宽度）由无头浏览器实测，
     数字写进 `design/impeccable-0.4.24-结论.md` 与 `code/M5-0.4.24-凭据行单行-记录.md`。 */
  it('0.4.24 S14/S15：PIN 与令牌行固定单行（结构顺序 + 不换行规则）', async () => {
    mocks.getAiSettings.mockResolvedValue({ ok: true, settings: { enabled: true, mcpPath: '/mcp' } });
    mocks.listAiCredentials.mockResolvedValue({
      ok: true,
      credentials: [credential({ agentApproval: true, pinSet: true, tokenHint: 'fncal_ai_ab' })],
    });
    const dialog = open();
    await openAiTab(dialog);
    dialog.querySelector('.ai-cred-row .ai-cred-edit').click();
    await tick();
    const editor = dialog.querySelector('.ai-editor');
    await enableAgentApproval(editor);

    const pinRow = editor.querySelector('.ai-pin .settings__row');
    expect(pinRow.classList.contains('ai-row--inline')).toBe(true);
    expect([...pinRow.children].map((n) => n.classList[0])).toEqual(['settings__label', 'settings__control']);
    const pinCtl = pinRow.querySelector('.settings__control');
    // 顺序即视觉顺序：输入 → 状态字 → 「清除」放最后（靠右），所以按钮不会掉到下一行。
    expect([...pinCtl.children].map((n) => n.classList[0])).toEqual(['input', 'ai-pin__state', 'btn']);
    expect(pinCtl.lastElementChild.classList.contains('ai-pin__clear')).toBe(true);
    // S17：已设置、无草稿时状态字为空并隐藏（占位已写「已设置（留空不改）」，不再重复）。
    expect(pinCtl.querySelector('.ai-pin__state').hidden).toBe(true);

    const tokenRow = editor.querySelector('.ai-token__row');
    expect(tokenRow.classList.contains('ai-row--inline')).toBe(true);
    const tokenCtl = tokenRow.querySelector('.settings__control');
    expect([...tokenCtl.children].map((n) => n.classList[0])).toEqual(['ai-token__mask', 'btn']);
    expect(tokenCtl.lastElementChild.classList.contains('ai-token__reset')).toBe(true);

    const css = readSrc('../src/styles/calendar.css');
    const rule = (selector) => {
      const at = css.indexOf(selector + ' {');
      expect(at).toBeGreaterThan(0);
      return css.slice(at, css.indexOf('}', at) + 1);
    };
    const row = rule('.ai-editor .settings__row.ai-row--inline');
    expect(row).toContain('display: flex');
    expect(row).toContain('flex-wrap: nowrap');
    expect(row).toContain('align-items: center');
    const ctl = rule('.ai-editor .ai-row--inline > .settings__control');
    expect(ctl).toContain('flex-direction: row');
    expect(ctl).toContain('flex-wrap: nowrap');
    expect(ctl).toContain('min-width: 0');
    const pinInputRule = rule('.ai-editor .ai-row--inline .ai-pin__input');
    expect(pinInputRule).toContain('flex: 1 1 auto');
    expect(pinInputRule).toContain('min-width: 0');
    const btnAt = css.indexOf('.ai-editor .ai-row--inline .ai-pin__clear');
    expect(btnAt).toBeGreaterThan(0);
    const btnRule = css.slice(btnAt, css.indexOf('}', btnAt) + 1);
    expect(btnRule).toContain('flex: 0 0 auto');
    expect(btnRule).toContain('margin-left: auto');
    expect(btnRule).toContain('min-height: 44px');
    // ≤520：标签可独占一行，控件行仍是 row（否则又出现「按钮折到输入下面」）
    const narrow = css.match(/@media \(max-width: 520px\) \{\s*\.ai-editor \.settings__row\.ai-row--inline \{([^}]*)\}/);
    expect(narrow).not.toBe(null);
    expect(narrow[1]).toContain('flex-direction: column');
    expect(narrow[1]).not.toContain('.settings__control');
    // S15：占位态去掉 0.3em 字距，375 才能完整显示「已设置（留空不改）」
    const placeholderRule = rule('.ai-pin__input:placeholder-shown');
    expect(placeholderRule).toContain('letter-spacing: 0');
    expect(editor.querySelector('.ai-pin .ai-pin__input').placeholder).toContain('已设置（留空不改）');
  });

  it('0.4.23 PIN：未设置的凭据不显示「清除」，输入新 PIN 时提交 pin', async () => {
    mocks.getAiSettings.mockResolvedValue({ ok: true, settings: { enabled: true, mcpPath: '/mcp' } });
    mocks.listAiCredentials.mockResolvedValue({ ok: true, credentials: [credential({ agentApproval: true })] });
    const dialog = open();
    await openAiTab(dialog);
    dialog.querySelector('.ai-cred-row .ai-cred-edit').click();
    await tick();
    const editor = dialog.querySelector('.ai-editor');
    expect(editor.querySelector('.ai-pin__clear').hidden).toBe(true);
    expect(editor.querySelector('.ai-pin__state').hidden).toBe(true);
    const input = editor.querySelector('.ai-pin .ai-pin__input');
    input.value = '9753';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    editor.querySelector('.ai-editor__save').click();
    await tick();
    const payload = mocks.updateAiCredential.mock.calls[0][1];
    expect(payload.pin).toBe('9753');
    expect('clearPin' in payload).toBe(false);
  });

  it('0.4.23 S13：两档都不是提案时隐藏代办批准与 PIN，保存归一化为关闭并清 PIN', async () => {
    mocks.getAiSettings.mockResolvedValue({ ok: true, settings: { enabled: true, mcpPath: '/mcp' } });
    mocks.listAiCredentials.mockResolvedValue({
      ok: true,
      credentials: [credential({ writeMode: 'direct', deleteMode: 'trash' })],
    });
    mocks.updateAiCredential.mockResolvedValue({
      ok: true,
      credential: credential({ writeMode: 'direct', deleteMode: 'trash' }),
    });
    const dialog = open();
    await openAiTab(dialog);
    dialog.querySelector('.ai-cred-row .ai-cred-edit').click();
    await tick();
    const editor = dialog.querySelector('.ai-editor');
    expect(editor.querySelector('.ai-approval__switch').closest('.ai-block').hidden).toBe(true);
    expect(editor.querySelector('.ai-pin').hidden).toBe(true);

    // 0.6.5 起：未改动时保存灰显（canSave 要求 editorDirty），先改名称造一处改动；
    // 归一化（agentApproval=false / clearPin=true）断言不变。
    const name = editor.querySelector('.ai-editor__name');
    name.value = `${name.value} `;
    name.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();

    editor.querySelector('.ai-editor__save').click();
    await tick();
    const payload = mocks.updateAiCredential.mock.calls[0][1];
    expect(payload.agentApproval).toBe(false);
    expect(payload.clearPin).toBe(true);
    expect('pin' in payload).toBe(false);
  });

  it('0.4.23 S13：切回提案模式后开关出现且默认关闭，打开后显示 PIN 区块', async () => {
    mocks.getAiSettings.mockResolvedValue({ ok: true, settings: { enabled: true, mcpPath: '/mcp' } });
    mocks.listAiCredentials.mockResolvedValue({
      ok: true,
      credentials: [credential({ writeMode: 'direct', deleteMode: 'trash' })],
    });
    const dialog = open();
    await openAiTab(dialog);
    dialog.querySelector('.ai-cred-row .ai-cred-edit').click();
    await tick();
    const editor = dialog.querySelector('.ai-editor');
    expect(editor.querySelector('.ai-approval__switch').closest('.ai-block').hidden).toBe(true);

    editor.querySelector('[role="radio"][data-value="proposal"]').click();
    await tick();
    const approvalBlock = editor.querySelector('.ai-approval__switch').closest('.ai-block');
    expect(approvalBlock.hidden).toBe(false);
    const box = editor.querySelector('.ai-approval__switch input[type="checkbox"]');
    expect(box.checked).toBe(false);
    expect(editor.querySelector('.ai-pin').hidden).toBe(true);

    await enableAgentApproval(editor);
    expect(box.checked).toBe(true);
    expect(editor.querySelector('.ai-pin').hidden).toBe(false);
    expect(editor.querySelector('.ai-pin .settings__label').textContent).toBe('审批 PIN（可选）');
  });

  it('0.4.23 S12：凭据编辑器区块顺序与底部操作条', async () => {
    mocks.getAiSettings.mockResolvedValue({ ok: true, settings: { enabled: true, mcpPath: '/mcp' } });
    const dialog = open();
    await openAiTab(dialog);
    dialog.querySelector('#settings-page-ai .ai-new-cred').click();
    await tick();
    const editor = dialog.querySelector('.ai-editor');
    const titles = [...editor.querySelectorAll('.ai-block__title')].map((node) => node.textContent.trim());
    // 0.7.11（M6 §2.4）：标签权限是独立块，插在「操作方式」之后、「对话内代办批准」之前。
    // 1.0.19 阶段 6：共享邀请权限是独立块，插在「对话内代办批准」之后、「令牌」之前。
    expect(titles).toEqual([
      '名称',
      '日历授权',
      '可读时间窗',
      '字段开关',
      '操作方式',
      '标签权限',
      '对话内代办批准',
      '共享邀请权限',
      '令牌',
      '删除凭据',
    ]);
    expect(editor.querySelector('.ai-editor__footer .ai-editor__save')).not.toBe(null);
    expect(editor.querySelector('.ai-editor__footer .ai-editor__cancel')).not.toBe(null);
  });

  it('凭据列表：旧版已吊销的记录显示「已失效」、不能改权限，但可以删除', async () => {
    mocks.getAiSettings.mockResolvedValue({ ok: true, settings: { enabled: true, mcpPath: '/mcp' } });
    mocks.listAiCredentials.mockResolvedValue({
      ok: true,
      credentials: [
        credential({ id: 'cred-2', label: '已作废的', revokedAt: '2026-10-20T00:00:00.000Z' }),
      ],
    });
    const dialog = open();
    await openAiTab(dialog);
    const row = dialog.querySelector('.ai-cred-row');
    expect(row).not.toBe(null);
    // 0.3.3（用户）：「令牌吊销就直接删除」→ 旧记录文案改「已失效」，并且仍可一键删掉。
    expect(row.querySelector('.ai-cred-row__revoked').textContent.trim()).toBe('已失效');
    expect(row.querySelector('.ai-cred-edit')).toBe(null);
    expect(row.querySelector('.ai-cred-delete')).not.toBe(null);
  });

  it('提案队列（0.4.8 起共享面板）：过期提案不再渲染；冲突态给「刷新重试」', async () => {
    // 0.4.8（规范 M18 §3）：渲染从设置页抽到 proposals-panel.js，设置页第三块只剩
    // 一句指向说明。这里直接构造共享面板验渲染语义，铃铛侧另见 ui-048。
    // 0.4.12：过期提案在渲染前就被过滤（另有 ui-051 专项），所以这里只剩未过期那张。
    const { createProposalsPanel } = await import('../src/js/proposals-panel.js');
    const expired = {
      id: 'p-old',
      credentialId: 'cred-1',
      action: 'update',
      calendarId: 'default',
      uid: 'e-old',
      status: 'pending',
      createdAt: '2026-10-01T00:00:00.000Z',
      expiresAt: '2026-10-02T00:00:00.000Z',
      before: { etag: 'sha256:a', ics: 'BEGIN:VCALENDAR' },
      after: { etag: null, ics: 'BEGIN:VCALENDAR' },
    };
    mocks.listAiProposals.mockResolvedValue({
      ok: true,
      proposals: [expired, { ...expired, id: 'p-new', uid: 'e-new', expiresAt: new Date(Date.now() + 3600e3).toISOString() }],
    });
    const panel = createProposalsPanel({ store: makeStore() });
    document.body.append(panel.node);
    await panel.load();
    const cards = [...panel.node.querySelectorAll('.ai-proposal')];
    expect(cards).toHaveLength(1);
    expect(cards[0].getAttribute('data-proposal-id')).toBe('p-new');
    expect(panel.node.textContent.includes('已过期')).toBe(false);
    // 冲突态由 409 触发：接受后标冲突并提供刷新重试
    mocks.acceptAiProposal.mockRejectedValueOnce(Object.assign(new Error('conflict'), { status: 409, code: 'conflict' }));
    cards[0].querySelector('.ai-proposal__accept').click();
    await tick();
    // 409 后整列会重绘，重新按 data-proposal-id 取卡片（旧引用已脱离文档）
    const conflictCard = panel.node.querySelector('.ai-proposal[data-proposal-id="p-new"]');
    expect(conflictCard).not.toBe(null);
    expect(conflictCard.querySelector('.ai-proposal__state--conflict').textContent).toContain('已被其他修改覆盖');
    expect(conflictCard.querySelector('.ai-proposal__refresh')).not.toBe(null);
    // 冲突卡不允许再点接受（要点「刷新重试」重新取数据）
    expect(conflictCard.querySelector('.ai-proposal__accept')).toBe(null);
    panel.destroy();
  });

  it('i18n：中文文案与键名照规范 §7，新增键一个不缺', () => {
    // 页签名
    expect(DEFAULT_LOCALE_TEXT('settings.tab.ai')).toBe('AI');
    expect(DEFAULT_LOCALE_TEXT('settings.tab.account')).toBe('CalDAV');
    expect(DEFAULT_LOCALE_TEXT('settings.ai.title')).toBe('AI 接入');
    expect(DEFAULT_LOCALE_TEXT('settings.ai.token.title')).toBe('令牌只显示这一次');
    // 0.4.13 第 2 版：旧键 `settings.ai.writeMode.hint`（「删除操作无论哪档都以提案形式确认」）
    // 已不成立，按 M21 §8 删掉；改成两组各自的中文说明与组名。
    expect(hasKey('settings.ai.writeMode.hint')).toBe(false);
    expect(DEFAULT_LOCALE_TEXT('settings.ai.operation')).toBe('操作方式');
    expect(DEFAULT_LOCALE_TEXT('settings.ai.writeMode.group')).toBe('新建、修改');
    expect(DEFAULT_LOCALE_TEXT('settings.ai.deleteMode.group')).toBe('删除');
    const keys = readSrc('../src/js/ai-settings.js').match(/t\('(settings\.ai\.[^']+)'/g) || [];
    const used = [...new Set(keys.map((m) => m.slice(3, -1)))];
    expect(used.length).toBeGreaterThan(50);
    expect(missingKeys(used)).toEqual([]);
    // 不允许留着孤儿文案：页签 3 的旧文案已改短
    expect(hasKey('settings.ai.editor.name')).toBe(true);
  });

  it('窄屏：五个页签单行等分、不横滚；≤400px 才把内边距收到 6px', () => {
    const css = readSrc('../src/styles/calendar.css');
    // 0.9.23（R11，用户）：撤回 0.9.1 的「不换行 + 横向滚动」，回到等分：
    // 页签条与内容同宽、每格 flex:1 1 0，窄档靠收 padding/字号兜底。
    const start = css.indexOf('/* 0.2.3 B2：窄屏页签触控命中 >=44px');
    expect(start).toBeGreaterThan(0);
    const block = css.slice(start, start + 1200);
    expect(block).toContain('flex-wrap: nowrap');
    expect(block).not.toContain('overflow-x: auto');
    expect(block).toContain('flex: 1 1 0');
    // 选中项滚进可视区由 selectTab 做（scrollIntoView）；不横滚后该调用无副作用。
    const js = readSrc('../src/js/account-dialog.js');
    expect(js).toContain('scrollIntoView');
    // ≤400px 的内边距兜底仍在（等分时省一点宽度）
    const fallback = css.slice(css.lastIndexOf('@media (max-width: 400px)'));
    expect(fallback).toContain('.settings__tabs button');
    expect(fallback).toContain('padding-inline: 6px');
  });

  it('样式：AI 页只用既有 tokens，栅格一律 minmax(0,1fr)，没有新增颜色/字体档', () => {
    const css = readSrc('../src/styles/calendar.css');
    const block = css.slice(css.indexOf('0.3.0（P4）：设置 → 「AI」页签'));
    expect(block.length).toBeGreaterThan(2000);
    // 不新增颜色档与字体档（规范 §8）
    expect(block).not.toMatch(/--[a-z-]*(color|font)[a-z-]*\s*:/);
    // 不写字面十六进制色
    expect(block).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    // 栅格不写裸 1fr（一律 minmax(0,1fr)，否则窄屏会被长内容撑破）
    const grids = block.match(/grid-template-columns:[^;]+;/g) || [];
    expect(grids.length).toBeGreaterThan(0);
    for (const line of grids) {
      expect(line.replace(/\s+/g, ' ').trim()).not.toMatch(/^grid-template-columns: 1fr( |;)/);
      expect(line).toContain('minmax(0, 1fr)');
    }
    // 触控目标：矩阵行与凭据行不矮于 36px（触屏另有 ≥44 的既有规则）
    expect(block).toContain('min-height: 36px');
  });
});

// 直接读 zh-CN 词典，避免受 DefaultLocale 之外的 locale 影响
import zhCN from '../src/i18n/zh-CN.js';
function DEFAULT_LOCALE_TEXT(key) {
  return zhCN[key];
}

describe('0.3.0 P4 · AI 页纯函数口径', () => {
  it('mcpAddress：由当前 origin 拼出 /mcp，保留输入协议、不吃尾斜杠', () => {
    // 0.9.9（P3）：内网实例只讲明文 HTTP，照抄 https 会 TLS 握手失败。
    expect(mcpAddress('http://192.0.2.9:5280')).toBe('http://192.0.2.9:5280/mcp');
    expect(mcpAddress('http://192.0.2.9:5280/')).toBe('http://192.0.2.9:5280/mcp');
    expect(mcpAddress('https://fncal.example')).toBe('https://fncal.example/mcp');
    expect(mcpAddress('https://fncal.example:5280/')).toBe('https://fncal.example:5280/mcp');
    // 无协议默认 https；含路径的 origin 只取 host 与端口。
    expect(mcpAddress('//fncal.example')).toBe('https://fncal.example/mcp');
    expect(mcpAddress('http://192.0.2.9:5280/caldav/')).toBe('http://192.0.2.9:5280/mcp');
    // 拿不到 origin（SSR / 测试环境）时给可读占位，不能拼出半截地址
    expect(mcpAddress('')).toBe('https://<NAS 地址>:<端口>/mcp');
    expect(mcpAddress(undefined)).toBe('https://<NAS 地址>:<端口>/mcp');
  });

  it('mcpPlaceholderUrl：占位协议跟随页面协议，拿不到时默认 https', () => {
    const original = globalThis.location;
    try {
      vi.stubGlobal('location', { ...original, protocol: 'http:', origin: 'http://192.0.2.9:5280' });
      expect(placeholderScheme()).toBe('http');
      expect(mcpPlaceholderUrl()).toBe('http://<你的地址>/mcp');
      vi.stubGlobal('location', { ...original, protocol: 'https:', origin: 'https://fncal.example' });
      expect(placeholderScheme()).toBe('https');
      expect(mcpPlaceholderUrl()).toBe('https://<你的地址>/mcp');
      vi.stubGlobal('location', undefined);
      expect(placeholderScheme()).toBe('https');
      expect(mcpPlaceholderUrl()).toBe('https://<你的地址>/mcp');
    } finally {
      vi.unstubAllGlobals();
    }
    // 占位符只能有一个来源：源码里不再各自硬编码 https://<你的地址>/mcp。
    const src = readFileSync(`${process.cwd()}/src/js/ai-settings.js`, 'utf8');
    expect(src.match(/<你的地址>/g)).toHaveLength(1);
    expect(src).toContain('mcpConfigJson(mcpPlaceholderUrl())');
    expect(src.match(/mcpPlaceholderUrl\(\)/g).length).toBeGreaterThanOrEqual(3);
  });

  it('三档文案与摘要：只数真实档位，不把 hidden 算进只读', () => {
    expect(PERM_LEVELS).toEqual(['hidden', 'read', 'write']);
    expect(permLabel('hidden')).toBe('不可见');
    expect(permLabel('read')).toBe('只读');
    expect(permLabel('write')).toBe('读写');
    expect(credentialSummary({ grantSummary: { read: 2, write: 1, hidden: 3 } })).toContain('2 个只读');
    expect(credentialSummary({ grantSummary: { read: 2, write: 1, hidden: 3 } })).toContain('1 个读写');
  });

  it('relativeUsedAt：从未使用 / 刚刚 / 分钟 / 小时 / 天', () => {
    const now = Date.parse('2026-10-29T12:00:00.000Z');
    expect(relativeUsedAt(null, now)).toBe('从未使用');
    expect(relativeUsedAt(new Date(now - 20e3).toISOString(), now)).toBe('刚刚使用');
    expect(relativeUsedAt(new Date(now - 5 * 60e3).toISOString(), now)).toBe('5 分钟前');
    expect(relativeUsedAt(new Date(now - 3 * 3600e3).toISOString(), now)).toBe('3 小时前');
    expect(relativeUsedAt(new Date(now - 2 * 86400e3).toISOString(), now)).toBe('2 天前');
  });

  it('提案过期在读取时算：到点即过期，缺 expiresAt 也按过期处理', () => {
    const now = Date.parse('2026-10-29T12:00:00.000Z');
    expect(proposalIsExpired({ expiresAt: new Date(now + 1000).toISOString() }, now)).toBe(false);
    expect(proposalIsExpired({ expiresAt: new Date(now - 1000).toISOString() }, now)).toBe(true);
    expect(proposalIsExpired({}, now)).toBe(true);
    expect(proposalHoursLeft({ expiresAt: new Date(now + 2 * 3600e3).toISOString() }, now)).toBe(2);
  });

  it('提案前后对比：删除不显示「后」，新建不显示「前」，标题取 after', () => {
    // 后端用户侧只暴露 before.etag 与 after.{title,summary}，所以「前」只能给事件 uid。
    const diff = proposalDiff({
      action: 'update',
      uid: 'evt-1',
      before: { etag: 'sha256:a', ics: 'BEGIN:VCALENDAR' },
      after: { etag: null, title: '新标题' },
    });
    expect(diff).toMatchObject({ action: 'update', before: 'evt-1', after: '新标题', deleteOnly: false });
    expect(proposalDiff({ action: 'delete', uid: 'evt-2', before: { etag: 'sha256:a' }, after: null })).toMatchObject({
      action: 'delete',
      before: 'evt-2',
      after: '',
      deleteOnly: true,
    });
    expect(proposalDiff({ action: 'create', uid: 'evt-3', before: null, after: { summary: '新的' } })).toMatchObject({
      action: 'create',
      before: '',
      after: '新的',
      deleteOnly: false,
    });
  });

  it('0.3.6 提案标题：新建取新标题、修改显示「原标题 → 新标题」、删除取被删标题', () => {
    // update：两个快照都带 title（后端 0.3.6 起落库就带，旧提案由 ICS 兜底解析）
    const update = proposalDiff({
      action: 'update',
      uid: 'evt-9',
      before: { etag: 'sha256:a', title: '原标题' },
      after: { etag: null, title: '新标题' },
    });
    expect(update).toMatchObject({ action: 'update', before: '原标题', after: '新标题', title: '新标题' });
    // delete：只有「前」，标题取被删事件
    const removed = proposalDiff({
      action: 'delete',
      uid: 'evt-10',
      before: { etag: 'sha256:b', title: '要删的事件' },
      after: null,
    });
    expect(removed).toMatchObject({ action: 'delete', before: '要删的事件', after: '', title: '要删的事件' });
    // create：只有「后」，标题取新事件
    const created = proposalDiff({
      action: 'create',
      uid: 'evt-11',
      before: null,
      after: { etag: null, title: '新建的会' },
    });
    expect(created).toMatchObject({ action: 'create', before: '', after: '新建的会', title: '新建的会' });
    // 一个标题都没有（旧提案解析失败）才退到 uid —— 也不会是空行
    expect(proposalDiff({ action: 'update', uid: 'evt-12', before: { etag: 'x' }, after: { etag: null } }).title).toBe('evt-12');
  });

  it('排序与天数夹取：正常 → 冲突 → 过期（过期沉底），天数按上下限夹住', () => {    const now = Date.parse('2026-10-29T12:00:00.000Z');
    const list = [
      { id: 'a', expiresAt: new Date(now - 1000).toISOString() },
      { id: 'b', expiresAt: new Date(now + 1000).toISOString() },
      { id: 'c', expiresAt: new Date(now + 5000).toISOString() },
    ];
    expect(sortProposals(list, new Set(['c']), now).map((p) => p.id)).toEqual(['b', 'c', 'a']);
    // 0.3.3（用户）：「过去日期和未来日期可以无限制」→ 上限取消，只剩下限 0。
    expect(clampDays('-5', PAST_DAYS_LIMITS, 7)).toBe(0);
    expect(clampDays('999', PAST_DAYS_LIMITS, 7)).toBe(999);
    expect(clampDays('abc', PAST_DAYS_LIMITS, 7)).toBe(7);
    expect(clampDays('0', FUTURE_DAYS_LIMITS, 90)).toBe(0);
    expect(clampDays('9999', FUTURE_DAYS_LIMITS, 90)).toBe(9999);
    expect(WRITE_MODES).toEqual(['proposal', 'direct']);
    expect(DEFAULT_TIME_WINDOW).toEqual({ pastDays: 7, futureDays: 90 });
    expect(DEFAULT_FIELD_MASK).toEqual({ location: true, description: false, attendees: false });
  });

  it('页面工厂可直接构造：两块都在、页内大标题已删，refresh() 只重拉服务与凭据', async () => {
    mocks.getAiSettings.mockResolvedValue({ ok: true, settings: { enabled: true, mcpPath: '/mcp' } });
    const built = createAiSettingsPage({ user: { role: 'admin' }, store: makeStore() });
    // 0.6.6（用户）：`.ai-page__title` 与页签重复，已删；第一块是「服务」。
    expect(built.page.querySelector('.ai-page__title')).toBe(null);
    expect(built.page.firstElementChild.classList.contains('settings__section--service')).toBe(true);
    expect(built.page.querySelectorAll('.settings__section')).toHaveLength(2);
    expect(built.page.querySelector('.settings__section--trash')).toBe(null);
    await built.refresh();
    expect(mocks.getAiSettings).toHaveBeenCalled();
    expect(mocks.listAiCredentials).toHaveBeenCalled();
    // 0.4.9（用户）：设置页不再有任何提案队列痕迹（0.4.8 的「指向说明」也已删）。
    // 列表只由铃铛浮层按 pending 打开时拉取。
    expect(mocks.listAiProposals).not.toHaveBeenCalled();
    expect(built.page.querySelector('.settings__section--proposals')).toBe(null);
    expect(built.page.textContent).not.toContain('提案队列');
    expect(built.page.textContent).not.toContain('顶栏铃铛');
    document.body.replaceChildren();
  });
});
