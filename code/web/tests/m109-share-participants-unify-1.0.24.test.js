/**
 * 1.0.24 共享参与者显示统一（用户 2026-12-21 派单）：
 *  - 旧数据 name=uid 按本地账号目录解析为显示名，查不到也不露完整 uid；
 *  - 共享日程 guests 为空时仍用同一套参与者块（人数/状态/圆点）；
 *  - 编辑器胶囊与详情用同一个解析函数；
 *  - 邮箱参与者、个人日历普通日程保持现状。
 */
import { describe, it, expect, afterEach } from 'vitest';
import { createEventModal } from '../src/js/modal.js';
import { DEFAULT_SETTINGS, normalizeEvent } from '../src/js/store.js';
import { guestLabel, sharedMemberRows } from '../src/js/lib/shared-members.js';
import { flushView } from './view-flush.js';

const UID = '11111111-2222-4333-8444-555555555555';
const DIR = [
  { id: 'u-b', displayName: '小明' },
  { id: 'u-c', username: '张三' },
];

function makeStore({ calendar, listShareUsers } = {}) {
  const settings = { ...DEFAULT_SETTINGS };
  const cal = calendar || { id: 'default', displayName: '我的日历', color: 'blue', type: 'vevent' };
  return {
    getSettings: () => ({ ...settings }),
    getEvent: () => null,
    getTask: () => null,
    getCalendars: () => [cal],
    getCalendar: () => cal,
    getTaskCalendars: () => [{ id: 'tasks', displayName: '任务', type: 'vtodo' }],
    isCalendarVisible: () => true,
    listShareUsers: listShareUsers || (async () => DIR),
    saveEvent: async (e) => e,
    saveTask: async (t) => t,
    deleteTask: async () => {},
    applyOutOfOffice: async () => ({ declined: [], undo() {} }),
  };
}

const start = new Date(2026, 6, 20, 9, 0).getTime();
const baseEvent = (over = {}) => ({
  id: 'e1',
  title: '周会',
  start,
  end: start + 3_600_000,
  allDay: false,
  color: 'blue',
  reminders: [],
  calendarId: 'shared',
  guests: [],
  ...over,
});
const sharedOwnerCal = (shares = [{ uid: 'u-b', role: 'read' }, { uid: 'u-c', role: 'write' }]) => ({
  id: 'shared',
  displayName: '家庭共享',
  color: 'blue',
  type: 'vevent',
  shares,
});

describe('guestLabel 显示名解析（1.0.24）', () => {
  it('邮箱参与者保持原规则：有名称带邮箱，无名称只显示邮箱', () => {
    expect(guestLabel({ name: '李四', email: 'a@b.c' })).toBe('李四 — a@b.c');
    expect(guestLabel({ email: 'a@b.c' })).toBe('a@b.c');
  });

  it('旧数据 name=uid 按本地账号目录解析为显示名', () => {
    expect(guestLabel({ uid: UID, name: UID }, [{ id: UID, displayName: '小明' }])).toBe('小明');
    expect(guestLabel({ name: UID }, [{ id: UID, displayName: '小明' }])).toBe('小明');
    expect(guestLabel({ uid: 'u-b', name: '' }, DIR)).toBe('小明');
    expect(guestLabel({ uid: 'u-c', name: 'u-c' }, DIR)).toBe('张三');
  });

  it('目录解析不出时显示尾号占位，不露完整 uid', () => {
    expect(guestLabel({ uid: UID, name: UID }, [])).toBe('未知用户（尾号 555555）');
    expect(guestLabel({ uid: 'u-x', name: 'u-x' }, [])).toBe('未知用户（尾号 u-x）');
    expect(guestLabel({ name: UID }, [])).not.toContain(UID);
    expect(guestLabel({ uid: UID })).not.toContain(UID);
    expect(guestLabel({ uid: '', name: '' })).toBe('');
    expect(guestLabel(null)).toBe('');
  });

  it('可用 name 优先直接使用，不查目录', () => {
    expect(guestLabel({ uid: 'u-b', name: '老名字' }, DIR)).toBe('老名字');
  });

  it('sharedMemberRows 兼容 id/uid 字段与 username 显示名', () => {
    const cal = { id: 'c1', shares: [{ uid: 'u-b', role: 'read' }, { uid: 'u-c', role: 'write' }] };
    expect(sharedMemberRows(cal, [{ uid: 'u-b', displayName: '小明' }, { id: 'u-c', username: '张三' }])).toEqual([
      { uid: 'u-b', name: '小明', status: 'accepted' },
      { uid: 'u-c', name: '张三', status: 'accepted' },
    ]);
  });
});

describe('共享日程详情参与者块（1.0.24）', () => {
  let modal;

  afterEach(() => {
    if (modal) modal.close();
    modal = null;
    document.body.replaceChildren();
    localStorage.clear();
  });

  it('发起人共享日历 guests 为空：仍显示完整参与者块（人数/状态/圆点），不是灰单行', async () => {
    modal = createEventModal({
      store: makeStore({ calendar: sharedOwnerCal([{ uid: 'u-b', role: 'read' }]) }),
      user: { id: 'me', displayName: '我' },
    });
    await modal.openView(normalizeEvent(baseEvent({ guests: [] })));
    await flushView();
    const card = document.querySelector('.modal--view');
    expect(card.querySelector('.view__guests')).toBeTruthy();
    expect(card.querySelectorAll('.view__guest').length).toBe(1);
    expect(card.querySelector('.view__guest-who').textContent).toBe('小明');
    expect(card.textContent).toContain('1 位参与者');
    expect(card.textContent).toContain('1 人已接受');
    expect(card.querySelector('.view__rsvp-dot').dataset.status).toBe('accepted');
  });

  it('参与者视角（shared=true）guests 为空：显示发起人一条完整参与者块', async () => {
    modal = createEventModal({
      store: makeStore({
        calendar: {
          id: 'shared',
          displayName: '别人的共享日历',
          color: 'blue',
          type: 'vevent',
          shared: true,
          sharedBy: '管理员',
          ownerId: 'u-owner',
        },
      }),
      user: { id: 'me', displayName: '我' },
    });
    await modal.openView(normalizeEvent(baseEvent({ guests: [] })));
    await flushView();
    const card = document.querySelector('.modal--view');
    expect(card.querySelectorAll('.view__guest').length).toBe(1);
    expect(card.querySelector('.view__guest-who').textContent).toBe('管理员');
    expect(card.querySelector('.view__rsvp-dot').dataset.status).toBe('accepted');
    expect(card.textContent).toContain('1 位参与者');
  });

  it('guests 非空：旧数据 name=uid 解析为显示名，同 uid 只出现一次，状态汇总正确', async () => {
    modal = createEventModal({
      store: makeStore({ calendar: sharedOwnerCal() }),
      user: { id: 'me', displayName: '我' },
    });
    const ev = baseEvent({
      guests: [
        { uid: 'u-b', name: UID, status: 'accepted' },
        { uid: 'u-b', name: UID, status: 'accepted' },
        { uid: 'u-c', name: 'u-c', status: 'declined' },
      ],
    });
    await modal.openView(normalizeEvent(ev));
    await flushView();
    const card = document.querySelector('.modal--view');
    expect(card.textContent).not.toContain(UID);
    expect(card.querySelectorAll('.view__guest').length).toBe(2);
    expect([...card.querySelectorAll('.view__guest-who')].map((n) => n.textContent)).toEqual(['小明', '张三']);
    expect([...card.querySelectorAll('.view__rsvp-dot')].map((n) => n.dataset.status)).toEqual(['accepted', 'declined']);
    expect(card.textContent).toContain('2 位参与者');
    expect(card.textContent).toContain('1 人已接受');
    expect(card.textContent).toContain('1 人已婉拒');
  });

  it('共享日程里解析不出的旧参与者：显示尾号占位，不露完整 uid', async () => {
    modal = createEventModal({
      store: makeStore({
        calendar: sharedOwnerCal([{ uid: 'u-gone', role: 'read' }]),
        listShareUsers: async () => [],
      }),
      user: { id: 'me', displayName: '我' },
    });
    await modal.openView(normalizeEvent(baseEvent({
      guests: [{ uid: UID, name: UID, status: 'needs-action' }],
    })));
    await flushView();
    const card = document.querySelector('.modal--view');
    expect(card.textContent).not.toContain(UID);
    expect(card.querySelector('.view__guest-who').textContent).toBe('未知用户（尾号 555555）');
    expect(card.textContent).toContain('1 人待确认');
  });

  it('目录包含当前登录用户：共享成员里是自己时能解析出显示名', async () => {
    modal = createEventModal({
      store: makeStore({
        calendar: sharedOwnerCal([{ uid: 'me', role: 'write' }]),
        listShareUsers: async () => [],
      }),
      user: { id: 'me', displayName: '我自己' },
    });
    await modal.openView(normalizeEvent(baseEvent({ guests: [] })));
    await flushView();
    const card = document.querySelector('.modal--view');
    expect(card.querySelector('.view__guest-who').textContent).toBe('我自己');
  });
});

describe('编辑器参与者胶囊显示名（1.0.24）', () => {
  let modal;

  afterEach(() => {
    if (modal) modal.close();
    modal = null;
    document.body.replaceChildren();
  });

  it('旧数据 name=uid：先显示尾号占位，目录到达后自动刷新为显示名', async () => {
    let resolveUsers;
    const usersPromise = new Promise((resolve) => {
      resolveUsers = resolve;
    });
    modal = createEventModal({
      store: makeStore({
        calendar: sharedOwnerCal([{ uid: 'u-b', role: 'read' }]),
        listShareUsers: () => usersPromise,
      }),
      user: { id: 'me', displayName: '我' },
    });
    modal.openEdit(baseEvent({
      organizer: { email: 'me@x.com' },
      guests: [{ uid: 'u-b', name: 'u-b', status: 'accepted' }],
    }));
    const chipText = () => document.querySelector('.guest-chip__text')?.textContent || '';
    expect(chipText()).toBe('@未知用户（尾号 u-b）');
    resolveUsers(DIR);
    await flushView();
    expect(chipText()).toBe('@小明');
    expect(document.querySelector('.guest-chip')?.title || '').not.toContain('u-b');
  });

  it('个人日历普通日程：邮箱参与者保持「名称 — 邮箱」，无参与者时不显示参与者区块', async () => {
    modal = createEventModal({
      store: makeStore(),
      user: { id: 'me', displayName: '我', email: 'me@x.com' },
    });
    await modal.openView(normalizeEvent(baseEvent({
      calendarId: 'default',
      organizer: { email: 'me@x.com' },
      guests: [{ name: 'Ada', email: 'ada@x.com', status: 'accepted' }],
    })));
    await flushView();
    let card = document.querySelector('.modal--view');
    expect([...card.querySelectorAll('.view__guest-who')].map((n) => n.textContent)).toEqual([
      'me@x.com',
      'Ada — ada@x.com',
    ]);
    modal.close();
    await modal.openView(normalizeEvent(baseEvent({ calendarId: 'default', guests: [] })));
    await flushView();
    card = document.querySelector('.modal--view');
    expect(card.textContent).not.toContain('参与者');
    expect(card.querySelector('.view__guests')).toBeNull();
  });
});
