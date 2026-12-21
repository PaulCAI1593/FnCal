/**
 * 1.0.19 阶段 4：前端界面。
 *  - 铃铛共享中心（交接请求 + 通知，G7/G8/G10/G11）
 *  - 退出共享（H6）、撤销/移除二次确认（C3）、整本日历转让请求
 *  - R2：参与人输入框的 Escape 不关编辑器
 *  - G14/H6：本地视图偏好（sharedView）读写
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { t } from '../src/i18n/index.js';
import { closeAllOpenMenus } from '../src/js/select-listbox.js';

const flush = () => new Promise((r) => setTimeout(r, 0));
const at = (month, day) => new Date(2026, month - 1, day, 9, 0, 0, 0).getTime();

afterEach(async () => {
  closeAllOpenMenus();
  document.body.replaceChildren();
  const center = await import('../src/js/share-center.js');
  center.__resetShareCenterForTest();
});

function openDropdown(scope) {
  const trigger = scope.querySelector('.select-listbox__trigger');
  trigger.click();
  const menu = document.getElementById(trigger.getAttribute('aria-controls'));
  return { trigger, menu };
}

function menuLabels(menu) {
  return [...menu.querySelectorAll('.select-listbox__option')].map((node) => node.textContent);
}

function selectValue(menu) {
  const selected = menu.querySelector('.select-listbox__option[aria-selected="true"]');
  return selected ? selected.dataset.value : '';
}

function closeMenu(trigger, menu) {
  const focused = menu.querySelector('.select-listbox__option[aria-selected="true"]') || trigger;
  focused.focus();
  focused.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  if (menu.hidden === false) trigger.click();
}

function makeStore(cal) {
  return {
    getCalendars: () => [cal],
    getCalendar: () => cal,
    getEvent: () => null,
    getTasks: () => [],
    getSettings: () => ({ categoryNames: {}, weekStartsOn: 1, defaultCalendarId: cal.id }),
    isCalendarVisible: () => true,
    isCalendarWritable: () => true,
    listShareUsers: async () => [],
    saveEvent: async (e) => e,
  };
}

describe('1.0.19 铃铛共享中心 · 通知文案与交接请求', () => {
  it('notificationText 按类型出中文文案；未知类型回落通用文案；事件删除可用标题', async () => {
    const { notificationText } = await import('../src/js/share-center.js');
    const name = '王小明';
    expect(notificationText({ type: 'invite_accepted', actorName: name, calendarName: '团队日历', role: 'read' }))
      .toContain(name);
    expect(notificationText({ type: 'calendar_deleted', actorName: name, calendarName: '项目排期' }))
      .toContain('项目排期');
    expect(notificationText({ type: 'event_deleted', actorId: 'u-1', objectTitle: '周会' }))
      .toContain('周会');
    expect(notificationText({ type: 'role_changed', actorName: name, calendarName: '团队日历', role: 'write' }))
      .toContain(t('share.role.write'));
    for (const type of [
      'invite_rejected', 'invite_revoked', 'member_left', 'share_removed',
      'member_account_deleted', 'share_owner_account_deleted',
      'transfer_accepted', 'transfer_declined', 'transfer_withdrawn',
    ]) {
      const text = notificationText({ type, actorName: name, calendarName: '团队日历', role: 'read' });
      expect(text).not.toBe(`notify.type.${type}`);
      expect(text).not.toContain('notify.type.');
    }
    expect(notificationText({ type: 'no_such_type' })).toBe(t('notify.type.unknown'));
    expect(notificationText(null)).toBe('');
  });

  it('refreshShareCenter 拉交接入站/出站与通知，失败项保留旧值；renderShareCenter 渲染并响应按钮', async () => {
    const center = await import('../src/js/share-center.js');
    const store = {
      getCalendars: () => [{ id: 'cal-1', displayName: '项目日历' }],
      getEvent: () => ({ id: 'ev-1', title: '周会会' }),
      listShareTransfers: vi.fn(async (role) => (role === 'receiver'
        ? { transfers: [{ id: 'tr-in', kind: 'calendar', calendarId: 'cal-7', fromUserId: 'u-a', toUserId: 'u-me', status: 'pending' }] }
        : { transfers: [{ id: 'tr-out', kind: 'event', uid: 'ev-9', calendarId: 'cal-1', toUserId: 'u-c', status: 'pending' }] })),
      listNotifications: vi.fn(async () => ({
        notifications: [
          { id: 'n-1', type: 'invite_accepted', actorName: '张敏', calendarName: '项目日历', role: 'write', read: false },
          { id: 'n-2', type: 'member_left', actorName: '李雷', calendarName: '项目日历', read: true },
        ],
        unread: 1,
      })),
      acceptShareTransfer: vi.fn(async () => ({ ok: true })),
      declineShareTransfer: vi.fn(async () => ({ ok: true })),
      withdrawShareTransfer: vi.fn(async () => ({ ok: true })),
      readNotifications: vi.fn(async () => ({ ok: true })),
    };
    center.setShareCenterStore(store);
    await center.refreshShareCenter();
    const state = center.getShareCenterState();
    expect(state.incoming.length).toBe(1);
    expect(state.sending.length).toBe(1);
    expect(state.unread).toBe(1);

    const host = document.createElement('div');
    center.renderShareCenter(host);
    expect(host.hidden).toBe(false);
    // 入站交接：同意 → acceptShareTransfer
    host.querySelector('.share-transfers__accept').click();
    await flush();
    expect(store.acceptShareTransfer).toHaveBeenCalledWith('tr-in');
    // 出站交接：撤回 → withdrawShareTransfer
    host.querySelector('.share-transfers__withdraw').click();
    await flush();
    expect(store.withdrawShareTransfer).toHaveBeenCalledWith('tr-out');
    // 通知：未读行有标记，已读行没有；单条与全部已读
    expect(host.querySelectorAll('.share-notify__row--unread').length).toBeGreaterThanOrEqual(1);
    host.querySelector('.share-notify__read').click();
    await flush();
    expect(store.readNotifications).toHaveBeenCalledWith(['n-1']);
    // 1.0.23：交接区与通知区都包在统一 section 里，三区可并存。
    expect(host.querySelectorAll('.share-center__section').length).toBe(3);
    expect(host.querySelector('.share-center__section--transfers')).toBeTruthy();
    expect(host.querySelector('.share-center__section--sending')).toBeTruthy();
    expect(host.querySelector('.share-center__section--notify')).toBeTruthy();
  });

  it('refreshShareCenter 接口失败按空处理，不抛异常', async () => {
    const center = await import('../src/js/share-center.js');
    center.setShareCenterStore({
      listShareTransfers: vi.fn(async () => { throw new Error('boom'); }),
      listNotifications: vi.fn(async () => { throw new Error('boom'); }),
    });
    await expect(center.refreshShareCenter()).resolves.toBeTruthy();
    expect(center.getShareCenterState().incoming).toEqual([]);
  });

  it('text-suggest 空候选时显示提示；通知读取用 store 桥接函数', async () => {
    const { createRestKv } = await import('../src/js/kv-rest.js');
    const kvRest = createRestKv({ request: async () => ({}) });
    for (const name of [
      'leaveCalendarShare', 'createCalendarShareTransfer', 'createEventShareTransfer',
      'listShareTransfers', 'acceptShareTransfer', 'declineShareTransfer', 'withdrawShareTransfer',
      'listNotifications', 'readNotifications',
    ]) {
      expect(typeof kvRest[name]).toBe('function');
    }
  });
});

describe('1.0.19 退出共享与二次确认', () => {
  it('成员在共享设置里能退出共享：先二次确认，再调 leaveCalendarShare', async () => {
    const { openShareDialog } = await import('../src/js/share-dialog.js');
    const store = {
      listCalendarShares: vi.fn(async () => ({ shares: [{ uid: 'u-me', role: 'write', displayName: '我' }], pending: [] })),
      listShareUsers: vi.fn(async () => []),
      listShareTransfers: vi.fn(async () => ({ transfers: [] })),
      leaveCalendarShare: vi.fn(async () => ({ ok: true, left: true })),
    };
    openShareDialog({
      calendar: { id: 'cal-1', displayName: '团队日历', shared: true, role: 'write' },
      store,
      user: { id: 'u-me', displayName: '我' },
    });
    await flush();
    await flush();
    const leave = document.querySelector('.share-dialog__leave');
    expect(leave).toBeTruthy();
    leave.click();
    await flush();
    const confirm = document.querySelector('.settings-confirm');
    expect(confirm).toBeTruthy();
    confirm.querySelector('.btn--danger').click();
    await flush();
    await flush();
    expect(store.leaveCalendarShare).toHaveBeenCalledWith('cal-1', 'u-me');
  });

  it('发起人移除成员需要二次确认；取消时不调接口', async () => {
    const { openShareDialog } = await import('../src/js/share-dialog.js');
    const store = {
      listCalendarShares: vi.fn(async () => ({ shares: [{ uid: 'u-b', role: 'read', displayName: '小 B' }], pending: [] })),
      listShareUsers: vi.fn(async () => []),
      listShareTransfers: vi.fn(async () => ({ transfers: [] })),
      removeCalendarShare: vi.fn(async () => ({ ok: true })),
    };
    openShareDialog({ calendar: { id: 'cal-1', displayName: '我的日历' }, store });
    await flush();
    await flush();
    document.querySelector('.share-row__remove').click();
    await flush();
    const confirm = document.querySelector('.settings-confirm');
    expect(confirm).toBeTruthy();
    // 取消
    confirm.querySelectorAll('.modal__foot .btn')[0].click();
    await flush();
    expect(store.removeCalendarShare).not.toHaveBeenCalled();
    // 再点 + 确认
    document.querySelector('.share-row__remove').click();
    await flush();
    document.querySelector('.settings-confirm .btn--danger').click();
    await flush();
    await flush();
    expect(store.removeCalendarShare).toHaveBeenCalledWith('cal-1', 'u-b');
  });

  it('1.0.23：发起人可对成员发起整本日历交接：交接给下拉点选成员后确认，调 createCalendarShareTransfer', async () => {
    const { openShareDialog } = await import('../src/js/share-dialog.js');
    const store = {
      listCalendarShares: vi.fn(async () => ({
        shares: [
          { uid: 'u-owner', role: 'write', displayName: '发起人' },
          { uid: 'u-b', role: 'read', displayName: '小 B' },
        ],
        pending: [],
      })),
      listShareUsers: vi.fn(async () => []),
      listShareTransfers: vi.fn(async () => ({ transfers: [] })),
      createCalendarShareTransfer: vi.fn(async () => ({ ok: true, transfer: { id: 'tr-1' } })),
    };
    openShareDialog({ calendar: { id: 'cal-1', displayName: '团队日历' }, store });
    await flush();
    await flush();
    const section = document.querySelector('.share-transfer-section');
    expect(section).toBeTruthy();
    const select = section.querySelector('.share-transfer__select');
    expect(select).toBeTruthy();
    expect(select.tagName).toBe('SELECT');
    expect(select.style.display).toBe('none');
    const host = section.querySelector('.share-transfer-offer .share-transfer__host');
    expect(host).toBeTruthy();
    expect(host.querySelector('.share-transfer__input')).toBeNull();
    const { trigger, menu } = openDropdown(host);
    expect(trigger.getAttribute('aria-label')).toBe(t('share.dialog.transferPick'));
    expect(menu.hidden).toBe(false);
    expect(select.options[0].value).toBe('');
    expect(select.options[0].textContent).toBe(t('share.dialog.transferPickPlaceholder'));
    const option = [...menu.querySelectorAll('.select-listbox__option')]
      .find((node) => node.textContent.includes('小 B'));
    expect(option).toBeTruthy();
    option.click();
    await flush();
    expect(select.value).toBe('u-b');
    expect(trigger.querySelector('.select-listbox__value').textContent).toBe('小 B');
    document.querySelector('.share-transfer__start').click();
    await flush();
    const confirm = document.querySelector('.settings-confirm');
    expect(confirm).toBeTruthy();
    confirm.querySelector('.btn--primary, .btn--danger').click();
    await flush();
    await flush();
    expect(store.createCalendarShareTransfer).toHaveBeenCalledWith('cal-1', 'u-b');
  });

  it('无已接受成员时不显示交接入口，不渲染交接给下拉', async () => {
    const { openShareDialog } = await import('../src/js/share-dialog.js');
    const store = {
      listCalendarShares: vi.fn(async () => ({
        shares: [],
        pending: [{ inviteId: 'inv-1', toUserId: 'u-p', role: 'read', displayName: '待接受' }],
      })),
      listShareUsers: vi.fn(async () => []),
      listShareTransfers: vi.fn(async () => ({ transfers: [] })),
    };
    openShareDialog({ calendar: { id: 'cal-1', displayName: '团队日历' }, store });
    await flush();
    await flush();
    const section = document.querySelector('.share-transfer-section');
    expect(section.hidden).toBe(true);
    expect(section.querySelector('.share-transfer__select')).toBeNull();
    expect(section.querySelector('.select-listbox__trigger')).toBeNull();
  });

  it('1.0.23：交接给下拉按 Escape 只收起菜单，不关闭共享弹窗', async () => {
    const { openShareDialog } = await import('../src/js/share-dialog.js');
    const store = {
      listCalendarShares: vi.fn(async () => ({
        shares: [{ uid: 'u-b', role: 'read', displayName: '小 B' }],
        pending: [],
      })),
      listShareUsers: vi.fn(async () => []),
      listShareTransfers: vi.fn(async () => ({ transfers: [] })),
    };
    openShareDialog({ calendar: { id: 'cal-1', displayName: '团队日历' }, store });
    await flush();
    await flush();
    const host = document.querySelector('.share-transfer-offer .share-transfer__host');
    const { trigger, menu } = openDropdown(host);
    expect(menu.hidden).toBe(false);
    const focused = menu.querySelector('.select-listbox__option[aria-selected="true"]');
    expect(focused).toBeTruthy();
    focused.focus();
    focused.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flush();
    expect(menu.hidden).toBe(true);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);
    expect(document.querySelector('.share-dialog')).toBeTruthy();
  });

  it('1.0.20/1.0.23 交接给与选择用户文案键有中文值', () => {
    expect(t('share.dialog.transferPickPlaceholder')).toBeTruthy();
    expect(t('share.dialog.transferPickPlaceholder')).not.toBe('share.dialog.transferPickPlaceholder');
    expect(t('share.dialog.transferPickHint')).toBeTruthy();
    expect(t('share.dialog.transferPickHint')).not.toBe('share.dialog.transferPickHint');
    expect(t('share.dialog.pickUserPlaceholder')).toBeTruthy();
    expect(t('share.dialog.pickUserPlaceholder')).not.toBe('share.dialog.pickUserPlaceholder');
    expect(t('share.dialog.pickHint')).toBeTruthy();
    expect(t('share.dialog.pickHint')).not.toBe('share.dialog.pickHint');
  });

  it('1.0.23：未点选成员时点交接只给提示，不触发交接', async () => {
    const { openShareDialog } = await import('../src/js/share-dialog.js');
    const store = {
      listCalendarShares: vi.fn(async () => ({
        shares: [
          { uid: 'u-aaaa111111', role: 'read', displayName: '张敏' },
          { uid: 'u-bbbb222222', role: 'write', displayName: '张敏' },
        ],
        pending: [],
      })),
      listShareUsers: vi.fn(async () => []),
      listShareTransfers: vi.fn(async () => ({ transfers: [] })),
      createCalendarShareTransfer: vi.fn(async () => ({ ok: true })),
    };
    openShareDialog({ calendar: { id: 'cal-1', displayName: '团队日历' }, store });
    await flush();
    await flush();
    const host = document.querySelector('.share-transfer-offer .share-transfer__host');
    const { trigger, menu } = openDropdown(host);
    // 只展开菜单不点选：占位项保持选中，视为未选成员。
    expect(selectValue(menu)).toBe('');
    expect(menu.querySelectorAll('.select-listbox__option').length).toBe(3);
    closeMenu(trigger, menu);
    document.querySelector('.share-transfer__start').click();
    await flush();
    expect(document.querySelector('.settings-confirm')).toBeNull();
    expect(store.createCalendarShareTransfer).not.toHaveBeenCalled();
    expect(document.querySelector('.share-status').hidden).toBe(false);
    expect(document.querySelector('.share-status').textContent).toBe(t('share.dialog.transferPickHint'));
  });

  it('1.0.21 A1 / 1.0.23：重名成员下拉选项显示 uid 尾 6 位，点选后交接给对应 uid', async () => {
    const { openShareDialog } = await import('../src/js/share-dialog.js');
    const store = {
      listCalendarShares: vi.fn(async () => ({
        shares: [
          { uid: 'u-aaaa111111', role: 'read', displayName: '张敏' },
          { uid: 'u-bbbb222222', role: 'write', displayName: '张敏' },
        ],
        pending: [],
      })),
      listShareUsers: vi.fn(async () => []),
      listShareTransfers: vi.fn(async () => ({ transfers: [] })),
      createCalendarShareTransfer: vi.fn(async () => ({ ok: true })),
    };
    openShareDialog({ calendar: { id: 'cal-1', displayName: '团队日历' }, store });
    await flush();
    await flush();
    const host = document.querySelector('.share-transfer-offer .share-transfer__host');
    const { trigger, menu } = openDropdown(host);
    const options = [...menu.querySelectorAll('.select-listbox__option')];
    expect(options.length).toBe(3);
    const second = options.find((node) => node.textContent.includes('222222'));
    const first = options.find((node) => node.textContent.includes('111111'));
    expect(first).toBeTruthy();
    expect(second).toBeTruthy();
    second.click();
    await flush();
    expect(trigger.querySelector('.select-listbox__value').textContent).toBe('张敏（222222）');
    document.querySelector('.share-transfer__start').click();
    await flush();
    const confirm = document.querySelector('.settings-confirm');
    expect(confirm).toBeTruthy();
    confirm.querySelector('.btn--primary, .btn--danger').click();
    await flush();
    await flush();
    expect(store.createCalendarShareTransfer).toHaveBeenCalledWith('cal-1', 'u-bbbb222222');
  });

  it('1.0.21 A2 / 1.0.23：已接受成员超过 8 人时交接下拉成员选项全部在列（不截断）', async () => {
    const { openShareDialog } = await import('../src/js/share-dialog.js');
    const shares = Array.from({ length: 12 }, (_, i) => ({
      uid: `u-member-${String(i + 1).padStart(4, '0')}`,
      role: 'read',
      displayName: `成员${i + 1}`,
    }));
    const store = {
      listCalendarShares: vi.fn(async () => ({ shares, pending: [] })),
      listShareUsers: vi.fn(async () => []),
      listShareTransfers: vi.fn(async () => ({ transfers: [] })),
    };
    openShareDialog({ calendar: { id: 'cal-1', displayName: '团队日历' }, store });
    await flush();
    await flush();
    const host = document.querySelector('.share-transfer-offer .share-transfer__host');
    const { menu } = openDropdown(host);
    expect(menu.hidden).toBe(false);
    // 1 个占位项 + 12 个成员选项
    const options = [...menu.querySelectorAll('.select-listbox__option')];
    expect(options.length).toBe(13);
    expect(options[0].dataset.value).toBe('');
    expect(options.slice(1).map((node) => node.textContent)).toEqual(shares.map((item) => item.displayName));
  });

  it('1.0.23：选择用户下拉排除已共享成员与待接受用户，重名带 uid 尾 6 位，点选后邀请调 addCalendarShare', async () => {
    const { openShareDialog } = await import('../src/js/share-dialog.js');
    const store = {
      listCalendarShares: vi.fn(async () => ({
        shares: [{ uid: 'u-member', role: 'read', displayName: '已成员' }],
        pending: [{ inviteId: 'inv-1', toUserId: 'u-pending', role: 'read', displayName: '待接受' }],
      })),
      listShareUsers: vi.fn(async () => [
        { id: 'u-member', displayName: '已成员' },
        { id: 'u-pending', displayName: '待接受' },
        { id: 'u-aaaa111111', displayName: '张敏' },
        { id: 'u-bbbb222222', displayName: '张敏' },
        { id: 'u-3', displayName: '李雷' },
      ]),
      listShareTransfers: vi.fn(async () => ({ transfers: [] })),
      addCalendarShare: vi.fn(async () => ({ ok: true })),
    };
    openShareDialog({ calendar: { id: 'cal-1', displayName: '团队日历' }, store });
    await flush();
    await flush();
    const row = document.querySelector('.share-invite-row');
    expect(row).toBeTruthy();
    const select = row.querySelector('.share-user-select');
    expect(select).toBeTruthy();
    expect(select.disabled).toBe(false);
    const { trigger, menu } = openDropdown(row.querySelector('.share-pick-host'));
    expect(menu.hidden).toBe(false);
    const labels = menuLabels(menu);
    expect(labels[0]).toBe(t('share.dialog.pickUserPlaceholder'));
    expect(labels).toContain('张敏（111111）');
    expect(labels).toContain('张敏（222222）');
    expect(labels).toContain('李雷');
    expect(labels).not.toContain('已成员');
    expect(labels).not.toContain('待接受');
    [...menu.querySelectorAll('.select-listbox__option')]
      .find((node) => node.textContent.includes('222222')).click();
    await flush();
    expect(select.value).toBe('u-bbbb222222');
    expect(trigger.querySelector('.select-listbox__value').textContent).toBe('张敏（222222）');
    // 权限下拉选「读写」
    const roleHost = row.querySelector('.share-role-select');
    const rolePick = openDropdown(roleHost);
    [...rolePick.menu.querySelectorAll('.select-listbox__option')]
      .find((node) => node.textContent === t('share.role.write')).click();
    await flush();
    row.querySelector('.share-invite').click();
    await flush();
    await flush();
    await flush();
    expect(store.addCalendarShare).toHaveBeenCalledTimes(1);
    expect(store.addCalendarShare).toHaveBeenCalledWith('cal-1', { toUserId: 'u-bbbb222222', role: 'write' });
    // 成功后回到占位项
    expect(select.value).toBe('');
    expect(trigger.querySelector('.select-listbox__value').textContent).toBe(t('share.dialog.pickUserPlaceholder'));
  });

  it('1.0.23：无候选用户时选择用户下拉与邀请按钮禁用，占位文案写原因', async () => {
    const { openShareDialog } = await import('../src/js/share-dialog.js');
    const store = {
      listCalendarShares: vi.fn(async () => ({
        shares: [{ uid: 'u-1', role: 'read', displayName: '已成员' }],
        pending: [],
      })),
      listShareUsers: vi.fn(async () => [{ id: 'u-1', displayName: '已成员' }]),
      listShareTransfers: vi.fn(async () => ({ transfers: [] })),
    };
    openShareDialog({ calendar: { id: 'cal-1', displayName: '团队日历' }, store });
    await flush();
    await flush();
    const row = document.querySelector('.share-invite-row');
    const select = row.querySelector('.share-user-select');
    const trigger = row.querySelector('.share-pick-host .select-listbox__trigger');
    const inviteBtn = row.querySelector('.share-invite');
    expect(select.disabled).toBe(true);
    expect(trigger.disabled).toBe(true);
    expect(inviteBtn.disabled).toBe(true);
    expect(select.options.length).toBe(1);
    expect(select.options[0].value).toBe('');
    expect(select.options[0].textContent).toBe(t('share.dialog.noUsers'));
    expect(trigger.querySelector('.select-listbox__value').textContent).toBe(t('share.dialog.noUsers'));
  });

  it('1.0.23：未选用户点邀请只给提示，不调用 addCalendarShare', async () => {
    const { openShareDialog } = await import('../src/js/share-dialog.js');
    const store = {
      listCalendarShares: vi.fn(async () => ({ shares: [], pending: [] })),
      listShareUsers: vi.fn(async () => [{ id: 'u-3', displayName: '李雷' }]),
      listShareTransfers: vi.fn(async () => ({ transfers: [] })),
      addCalendarShare: vi.fn(async () => ({ ok: true })),
    };
    openShareDialog({ calendar: { id: 'cal-1', displayName: '团队日历' }, store });
    await flush();
    await flush();
    const row = document.querySelector('.share-invite-row');
    const trigger = row.querySelector('.share-pick-host .select-listbox__trigger');
    const inviteBtn = row.querySelector('.share-invite');
    expect(inviteBtn.disabled).toBe(false);
    inviteBtn.click();
    await flush();
    expect(store.addCalendarShare).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);
    const status = document.querySelector('.share-status');
    expect(status.hidden).toBe(false);
    expect(status.textContent).toBe(t('share.dialog.pickHint'));
  });

  it('1.0.23：选择用户与交接给两个下拉单开互斥', async () => {
    const { openShareDialog } = await import('../src/js/share-dialog.js');
    const store = {
      listCalendarShares: vi.fn(async () => ({
        shares: [{ uid: 'u-b', role: 'read', displayName: '小 B' }],
        pending: [],
      })),
      listShareUsers: vi.fn(async () => [{ id: 'u-3', displayName: '李雷' }]),
      listShareTransfers: vi.fn(async () => ({ transfers: [] })),
    };
    openShareDialog({ calendar: { id: 'cal-1', displayName: '团队日历' }, store });
    await flush();
    await flush();
    const userPick = openDropdown(document.querySelector('.share-pick-host'));
    expect(userPick.menu.hidden).toBe(false);
    const transferPick = openDropdown(document.querySelector('.share-transfer-offer .share-transfer__host'));
    expect(userPick.menu.hidden).toBe(true);
    expect(transferPick.menu.hidden).toBe(false);
  });

  it('1.0.23：交接给下拉支持键盘打开、方向键移动与回车选择', async () => {
    const { openShareDialog } = await import('../src/js/share-dialog.js');
    const store = {
      listCalendarShares: vi.fn(async () => ({
        shares: [
          { uid: 'u-a', role: 'read', displayName: '小 A' },
          { uid: 'u-b', role: 'write', displayName: '小 B' },
        ],
        pending: [],
      })),
      listShareUsers: vi.fn(async () => []),
      listShareTransfers: vi.fn(async () => ({ transfers: [] })),
    };
    openShareDialog({ calendar: { id: 'cal-1', displayName: '团队日历' }, store });
    await flush();
    await flush();
    const host = document.querySelector('.share-transfer-offer .share-transfer__host');
    const trigger = host.querySelector('.select-listbox__trigger');
    const select = host.querySelector('.share-transfer__select');
    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flush();
    const menu = document.getElementById(trigger.getAttribute('aria-controls'));
    expect(menu.hidden).toBe(false);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    // 打开时焦点在占位项（当前选中项）
    expect(document.activeElement.dataset.value).toBe('');
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(document.activeElement.dataset.value).toBe('u-a');
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flush();
    expect(select.value).toBe('u-a');
    expect(menu.hidden).toBe(true);
    expect(document.activeElement).toBe(trigger);
    expect(trigger.querySelector('.select-listbox__value').textContent).toBe('小 A');
  });
});

describe('1.0.19 R2：参与人输入框的 Escape 只收输入框', () => {
  const cal = { id: 'mine', displayName: '我的日历', color: 'violet', type: 'vevent' };

  it('空参与人输入框按 Escape：收起输入框，编辑器保持打开', async () => {
    const { createEventModal } = await import('../src/js/modal.js');
    const modal = createEventModal({ store: makeStore(cal), user: { id: 'u-me', email: '', displayName: '管理员' } });
    modal.openNew({ start: at(12, 9) });
    await flush();
    document.querySelector('.guests__add').click();
    const input = document.querySelector('input[aria-label="添加参与者"]');
    expect(input).toBeTruthy();
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flush();
    expect(modal.isOpen()).toBe(true);
    expect(document.querySelector('.modal')).toBeTruthy();
    // 输入框已收起（隐藏）
    expect(document.querySelector('input[aria-label="添加参与者"]').hidden).toBe(true);
    modal.close();
  });

  it('标题输入框按 Escape 仍关编辑器', async () => {
    const { createEventModal } = await import('../src/js/modal.js');
    const modal = createEventModal({ store: makeStore(cal), user: { id: 'u-me', email: '', displayName: '管理员' } });
    modal.openNew({ start: at(12, 9) });
    await flush();
    const title = document.querySelector('input[aria-label="事件标题"]');
    title.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flush();
    expect(modal.isOpen()).toBe(false);
  });
});

describe('1.0.19 G14/H6：共享本地视图偏好（settings.sharedView）', () => {
  function makeBackend(initial, calendars) {
    const map = new Map(Object.entries(initial));
    const globToRe = (glob) => new RegExp('^' + glob.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
    const backend = {
      map,
      listCalendars: vi.fn(async () => calendars),
      updateCalendar: vi.fn(async (id, patch) => ({ id, ...patch })),
      set: vi.fn(async (k, v) => {
        const items = Array.isArray(k) ? k : [{ key: k, value: v }];
        for (const { key, value } of items) map.set(key, JSON.parse(JSON.stringify(value)));
        return true;
      }),
      get: vi.fn(async (k) => (map.has(k) ? map.get(k) : null)),
      del: vi.fn(async (k) => { map.delete(k); return true; }),
      list: vi.fn(async (pattern, returnValues) => {
        let keys = [...map.keys()];
        if (typeof pattern === 'string') keys = keys.filter((k) => globToRe(pattern).test(k));
        else if (pattern === true) returnValues = true;
        return returnValues ? keys.map((k) => ({ key: k, value: map.get(k) })) : keys;
      }),
    };
    return backend;
  }

  const calendars = [
    { id: 'default', displayName: '我的日历', color: 'blue', type: 'vevent', protected: true },
    { id: 'shared-1', displayName: '团队日历', color: 'indigo', type: 'vevent', shared: true, sharedBy: '发起人', role: 'write' },
  ];
  const e1 = { id: 'e1', title: '周会', start: at(12, 20), end: at(12, 20) + 3_600_000, color: 'blue', calendarId: 'shared-1' };
  const e2 = { id: 'e2', title: '周会', start: at(12, 21), end: at(12, 21) + 3_600_000, color: 'indigo', calendarId: 'shared-1' };

  it('加载时套用本地颜色/隐藏，事件色不写回；失效的共享偏好被剪掉', async () => {
    const backend = makeBackend({
      'cal:shared-1:evt:e1': e1,
      'cal:shared-1:evt:e2': e2,
      'cal:settings': {
        sharedView: {
          calendars: {
            'shared-1': { color: 'teal', hidden: true },
            'gone': { color: 'rose' },
          },
          events: {
            'cal:shared-1:evt:e1': { color: 'orange' },
            'cal:gone:evt:x': { color: 'rose' },
          },
          reminders: {},
        },
      },
    }, calendars);
    const { createStore } = await import('../src/js/store.js');
    const store = createStore(backend);
    await store.load();

    const cal = store.getCalendar('shared-1');
    expect(cal.color).toBe('teal');
    expect(cal.visible).toBe(false);
    const ev1 = store.getEvent('e1');
    expect(ev1.color).toBe('orange');
    expect(ev1.colorOverride).toBe(true);
    const ev2 = store.getEvent('e2');
    expect(ev2.color).toBe('teal'); // 跟随本地日历色
    const view = store.getSettings().sharedView;
    expect(view.calendars.gone).toBeUndefined();
    expect(view.events['cal:gone:evt:x']).toBeUndefined();
  });

  it('改共享日历颜色/显示只写本地设置，不调后端 updateCalendar', async () => {
    const backend = makeBackend({
      'cal:shared-1:evt:e1': e1,
      'cal:settings': {},
    }, calendars);
    const { createStore } = await import('../src/js/store.js');
    const store = createStore(backend);
    await store.load();
    await store.updateCalendar('shared-1', { color: 'red', visible: false });
    expect(backend.updateCalendar).not.toHaveBeenCalled();
    expect(store.getCalendar('shared-1').color).toBe('red');
    expect(store.getCalendar('shared-1').visible).toBe(false);
    const saved = backend.map.get('cal:settings');
    expect(saved.sharedView.calendars['shared-1'].color).toBe('red');
    expect(saved.sharedView.calendars['shared-1'].hidden).toBe(true);
  });

  it('共享日历事件保存：本地色与提醒写 sharedView，写回发起人的 ICS 保留原色/提醒', async () => {
    const backend = makeBackend({
      'cal:shared-1:evt:e1': e1,
      'cal:settings': {
        sharedView: { calendars: { 'shared-1': { color: 'teal' } }, events: {}, reminders: {} },
      },
    }, calendars);
    const { createStore } = await import('../src/js/store.js');
    const store = createStore(backend);
    await store.load();
    const current = store.getEvent('e1');
    await store.saveEvent({ ...current, title: '周会（改）', color: 'orange', colorOverride: true });
    const settings = backend.map.get('cal:settings');
    expect(settings.sharedView.events['cal:shared-1:evt:e1'].color).toBe('orange');
    expect(store.getEvent('e1').color).toBe('orange');
    expect(store.getEvent('e1').colorOverride).toBe(true);
    const wire = backend.map.get('cal:shared-1:evt:e1');
    expect(wire.title).toBe('周会（改）');
    // 发起人的日程色仍是原来的 blue，没有被成员的本地色覆盖
    expect(wire.color).toBe('blue');
    expect(wire.colorOverride).toBeUndefined();
  });
});
