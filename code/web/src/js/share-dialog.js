/**
 * 1.0.0 P1（日历共享）：日历共享弹窗。
 *
 * 入口两处：日历行「…」菜单的「共享」、日历设置弹窗里的「共享」按钮。
 * - 发起人：看成员列表（显示名 + 权限下拉 + 移除）、邀请用户（下拉取自
 *   `GET /api/v1/users`）、「待接受」行（来自 `GET /api/v1/calendars/<id>/shares`
 *   的 pending，刷新后仍在；可撤销，走 `DELETE /api/v1/shares/invites/<id>`）；
 * - 非发起人（只读/读写参与者）：只读说明，不请求成员接口（后端只允许发起人读）。
 *
 * 后端契约见 `code/app/api/shares.mjs`；权限两档 read / write。
 */
import { el } from './dom.js';
import { mountDialog } from './recurrence-dialog.js';
import { enhanceSelect } from './select-listbox.js';
import { t } from '../i18n/index.js';
import { toast } from './toast.js';
import { friendlyError } from './error-text.js';
import { confirmAction } from './proposals-panel.js';

const ROLE_READ = 'read';
const ROLE_WRITE = 'write';

function closeButton(close) {
  return el('button', {
    class: 'icon-btn',
    type: 'button',
    'aria-label': t('common.close'),
    text: '×',
    on: { click: () => close() },
  });
}
/** 权限下拉：只读 / 读写。 */
function roleSelect(value, onChange, { label = '' } = {}) {
  const select = el('select', {
    class: 'input share-role',
    'aria-label': label || t('share.role.label'),
  }, [
    el('option', { value: ROLE_READ, text: t('share.role.read') }),
    el('option', { value: ROLE_WRITE, text: t('share.role.write') }),
  ]);
  select.value = value === ROLE_WRITE ? ROLE_WRITE : ROLE_READ;
  select.addEventListener('change', () => onChange(select.value));
  const listbox = enhanceSelect(select);
  if (listbox) listbox.wrapper.classList.add('share-role-select');
  return listbox?.wrapper || select;
}

/**
 * @param {{ calendar: object, store: object, onChanged?: () => void }} opts
 */
export function openShareDialog({ calendar, store, user = null, onChanged }) {
  const isOwner = !calendar.shared || calendar.role === 'owner';
  const members = [];
  const pending = [];
  const incoming = [];
  const outgoing = [];
  let closed = false;
  let close = () => {};

  const listHost = el('div', { class: 'share-list share-members', role: 'list' });
  const pendingHost = el('div', { class: 'share-list share-pending', role: 'list' });
  const pendingSection = el('div', { class: 'share-section share-pending-section' }, [
    el('h3', { class: 'share-section__title', text: t('share.dialog.pending') }),
    pendingHost,
  ]);
  pendingSection.hidden = true;
  const statusHost = el('p', { class: 'share-status', role: 'status' });
  statusHost.hidden = true;
  const transferHost = el('div', { class: 'share-section share-transfer-section' });
  transferHost.hidden = true;
  const leaveHost = el('div', { class: 'share-leave-host' });

  function setStatus(text) {
    statusHost.textContent = text || '';
    statusHost.hidden = !text;
  }

  function renderMembers() {
    listHost.replaceChildren();
    if (!members.length) {
      listHost.append(el('p', { class: 'share-empty', text: t('share.dialog.empty') }));
    } else {
      for (const member of members) {
        const name = member.displayName || member.uid;
        listHost.append(el('div', { class: 'share-row share-row--member', role: 'listitem', dataset: { uid: member.uid } }, [
          el('span', { class: 'share-row__name', text: name, title: name }),
          roleSelect(
            member.role,
            (role) => { void changeRole(member, role); },
            { label: t('share.dialog.roleFor', { name }) },
          ),
          el('div', { class: 'share-row__actions' }, [
            el('button', {
              class: 'btn btn--danger share-row__remove',
              type: 'button',
              text: t('share.dialog.remove'),
              'aria-label': t('share.dialog.removeFor', { name }),
              on: { click: () => { confirmRemoveMember(member); } },
            }),
          ]),
        ]));
      }
    }
    renderPending();
    renderTransferSection();
    syncUserOptions();
  }

  function renderPending() {
    pendingHost.replaceChildren();
    pendingSection.hidden = !pending.length;
    if (!pending.length) return;
    for (const invite of pending) {
      const name = invite.displayName || invite.toUserId;
      pendingHost.append(el('div', { class: 'share-row share-row--pending', role: 'listitem', dataset: { pending: invite.toUserId } }, [
        el('span', { class: 'share-row__main' }, [
          el('span', { class: 'share-row__name', text: name, title: name }),
          el('span', { class: 'share-badge', text: t('share.dialog.pending') }),
        ]),
        el('span', { class: 'share-row__role', text: invite.role === ROLE_WRITE ? t('share.role.write') : t('share.role.read') }),
        el('div', { class: 'share-row__actions' }, [
          el('button', {
            class: 'btn btn--danger share-row__remove',
            type: 'button',
            text: t('share.dialog.revoke'),
            'aria-label': t('share.dialog.revokeFor', { name }),
            on: { click: () => { confirmRevokeInvite(invite); } },
          }),
        ]),
      ]));
    }
  }

  async function changeRole(member, role) {
    try {
      await store.updateCalendarShare(calendar.id, member.uid, role);
      member.role = role;
      toast(t('share.saved'), { variant: 'success' });
      renderMembers();
      if (onChanged) onChanged();
    } catch (err) {
      toast(friendlyError(err, t('share.error.save')), { variant: 'danger' });
      renderMembers();
    }
  }

  /** 1.0.19 C3：移除成员前二次确认。 */
  function confirmRemoveMember(member) {
    const name = member.displayName || member.uid;
    confirmAction({
      title: t('share.dialog.removeConfirmTitle'),
      text: t('share.dialog.removeConfirm', { name }),
      confirmLabel: t('share.dialog.remove'),
      cancelLabel: t('common.cancel'),
      danger: true,
      onConfirm: () => { void removeMember(member); },
    });
  }

  async function removeMember(member) {
    try {
      await store.removeCalendarShare(calendar.id, member.uid);
      const index = members.findIndex((item) => item.uid === member.uid);
      if (index >= 0) members.splice(index, 1);
      toast(t('share.removed', { name: member.displayName || member.uid }), { variant: 'success' });
      renderMembers();
      if (onChanged) onChanged();
    } catch (err) {
      toast(friendlyError(err, t('share.error.remove')), { variant: 'danger' });
    }
  }

  /** 1.0.19 C3：撤销邀请前二次确认。 */
  function confirmRevokeInvite(invite) {
    const name = invite.displayName || invite.toUserId;
    confirmAction({
      title: t('share.dialog.revokeConfirmTitle'),
      text: t('share.dialog.revokeConfirm', { name }),
      confirmLabel: t('share.dialog.revoke'),
      cancelLabel: t('common.cancel'),
      danger: true,
      onConfirm: () => { void revokeInvite(invite); },
    });
  }

  async function revokeInvite(invite) {
    try {
      await store.revokeShareInvite(invite.inviteId);
      const index = pending.findIndex((item) => item.inviteId === invite.inviteId);
      if (index >= 0) pending.splice(index, 1);
      toast(t('share.revoked', { name: invite.displayName || invite.toUserId }), { variant: 'success' });
      renderMembers();
      if (onChanged) onChanged();
    } catch (err) {
      toast(friendlyError(err, t('share.error.revoke')), { variant: 'danger' });
    }
  }

  /* ---- 1.0.19 G7/G8：发起人交接（日历/日程）与成员主动退出 H6 ---- */
  function transferTargetLabel(record) {
    return record.kind === 'event'
      ? t('share.transfer.eventTarget', { title: record.uid || '' })
      : t('share.transfer.calendarTarget', { calendar: calendar.displayName || record.calendarId || '' });
  }

  function renderTransferSection() {
    transferHost.replaceChildren();
    const showOutgoing = isOwner && outgoing.length > 0;
    const showIncoming = incoming.length > 0;
    const canOffer = isOwner && members.length > 0;
    transferHost.hidden = !(showOutgoing || showIncoming || canOffer);
    if (transferHost.hidden) return;

    // 发起人：选择成员发起交接（G7/G8：对方同意后生效，期间发起人仍是唯一有权者）。
    if (canOffer) {
      // 1.0.23：交接给改为与全站一致的自定义下拉（enhanceSelect）；原生 select 隐藏作取值。
      const pickSelect = el('select', {
        class: 'input share-transfer__select',
        'aria-label': t('share.dialog.transferPick'),
      }, [
        el('option', { value: '', text: t('share.dialog.transferPickPlaceholder') }),
      ]);
      // 1.0.21 A1：重名成员追加 uid 尾 6 位辅助区分。
      const transferCandidates = members.map((member) => {
        const name = member.displayName || member.uid;
        const tail = String(member.uid || '').slice(-6);
        const duplicate = members.some((other) => other !== member && (other.displayName || other.uid) === name);
        return { uid: member.uid, text: duplicate && tail ? `${name}（${tail}）` : name };
      });
      pickSelect.append(...transferCandidates.map((item) => el('option', { value: item.uid, text: item.text })));
      const pickListbox = enhanceSelect(pickSelect);
      const pickHost = pickListbox ? pickListbox.wrapper : el('div', { class: 'share-transfer__host' }, [pickSelect]);
      pickHost.classList.add('share-transfer__host');
      if (pickListbox) pickListbox.sync();
      const transferBtn = el('button', {
        class: 'btn btn--primary share-transfer__start',
        type: 'button',
        text: t('share.dialog.transfer'),
      });
      transferBtn.addEventListener('click', () => {
        const toUid = pickSelect.value || '';
        if (!toUid) {
          (pickListbox ? pickListbox.trigger : pickSelect).focus();
          setStatus(t('share.dialog.transferPickHint'));
          return;
        }
        setStatus('');
        void sendTransfer(toUid);
      });
      transferHost.append(el('div', { class: 'share-transfer-offer-block' }, [
        el('h3', { class: 'share-section__title', text: t('share.dialog.transferPick') }),
        el('div', { class: 'share-transfer-offer' }, [pickHost, transferBtn]),
      ]));
    }

    if (showOutgoing) {
      transferHost.append(el('h3', { class: 'share-section__title', text: t('share.transfers.sending') }));
      const list = el('div', { class: 'share-list share-transfer-list', role: 'list' });
      for (const record of outgoing) {
        const withdrawBtn = el('button', {
          class: 'btn btn--ghost share-transfer__withdraw',
          type: 'button',
          text: t('share.transfer.withdraw'),
        });
        withdrawBtn.addEventListener('click', () => { void withdrawTransfer(record, withdrawBtn); });
        list.append(el('div', { class: 'share-row share-row--pending share-transfer-row', role: 'listitem', dataset: { transfer: record.id } }, [
          el('span', { class: 'share-row__main' }, [
            el('span', { class: 'share-row__name', text: record.toUserId || '', title: record.toUserId || '' }),
            el('span', { class: 'share-badge', text: t('share.dialog.pending') }),
          ]),
          el('span', { class: 'share-row__role', text: transferTargetLabel(record) }),
          el('div', { class: 'share-row__actions' }, [withdrawBtn]),
        ]));
      }
      transferHost.append(list);
    }

    if (showIncoming) {
      transferHost.append(el('h3', { class: 'share-section__title', text: t('share.transfers.incoming') }));
      const list = el('div', { class: 'share-list share-transfer-list', role: 'list' });
      for (const record of incoming) {
        const acceptBtn = el('button', { class: 'btn btn--primary share-transfer__accept', type: 'button', text: t('share.transfer.accept') });
        const declineBtn = el('button', { class: 'btn btn--ghost share-transfer__decline', type: 'button', text: t('share.transfer.decline') });
        acceptBtn.addEventListener('click', () => { void decideTransfer(record, 'accept', [acceptBtn, declineBtn]); });
        declineBtn.addEventListener('click', () => { void decideTransfer(record, 'decline', [acceptBtn, declineBtn]); });
        list.append(el('div', { class: 'share-row share-row--pending share-transfer-row', role: 'listitem', dataset: { transfer: record.id } }, [
          el('span', { class: 'share-row__main' }, [
            el('span', { class: 'share-row__name', text: record.fromUserId || '', title: record.fromUserId || '' }),
          ]),
          el('span', { class: 'share-row__role', text: transferTargetLabel(record) }),
          el('div', { class: 'share-row__actions' }, [acceptBtn, declineBtn]),
        ]));
      }
      transferHost.append(list);
    }
  }

  async function refreshTransfers() {
    if (typeof store.listShareTransfers !== 'function') return;
    const [inbox, outbox] = await Promise.all([
      store.listShareTransfers('receiver').catch(() => null),
      isOwner ? store.listShareTransfers('sender').catch(() => null) : Promise.resolve(null),
    ]);
    if (closed) return;
    incoming.splice(0, incoming.length, ...((inbox && inbox.transfers) || [])
      .filter((item) => item && item.status === 'pending'));
    outgoing.splice(0, outgoing.length, ...((outbox && outbox.transfers) || [])
      .filter((item) => item && item.status === 'pending' && item.kind === 'calendar' && item.calendarId === calendar.id));
    renderTransferSection();
  }

  async function withdrawTransfer(record, btn) {
    if (btn) btn.disabled = true;
    try {
      await store.withdrawShareTransfer(record.id);
      toast(t('share.transfer.withdrawnOk'), { variant: 'success' });
    } catch (err) {
      toast(friendlyError(err, t('share.error.transfer')), { variant: 'danger' });
    }
    await refreshTransfers();
  }

  async function decideTransfer(record, action, buttons) {
    buttons.forEach((b) => { b.disabled = true; });
    try {
      if (action === 'accept') {
        await store.acceptShareTransfer(record.id);
        toast(t('share.transfer.accepted'), { variant: 'success' });
      } else {
        await store.declineShareTransfer(record.id);
        toast(t('share.transfer.declined'), { variant: 'success' });
      }
      if (onChanged) onChanged();
    } catch (err) {
      toast(friendlyError(err, t('share.error.transfer')), { variant: 'danger' });
    }
    buttons.forEach((b) => { b.disabled = false; });
    await refreshTransfers();
  }

  async function sendTransfer(toUid) {
    const target = members.find((m) => m.uid === toUid);
    if (!target) return;
    confirmAction({
      title: t('share.dialog.transferConfirmTitle'),
      text: t('share.dialog.transferConfirm', { name: calendar.displayName || calendar.id, to: target.displayName || target.uid }),
      confirmLabel: t('share.dialog.transfer'),
      cancelLabel: t('common.cancel'),
      onConfirm: () => {
        void (async () => {
          try {
            await store.createCalendarShareTransfer(calendar.id, toUid);
            toast(t('share.dialog.transferSent', { to: target.displayName || target.uid }), { variant: 'success' });
          } catch (err) {
            toast(friendlyError(err, t('share.error.transfer')), { variant: 'danger' });
          }
          await refreshTransfers();
        })();
      },
    });
  }

  /** 1.0.19 H6：非发起人成员主动退出共享日历。 */
  function renderLeave() {
    leaveHost.replaceChildren();
    if (isOwner || typeof store.leaveCalendarShare !== 'function') return;
    const btn = el('button', {
      class: 'btn btn--danger share-dialog__leave',
      type: 'button',
      text: t('share.dialog.leave'),
    });
    btn.addEventListener('click', () => {
      confirmAction({
        title: t('share.dialog.leaveConfirmTitle'),
        text: t('share.dialog.leaveConfirm', { name: calendar.displayName || calendar.id }),
        confirmLabel: t('share.dialog.leave'),
        cancelLabel: t('common.cancel'),
        danger: true,
        onConfirm: () => { void leaveShare(btn); },
      });
    });
    leaveHost.append(btn);
  }

  async function leaveShare(btn) {
    if (btn) btn.disabled = true;
    const uid = (user && (user.id || user.uid || user.username)) || '';
    try {
      await store.leaveCalendarShare(calendar.id, uid);
      toast(t('share.dialog.leaveDone', { name: calendar.displayName || calendar.id }), { variant: 'success' });
      close();
      if (onChanged) onChanged();
    } catch (err) {
      if (btn) btn.disabled = false;
      toast(friendlyError(err, t('share.error.leave')), { variant: 'danger' });
    }
  }

  // 1.0.23：选择用户改为与全站一致的自定义下拉（enhanceSelect）；原生 select 隐藏作取值。
  const userSelectEl = el('select', {
    class: 'input share-user-select',
    'aria-label': t('share.dialog.pickUser'),
  }, [
    el('option', { value: '', text: t('share.dialog.pickUserPlaceholder') }),
  ]);
  userSelectEl.disabled = true;
  const userListbox = isOwner ? enhanceSelect(userSelectEl) : null;
  const userHost = userListbox ? userListbox.wrapper : el('div', { class: 'share-user-host' }, [userSelectEl]);
  userHost.classList.add('share-pick-host');
  let pickedUid = '';
  const inviteRole = el('select', { class: 'input share-role', 'aria-label': t('share.dialog.role') }, [
    el('option', { value: ROLE_READ, text: t('share.role.read') }),
    el('option', { value: ROLE_WRITE, text: t('share.role.write') }),
  ]);
  inviteRole.value = ROLE_READ;
  let users = [];
  userSelectEl.addEventListener('change', () => {
    pickedUid = userSelectEl.value || '';
  });

  function inviteableUsers() {
    return users.filter((user) => !members.some((m) => m.uid === user.id)
      && !pending.some((p) => p.toUserId === user.id));
  }

  function inviteLabel(list, user) {
    const name = user.displayName || user.id;
    const tail = String(user.id || '').slice(-6);
    const duplicate = list.some((other) => other !== user && (other.displayName || other.id) === name);
    return duplicate && tail ? `${name}（${tail}）` : name;
  }

  /** 刷新「选择用户」下拉：占位项 + 未在成员/待接受里的用户；无候选时禁用并写原因。 */
  function syncUserOptions() {
    if (!isOwner) return;
    const list = inviteableUsers();
    const current = userSelectEl.value || pickedUid;
    userSelectEl.replaceChildren(
      el('option', { value: '', text: list.length ? t('share.dialog.pickUserPlaceholder') : t('share.dialog.noUsers') }),
      ...list.map((user) => el('option', { value: user.id, text: inviteLabel(list, user) })),
    );
    const keep = list.some((user) => user.id === current) ? current : '';
    userSelectEl.value = keep;
    pickedUid = keep;
    userSelectEl.disabled = !list.length;
    inviteBtn.disabled = !list.length;
    if (userListbox) userListbox.sync();
  }

  const inviteBtn = el('button', {
    class: 'btn btn--primary share-invite',
    type: 'button',
    disabled: true,
    text: t('share.dialog.invite'),
    on: {
      click: () => { void sendInvite(); },
    },
  });

  /** 把接口返回的 `{shares, pending}` 写入本地列表（兼容旧的纯数组成员列表）。 */
  function applyShareList(list) {
    const shareList = Array.isArray(list) ? list : (list && list.shares) || [];
    const pendingList = Array.isArray(list) ? [] : (list && list.pending) || [];
    members.splice(0, members.length, ...shareList.map((item) => ({
      uid: item.uid,
      role: item.role === ROLE_WRITE ? ROLE_WRITE : ROLE_READ,
      displayName: item.displayName || item.uid,
    })));
    pending.splice(0, pending.length, ...pendingList.map((item) => ({
      inviteId: item.inviteId,
      toUserId: item.toUserId,
      role: item.role === ROLE_WRITE ? ROLE_WRITE : ROLE_READ,
      displayName: item.displayName || item.toUserId,
    })));
    renderMembers();
  }

  /** 以服务端为准刷新成员与待接受行（发起人视角）。 */
  async function refreshShareList() {
    applyShareList(await store.listCalendarShares(calendar.id));
  }

  async function sendInvite() {
    const toUserId = pickedUid || userSelectEl.value || '';
    if (!toUserId) {
      (userListbox ? userListbox.trigger : userSelectEl).focus();
      setStatus(t('share.dialog.pickHint'));
      return;
    }
    inviteBtn.disabled = true;
    try {
      await store.addCalendarShare(calendar.id, { toUserId, role: inviteRole.value });
      setStatus(t('share.dialog.sent'));
      pickedUid = '';
      userSelectEl.value = '';
      // 撤销需要真实 inviteId，所以以服务端 pending 为准刷新一次；
      // 刷新失败时保留乐观行，不打断邀请成功的提示。
      try {
        await refreshShareList();
      } catch {
        renderMembers();
      }
      if (onChanged) onChanged();
    } catch (err) {
      setStatus('');
      toast(friendlyError(err, t('share.error.invite')), { variant: 'danger' });
    } finally {
      syncUserOptions();
    }
  }

  async function load() {
    try {
      if (isOwner) {
        const [list, userList] = await Promise.all([
          store.listCalendarShares(calendar.id),
          store.listShareUsers(),
        ]);
        if (closed) return;
        users = userList.filter((user) => user && user.id);
        pickedUid = '';
        userSelectEl.value = '';
        applyShareList(list);
        syncUserOptions();
        setStatus(members.length || pending.length ? '' : t('share.dialog.ownerHint'));
      } else {
        setStatus(t('share.dialog.participantHint'));
      }
    } catch (err) {
      if (closed) return;
      setStatus(friendlyError(err, t('share.error.load')));
    }
  }

  const inviteRow = isOwner
    ? el('div', { class: 'share-invite-row' }, [
      el('span', { class: 'field__label', text: t('share.dialog.pickUser') }),
      userHost,
      roleSelect(ROLE_READ, (role) => { inviteRole.value = role; }, { label: t('share.dialog.role') }),
      inviteBtn,
    ])
    : null;

  const body = el('div', { class: 'modal__body' }, [
    el('div', { class: 'share-section' }, [
      el('h3', { class: 'share-section__title', text: t('share.dialog.members') }),
      listHost,
      statusHost,
    ]),
    pendingSection,
    inviteRow,
    transferHost,
    leaveHost,
  ]);

  const dialog = el('div', {
    class: 'modal share-dialog',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-labelledby': 'share-dialog-title',
  }, [
    el('div', { class: 'modal__head' }, [
      el('h2', {
        class: 'modal__title',
        id: 'share-dialog-title',
        text: t('share.dialog.title', { name: calendar.displayName }),
      }),
      closeButton(() => close()),
    ]),
    body,
    el('div', { class: 'modal__foot' }, [
      el('div', { class: 'spacer' }),
      el('button', {
        class: 'btn',
        type: 'button',
        text: t('common.close'),
        on: { click: () => close() },
      }),
    ]),
  ]);

  const mountedClose = mountDialog(dialog);
  close = () => {
    if (closed) return;
    closed = true;
    mountedClose();
  };
  void load();
  renderLeave();
  void refreshTransfers();
  return close;
}
