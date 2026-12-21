/**
 * 1.0.19 阶段 4：共享中心（铃铛内）状态与区块。
 *
 * 数据源：
 *   - 交接请求：`GET /api/v1/share-transfers?role=receiver|sender`（原样记录，即铃铛数据源）；
 *   - 通知：`GET /api/v1/notifications`（最小通知存储，G10/G11/G7）。
 * 铃铛计数 = 待接受共享邀请（share-badge）+ 待处理交接入站 + 未读通知。
 * 失败按空处理，不阻断铃铛打开（邀请区块仍由 share-badge 独立渲染）。
 */
import { el } from './dom.js';
import { t } from '../i18n/index.js';
import { toast } from './toast.js';
import { friendlyError } from './error-text.js';

const EMPTY = Object.freeze({
  incoming: [],
  sending: [],
  notifications: [],
  unread: 0,
  loaded: false,
});

let state = { ...EMPTY };
let storeRef = null;
let inflight = null;
const listeners = new Set();

function notify() {
  const snapshot = getShareCenterState();
  listeners.forEach((fn) => {
    try {
      fn(snapshot);
    } catch {
      /* 订阅者异常不影响状态源 */
    }
  });
}

export function getShareCenterState() {
  return {
    ...state,
    incoming: state.incoming.slice(),
    sending: state.sending.slice(),
    notifications: state.notifications.slice(),
  };
}

export function onShareCenterChange(fn) {
  if (typeof fn !== 'function') return () => {};
  listeners.add(fn);
  try {
    fn(getShareCenterState());
  } catch {
    /* 同上 */
  }
  return () => listeners.delete(fn);
}

export function setShareCenterStore(store) {
  storeRef = store || null;
}

function pending(list) {
  return (Array.isArray(list) ? list : []).filter((item) => item && (!item.status || item.status === 'pending'));
}

/** 拉取交接入站/出站与通知；整体或单项失败都保留旧值，不抛。 */
export async function refreshShareCenter() {
  if (!storeRef) return getShareCenterState();
  if (inflight) return inflight;
  inflight = (async () => {
    const safe = (fn) => (typeof fn === 'function' ? Promise.resolve().then(fn).catch(() => null) : Promise.resolve(null));
    const [incoming, sending, notes] = await Promise.all([
      safe(() => storeRef.listShareTransfers('receiver')),
      safe(() => storeRef.listShareTransfers('sender')),
      safe(() => storeRef.listNotifications()),
    ]);
    state = {
      incoming: incoming && Array.isArray(incoming.transfers) ? pending(incoming.transfers) : state.incoming,
      sending: sending && Array.isArray(sending.transfers) ? pending(sending.transfers) : state.sending,
      notifications: notes && Array.isArray(notes.notifications) ? notes.notifications : state.notifications,
      unread: notes && typeof notes.unread === 'number' ? notes.unread : state.unread,
      loaded: true,
    };
    notify();
    return getShareCenterState();
  })();
  try {
    return await inflight;
  } finally {
    inflight = null;
  }
}

/** 仅测试用：清空状态。 */
export function __resetShareCenterForTest() {
  state = { ...EMPTY };
  storeRef = null;
  inflight = null;
  notify();
}

function roleText(role) {
  return role === 'write' ? t('share.role.write') : t('share.role.read');
}

/** 按通知类型生成中文文案（存储层不拼文案）。 */
export function notificationText(note) {
  if (!note || !note.type) return '';
  const params = {
    name: note.actorName || note.actorId || '',
    calendar: note.calendarName || note.calendarId || '',
    role: roleText(note.role),
    title: note.objectTitle || t('notify.untitled'),
  };
  const key = `notify.type.${note.type}`;
  const text = t(key, params);
  return text === key ? t('notify.type.unknown') : text;
}

function transferTarget(record, store) {
  if (record.kind === 'event') {
    const ev = store && typeof store.getEvent === 'function' ? store.getEvent(record.uid) : null;
    return t('share.transfer.eventTarget', { title: (ev && ev.title) || record.uid || '' });
  }
  const cals = store && typeof store.getCalendars === 'function' ? store.getCalendars() : [];
  const cal = cals.find((item) => item.id === record.calendarId);
  return t('share.transfer.calendarTarget', { calendar: (cal && cal.displayName) || record.calendarId || '' });
}

/**
 * 在铃铛浮层里渲染共享中心区块（交接请求 + 通知）。
 * @param {HTMLElement} host
 * @param {{ onChanged?: () => void }} opts
 */
export function renderShareCenter(host, { onChanged } = {}) {
  if (!host) return;
  const store = storeRef;
  host.replaceChildren();
  const show = state.incoming.length > 0 || state.sending.length > 0 || state.notifications.length > 0;
  host.hidden = !show;
  if (!show || !store) return;

  const refresh = async () => {
    await refreshShareCenter();
    renderShareCenter(host, { onChanged });
    try {
      if (typeof onChanged === 'function') onChanged();
    } catch {
      /* 重绘失败不影响数据 */
    }
  };

  const afterAction = (fn, disabled, okKey, errKey) => {
    void (async () => {
      if (disabled) disabled.forEach((b) => { b.disabled = true; });
      try {
        await fn();
        toast(t(okKey), { variant: 'success' });
      } catch (err) {
        toast(friendlyError(err, t(errKey)), { variant: 'danger' });
      }
      await refresh();
    })();
  };

  // ---- 待处理的交接请求（我是接手人） ----
  if (state.incoming.length) {
    const section = el('section', { class: 'share-center__section share-center__section--transfers' });
    section.append(el('h3', { class: 'share-invites__title', text: t('share.transfers.incoming') }));
    const list = el('div', { class: 'share-invites__list share-transfers', role: 'list' });
    for (const record of state.incoming) {
      const acceptBtn = el('button', { class: 'btn btn--primary share-transfers__accept', type: 'button', text: t('share.transfer.accept') });
      const declineBtn = el('button', { class: 'btn btn--ghost share-transfers__decline', type: 'button', text: t('share.transfer.decline') });
      const text = el('span', {
        class: 'share-invites__from',
        text: t(record.kind === 'event' ? 'share.transfers.incomingEvent' : 'share.transfers.incomingCalendar', {
          name: record.fromUserId || '',
          target: transferTarget(record, store),
        }),
      });
      acceptBtn.addEventListener('click', () => {
        afterAction(() => store.acceptShareTransfer(record.id), [acceptBtn, declineBtn], 'share.transfer.accepted', 'share.error.transfer');
      });
      declineBtn.addEventListener('click', () => {
        afterAction(() => store.declineShareTransfer(record.id), [acceptBtn, declineBtn], 'share.transfer.declined', 'share.error.transfer');
      });
      list.append(el('div', { class: 'share-invites__row share-transfers__row', role: 'listitem', dataset: { transfer: record.id } }, [
        el('div', { class: 'share-invites__text' }, [text]),
        el('div', { class: 'share-invites__actions' }, [acceptBtn, declineBtn]),
      ]));
    }
    section.append(list);
    host.append(section);
  }

  // ---- 我发出的待处理交接（可撤回） ----
  if (state.sending.length) {
    const section = el('section', { class: 'share-center__section share-center__section--sending' });
    section.append(el('h3', { class: 'share-invites__title', text: t('share.transfers.sending') }));
    const list = el('div', { class: 'share-invites__list share-transfers', role: 'list' });
    for (const record of state.sending) {
      const withdrawBtn = el('button', { class: 'btn btn--ghost share-transfers__withdraw', type: 'button', text: t('share.transfer.withdraw') });
      withdrawBtn.addEventListener('click', () => {
        afterAction(() => store.withdrawShareTransfer(record.id), [withdrawBtn], 'share.transfer.withdrawnOk', 'share.error.transfer');
      });
      list.append(el('div', { class: 'share-invites__row share-transfers__row', role: 'listitem', dataset: { transfer: record.id } }, [
        el('div', { class: 'share-invites__text' }, [
          el('span', {
            class: 'share-invites__from',
            text: t('share.transfers.sendingLine', {
              to: record.toUserId || '',
              target: transferTarget(record, store),
            }),
          }),
        ]),
        el('div', { class: 'share-invites__actions' }, [withdrawBtn]),
      ]));
    }
    section.append(list);
    host.append(section);
  }

  // ---- 通知 ----
  if (state.notifications.length) {
    const section = el('section', { class: 'share-center__section share-center__section--notify' });
    const titleRow = el('div', { class: 'share-notify__head' }, [
      el('h3', { class: 'share-invites__title', text: t('notify.title') }),
    ]);
    const markAll = el('button', {
      class: 'btn btn--ghost share-notify__read-all',
      type: 'button',
      text: t('notify.markAll'),
      hidden: !(state.unread > 0),
    });
    markAll.addEventListener('click', () => {
      afterAction(() => store.readNotifications(null), [markAll], 'notify.markedAll', 'notify.error');
    });
    titleRow.append(markAll);
    section.append(titleRow);
    const list = el('div', { class: 'share-notify__list', role: 'list' });
    for (const note of state.notifications.slice(0, 30)) {
      const row = el('div', {
        class: `share-notify__row${note.read === true ? '' : ' share-notify__row--unread'}`,
        role: 'listitem',
        dataset: { notify: note.id, type: note.type },
      });
      row.append(el('span', { class: 'share-notify__text', text: notificationText(note) }));
      if (note.read !== true) {
        const markBtn = el('button', {
          class: 'btn btn--ghost share-notify__read',
          type: 'button',
          text: t('notify.markOne'),
          'aria-label': t('notify.markOneFor', { text: notificationText(note) }),
        });
        markBtn.addEventListener('click', () => {
          afterAction(() => store.readNotifications([note.id]), [markBtn], 'notify.markedOne', 'notify.error');
        });
        row.append(markBtn);
      }
      list.append(row);
    }
    section.append(list);
    host.append(section);
  }
}
