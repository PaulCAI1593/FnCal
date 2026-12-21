/**
 * 1.0.17（用户 2026-12-19 m01571、m01728、m01738）：
 *  1. 新建事件从共享日历改选「我的日历」：参与者字段隐藏，保存不带共享预填成员；
 *  2. 从「我的日历」改选共享日历：参与者字段显示，但不重新预填（只在首次打开时预填一次）；
 *  3. 共享日历之间改选：不沿用旧日历的预填成员，也不重新预填；用户自己加的参与者保留；
 *  4. 等账号列表期间改选日历：账号列表回来时不得把共享成员写进新日历；
 *  5. 首次确认后的已有事件：从共享日历改选「我的日历」→ 成为我的日历里的共享日程，
 *     参与者字段继续显示，参与者保留并随保存写入；
 *  6. 编辑「我的日历」里自带参与者的已有事件（共享日程）：参与者字段显示，参与者保留。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createEventModal } from '../src/js/modal.js';

afterEach(() => {
  document.querySelector('form.modal')?.remove();
  document.body.replaceChildren();
});

const at = (month, day) => new Date(2026, month - 1, day, 9, 0, 0, 0).getTime();
const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async () => {
  await tick();
  await tick();
  await tick();
};

const mineCal = () => ({ id: 'mine', displayName: '我的日历', color: 'blue', type: 'vevent' });
const ownerShared = (id = 'proj', displayName = '项目排期', uid = 'u-a', name = '小甲') => ({
  id,
  displayName,
  color: 'teal',
  type: 'vevent',
  shares: [{ uid, role: 'write' }],
});
const guestShared = () => ({
  id: 'team',
  displayName: '团队日历',
  color: 'orange',
  type: 'vevent',
  shared: true,
  sharedBy: '管理员',
  ownerId: 'u-owner',
  role: 'write',
});

const USERS = [
  { id: 'u-a', displayName: '小甲' },
  { id: 'u-b', displayName: '测试' },
];

function makeStore(cals, opts = {}) {
  const saves = [];
  const store = {
    saves,
    getCalendars: () => cals,
    getCalendar: (id) => cals.find((c) => c.id === id) || null,
    getEvent: () => opts.event || null,
    getTask: () => null,
    getTasks: () => [],
    getTaskCalendars: () => [{ id: 'tasks', displayName: '任务', type: 'vtodo' }],
    getSettings: () => ({
      categoryNames: {},
      weekStartsOn: 1,
      defaultCalendarId: opts.defaultCalendarId || cals[0].id,
    }),
    isCalendarVisible: () => true,
    isCalendarWritable: () => true,
    listShareUsers: opts.listShareUsers || (async () => USERS),
    saveEvent: async (e) => {
      saves.push(e);
      return e;
    },
    saveTask: async (t) => t,
    deleteTask: async () => {},
    applyOutOfOffice: async () => ({ declined: [], undo() {} }),
  };
  return store;
}

const me = { id: 'u-me', email: '', displayName: '管理员' };

const guestsField = () => document.querySelector('.modal--editor .guests')?.closest('.field');
const chipTexts = () =>
  [...document.querySelectorAll('.modal--editor .guest-chip')].map((c) => c.textContent.trim());
const guestList = () =>
  [...document.querySelectorAll('.modal--editor .guest-chip')].map((c) => c.textContent.trim());
const openCalList = () => document.querySelector('.modal--editor .cal-select__trigger').click();
const pickCal = (id) =>
  document
    .querySelector(`.modal--editor .cal-select__list .cal-select__item[data-calendar-id="${id}"]`)
    .click();

async function openEditor(modal, start = at(12, 20)) {
  modal.openNew({ start });
  await settle();
}

async function submit(name = '改选测试') {
  document.querySelector('input[aria-label="事件标题"]').value = name;
  document.querySelector('form.modal').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await settle();
}

function addLocalName(name) {
  document.querySelector('.modal--editor .guests__add').click();
  const input = document.querySelector('input[aria-label="添加参与者"]');
  input.value = name;
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
}

describe('1.0.17 改选日历后的参与者显隐', () => {
  it('共享日历新建 → 改选我的日历：参与者字段隐藏，保存不带共享预填成员', async () => {
    const store = makeStore([ownerShared(), mineCal()], { defaultCalendarId: 'proj' });
    const modal = createEventModal({ store, user: me });
    await openEditor(modal);
    expect(guestsField().style.display).not.toBe('none');
    expect(chipTexts().join('|')).toContain('小甲');

    openCalList();
    pickCal('mine');
    await tick();
    expect(guestsField().style.display).toBe('none');
    expect(chipTexts()).toEqual([]);

    await submit();
    expect(store.saves.length).toBe(1);
    expect(store.saves[0].calendarId).toBe('mine');
    expect(store.saves[0].guests).toEqual([]);
    modal.close();
  });

  it('我的日历新建 → 改选共享日历：参与者字段显示，但不重新预填（只在首次打开时预填）', async () => {
    const store = makeStore([mineCal(), ownerShared()], { defaultCalendarId: 'mine' });
    const modal = createEventModal({ store, user: me });
    await openEditor(modal);
    expect(guestsField().style.display).toBe('none');

    openCalList();
    pickCal('proj');
    await settle();
    expect(guestsField().style.display).not.toBe('none');
    expect(chipTexts()).toEqual([]);

    // 字段可用：自己加的人照常保存。
    addLocalName('张三');
    expect(chipTexts().join('|')).toContain('张三');
    await submit();
    expect(store.saves.length).toBe(1);
    expect(store.saves[0].calendarId).toBe('proj');
    expect(store.saves[0].guests.map((g) => g.name)).toEqual(['张三']);
    modal.close();
  });

  it('共享日历之间改选：不沿用旧日历的预填，也不重新预填；用户自己加的人保留', async () => {
    const store = makeStore([ownerShared(), ownerShared('proj2', '项目二', 'u-b', '测试')], {
      defaultCalendarId: 'proj',
    });
    const modal = createEventModal({ store, user: me });
    await openEditor(modal);
    expect(chipTexts().join('|')).toContain('小甲');
    addLocalName('张三');

    openCalList();
    pickCal('proj2');
    await settle();
    expect(guestsField().style.display).not.toBe('none');
    const texts = chipTexts().join('|');
    expect(texts).toContain('张三');
    expect(texts).not.toContain('小甲');
    expect(texts).not.toContain('测试');
    modal.close();
  });

  it('等账号列表期间改选我的日历：账号列表回来不得把共享成员写进个人日历', async () => {
    let resolveUsers;
    const pending = new Promise((r) => {
      resolveUsers = r;
    });
    const store = makeStore([ownerShared(), mineCal()], {
      defaultCalendarId: 'proj',
      listShareUsers: () => pending,
    });
    const modal = createEventModal({ store, user: me });
    await openEditor(modal);
    expect(chipTexts()).toEqual([]);

    openCalList();
    pickCal('mine');
    await tick();
    expect(guestsField().style.display).toBe('none');

    resolveUsers(USERS);
    await settle();
    expect(chipTexts()).toEqual([]);

    await submit();
    expect(store.saves.length).toBe(1);
    expect(store.saves[0].calendarId).toBe('mine');
    expect(store.saves[0].guests).toEqual([]);
    modal.close();
  });

  it('首次确认后的已有事件：从共享日历改选我的日历 → 成为共享日程，参与者保留显示', async () => {
    const event = {
      id: 'e-open',
      title: '已有事件',
      start: at(12, 20),
      end: at(12, 20) + 3_600_000,
      calendarId: 'proj',
      organizer: { uid: 'u-me', name: '管理员' },
      guests: [{ email: 'ada@x.com', status: 'accepted' }],
    };
    const store = makeStore([ownerShared(), mineCal()], { defaultCalendarId: 'proj', event });
    const modal = createEventModal({ store, user: me });
    modal.openEdit(event);
    await settle();
    expect(chipTexts().join('|')).toContain('ada@x.com');

    openCalList();
    pickCal('mine');
    await settle();
    expect(guestsField().style.display).not.toBe('none');
    expect(chipTexts().join('|')).toContain('ada@x.com');

    await submit();
    expect(store.saves.length).toBe(1);
    expect(store.saves[0].calendarId).toBe('mine');
    expect(store.saves[0].guests.map((g) => g.email)).toEqual(['ada@x.com']);
    modal.close();
  });

  it('编辑我的日历里自带参与者的已有事件：按共享日程显示参与者字段', async () => {
    const event = {
      id: 'e-mine-shared',
      title: '我的共享日程',
      start: at(12, 21),
      end: at(12, 21) + 3_600_000,
      calendarId: 'mine',
      organizer: { uid: 'u-me', name: '管理员' },
      guests: [{ email: 'ada@x.com', status: 'accepted' }],
    };
    const store = makeStore([mineCal(), ownerShared()], { defaultCalendarId: 'mine', event });
    const modal = createEventModal({ store, user: me });
    modal.openEdit(event);
    await settle();
    expect(guestsField().style.display).not.toBe('none');
    expect(chipTexts().join('|')).toContain('ada@x.com');

    addLocalName('张三');
    expect(chipTexts().join('|')).toContain('张三');
    await submit();
    expect(store.saves.length).toBe(1);
    expect(store.saves[0].calendarId).toBe('mine');
    expect(store.saves[0].guests.map((g) => g.email || g.name)).toEqual(['ada@x.com', '张三']);
    modal.close();
  });
});
