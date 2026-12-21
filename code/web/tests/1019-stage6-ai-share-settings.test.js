/**
 * 1.0.19 阶段 6：AI 凭据「共享邀请权限」块。
 * 锁这些事实：
 *   1. 凭据编辑器有独立「共享邀请权限」块，含两行：shareInviteMode（默认提案）与
 *      shareInviteOutbound（默认关闭），后者为独立开关。
 *   2. 切「直接通过」弹确认；取消回滚且不发请求；确认后保存 payload 带 direct。
 *   3. 打开「AI 主动共享」后保存 payload 带 shareInviteOutbound=true，重新拉取仍保留。
 *   4. AI 接入关闭时两行禁用。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getAiSettings: vi.fn(),
  updateAiSettings: vi.fn(),
  listAiCredentials: vi.fn(),
  createAiCredential: vi.fn(),
  updateAiCredential: vi.fn(),
  deleteAiCredential: vi.fn(),
  listAiTrash: vi.fn(),
  clearAiTrash: vi.fn(),
  restoreAiTrash: vi.fn(),
  listAiProposals: vi.fn(),
  acceptAiProposal: vi.fn(),
  rejectAiProposal: vi.fn(),
  batchAiProposals: vi.fn(),
  refreshAiBadge: vi.fn(),
  toast: vi.fn(),
}));

vi.mock('../src/js/api-client.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    getAiSettings: mocks.getAiSettings,
    updateAiSettings: mocks.updateAiSettings,
    listAiCredentials: mocks.listAiCredentials,
    createAiCredential: mocks.createAiCredential,
    updateAiCredential: mocks.updateAiCredential,
    deleteAiCredential: mocks.deleteAiCredential,
    listAiTrash: mocks.listAiTrash,
    clearAiTrash: mocks.clearAiTrash,
    restoreAiTrash: mocks.restoreAiTrash,
    listAiProposals: mocks.listAiProposals,
    acceptAiProposal: mocks.acceptAiProposal,
    rejectAiProposal: mocks.rejectAiProposal,
    batchAiProposals: mocks.batchAiProposals,
  };
});

vi.mock('../src/js/ai-badge.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, refreshAiBadge: mocks.refreshAiBadge };
});

vi.mock('../src/js/toast.js', () => ({ toast: mocks.toast }));

const { createAiSettingsPage } = await import('../src/js/ai-settings.js');
const { t } = await import('../src/i18n/index.js');

const NOW = Date.parse('2026-11-10T12:00:00Z');

const store = {
  getSettings: () => ({}),
  saveSettings: async () => ({}),
  getCalendars: () => [
    { id: 'default', displayName: '我的日历', color: '#3272d9' },
  ],
  getCalendar: (id) => store.getCalendars().find((item) => item.id === id) || null,
  isCalendarVisible: () => true,
  updateCalendar: vi.fn(async () => ({ ok: true })),
  refreshCalendars: async () => store.getCalendars(),
};

function credential(overrides = {}) {
  return {
    id: 'cred-1',
    label: 'test',
    grants: { default: 'write' },
    grantSummary: { read: 0, write: 1, hidden: 0 },
    timeWindow: { pastDays: 7, futureDays: 90 },
    fieldMask: { location: true, description: false, attendees: false },
    writeMode: 'proposal',
    deleteMode: 'proposal',
    tagWriteMode: 'proposal',
    tagDeleteMode: 'proposal',
    shareInviteMode: 'proposal',
    shareInviteOutbound: false,
    agentApproval: false,
    rateLimit: 60,
    createdAt: '2026-10-01T00:00:00.000Z',
    lastUsedAt: null,
    revokedAt: null,
    tokenHint: 'abcd',
    ...overrides,
  };
}

const flush = async () => {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

const dialog = () => document.querySelector('.settings-confirm');
const dialogBtns = () => [...(dialog()?.querySelectorAll('.modal__foot .btn') || [])];
const dialogText = () => dialog()?.textContent || '';

function settingsPayload(settings) {
  return { ok: true, settings: { enabled: true, mcpPath: '/mcp', trashRetentionDays: 7, ...settings } };
}

async function mountSettings({ settings = {}, credentials = [] } = {}) {
  const current = { enabled: true, mcpPath: '/mcp', trashRetentionDays: 7, ...settings };
  mocks.getAiSettings.mockImplementation(async () => settingsPayload(current));
  mocks.updateAiSettings.mockImplementation(async (patch) => {
    Object.assign(current, patch || {});
    return settingsPayload(current);
  });
  mocks.listAiCredentials.mockResolvedValue({ ok: true, credentials });
  mocks.listAiTrash.mockResolvedValue({ ok: true, items: [], count: 0, retentionDays: current.trashRetentionDays });
  const page = createAiSettingsPage({ user: { role: 'admin' }, store, now: () => NOW });
  document.body.append(page.page);
  await page.refresh();
  return { page, root: page.page };
}

const openEditor = async (root) => {
  root.querySelector('.ai-cred-edit').click();
  await flush();
};

const modeRow = (root, mode) => root.querySelector(`.ai-editor [data-mode="${mode}"]`);
const rowSegs = (row) => [...row.querySelectorAll('.ai-seg [role="radio"]')];
const checkedValue = (row) => {
  const segs = rowSegs(row);
  return segs.find((b) => b.getAttribute('aria-checked') === 'true')?.textContent.trim() || null;
};
const outboundInput = (root) => modeRow(root, 'shareInviteOutbound')?.querySelector('input[role="switch"]') || null;

beforeEach(() => {
  document.body.replaceChildren();
  Object.values(mocks).forEach((fn) => fn.mockClear());
  mocks.updateAiCredential.mockResolvedValue({ ok: true });
  mocks.listAiProposals.mockResolvedValue({ ok: true, proposals: [] });
});

afterEach(() => {
  document.body.replaceChildren();
});

describe('1.0.19 阶段 6 · 凭据编辑器的「共享邀请权限」块', () => {
  it('独立块含两行：A 默认提案，B 默认关闭', async () => {
    const { root } = await mountSettings({ credentials: [credential()] });
    await openEditor(root);
    const shareRow = modeRow(root, 'shareInviteMode');
    const outRow = modeRow(root, 'shareInviteOutbound');
    expect(shareRow).not.toBeNull();
    expect(outRow).not.toBeNull();
    expect(checkedValue(shareRow)).toBe(t('settings.ai.shareMode.proposal'));
    expect(outboundInput(root).checked).toBe(false);
    expect(shareRow.textContent).toContain(t('settings.ai.shareMode.hintProposal'));
    expect(outRow.parentElement.textContent).toContain(t('settings.ai.shareOutbound.hint'));
  });

  it('切「直接通过」弹确认；取消回滚且不发请求', async () => {
    const { root } = await mountSettings({ credentials: [credential()] });
    await openEditor(root);
    const row = modeRow(root, 'shareInviteMode');
    rowSegs(row)[1].click();
    await flush();
    expect(dialogText()).toContain(t('settings.ai.shareMode.confirmTitle'));
    dialogBtns()[0].click();
    await flush();
    expect(dialog()).toBeNull();
    expect(checkedValue(row)).toBe(t('settings.ai.shareMode.proposal'));
    expect(mocks.updateAiCredential).not.toHaveBeenCalled();
  });

  it('确认后保存 payload 带 shareInviteMode=direct；重新拉取后仍是直接通过', async () => {
    const { root, page } = await mountSettings({ credentials: [credential()] });
    await openEditor(root);
    const row = modeRow(root, 'shareInviteMode');
    rowSegs(row)[1].click();
    await flush();
    dialogBtns()[1].click();
    await flush();
    expect(checkedValue(row)).toBe(t('settings.ai.shareMode.direct'));
    expect(row.textContent).toContain(t('settings.ai.shareMode.directWarn'));

    root.querySelector('.ai-editor__save').click();
    await flush();
    const payload = mocks.updateAiCredential.mock.calls[0][1];
    expect(payload).toMatchObject({ shareInviteMode: 'direct', shareInviteOutbound: false });

    mocks.listAiCredentials.mockResolvedValue({
      ok: true,
      credentials: [credential({ shareInviteMode: 'direct' })],
    });
    await page.refresh();
    await openEditor(root);
    expect(checkedValue(modeRow(root, 'shareInviteMode'))).toBe(t('settings.ai.shareMode.direct'));
  });

  it('打开「AI 主动共享」后保存 payload 带 shareInviteOutbound=true，重新拉取仍打开', async () => {
    const { root, page } = await mountSettings({ credentials: [credential()] });
    await openEditor(root);
    const input = outboundInput(root);
    input.click();
    await flush();
    root.querySelector('.ai-editor__save').click();
    await flush();
    const payload = mocks.updateAiCredential.mock.calls[0][1];
    expect(payload).toMatchObject({ shareInviteMode: 'proposal', shareInviteOutbound: true });

    mocks.listAiCredentials.mockResolvedValue({
      ok: true,
      credentials: [credential({ shareInviteOutbound: true })],
    });
    await page.refresh();
    await openEditor(root);
    expect(outboundInput(root).checked).toBe(true);
  });

  it('AI 接入关闭：A 分段禁用、B 开关禁用', async () => {
    const { root } = await mountSettings({ settings: { enabled: false }, credentials: [credential()] });
    await openEditor(root);
    const row = modeRow(root, 'shareInviteMode');
    expect(row.classList.contains('ai-mode-row--disabled')).toBe(true);
    expect(rowSegs(row).every((b) => b.disabled)).toBe(true);
    expect(outboundInput(root).disabled).toBe(true);
  });
});
