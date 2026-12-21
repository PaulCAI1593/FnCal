/**
 * 1.0.11（用户 2026-12-06 m01387）：
 *  1. 参与者输入行独占一行、与下方输入框左右对齐（CSS 层，这里断言样式口径）；
 *  2. 真实账号的名称前加 `@`；
 *  3. 账号胶囊尾部换成三角菜单（转让发起人 / 权限设置 / 删除），普通名字仍是 ✕；
 *  4. 普通名字不显示「已接受」、也没有三角菜单；
 *  5. 转让发起人、逐人权限能被保存（organizer.uid / guests[].role）。
 */
import { afterEach, describe, expect, it } from 'vitest';

import { normalizeEvent } from '../src/js/store.js';

afterEach(() => {
  document.body.innerHTML = '';
});

const at = (month, day) => new Date(2026, month - 1, day, 9, 0, 0, 0).getTime();

function makeStore(cal) {
  return {
    getCalendars: () => [cal],
    getCalendar: () => cal,
    getEvent: () => null,
    getTasks: () => [],
    getSettings: () => ({ categoryNames: {}, weekStartsOn: 1, defaultCalendarId: cal.id }),
    isCalendarVisible: () => true,
    isCalendarWritable: () => true,
    listShareUsers: async () => [{ id: 'u-b', displayName: '测试' }],
    saveEvent: async (e) => e,
  };
}

const sharedCal = () => ({
  id: 'proj',
  displayName: '项目排期',
  color: 'blue',
  type: 'vevent',
  shares: [{ uid: 'u-b', role: 'read' }],
});

const me = { id: 'u-me', email: '', displayName: '管理员' };

// 用户 2026-12-06：转让发起人只在「共享日程」（个人日历里单独共享出去的日程）
// 出现；共享日历是整本日历共享，发起人只能整本转让，日程里不提供这一项。
const personalCal = () => ({
  id: 'mine',
  displayName: '我的日历',
  color: 'violet',
  type: 'vevent',
});
const personalEvent = (minute = 12) => ({
  id: 'e-share',
  title: '共享日程',
  start: at(12, minute),
  end: at(12, minute) + 3_600_000,
  calendarId: 'mine',
  organizer: { uid: 'u-me', name: '管理员' },
  guests: [{ email: '', uid: 'u-b', name: '测试', status: 'needs-action' }],
});

const tick = () => new Promise((r) => setTimeout(r, 0));
const chipByText = (text) =>
  [...document.querySelectorAll('.guest-chip')].find((c) => c.textContent.includes(text));

const openChipMenu = (chip) => chip.querySelector('.guest-chip__menu').click();
const menuItems = () => [...document.querySelectorAll('.ctx-menu__item')];
// 带子菜单的父项右侧会追加一个「›」，所以按前缀匹配。
const menuPick = (label) =>
  menuItems().find((b) => b.textContent.trim().startsWith(label)).click();

const addLocalName = (name) => {
  document.querySelector('.guests__add').click();
  const input = document.querySelector('input[aria-label="添加参与者"]');
  input.value = name;
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
};

async function save(modal) {
  document.querySelector('input[aria-label="事件标题"]').value = '共享测试';
  const form = document.querySelector('form.modal');
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await tick();
  await tick();
}

describe('1.0.11 参与者：@ 前缀与三角菜单', () => {
  it('真实账号的名称前加 @，尾部是三角菜单而不是 ✕', async () => {
    const { createEventModal } = await import('../src/js/modal.js');
    // 1.0.19：共享日历的本地账号成员锁定（无菜单）；个人日历里账号参与者仍是菜单。
    const modal = createEventModal({ store: makeStore(personalCal()), user: me });
    modal.openEdit(personalEvent(8));
    await tick();
    await tick();

    const chip = chipByText('测试');
    expect(chip).toBeTruthy();
    expect(chip.textContent.trim().startsWith('@测试')).toBe(true);
    expect(chip.classList.contains('guest-chip--user')).toBe(true);
    expect(chip.querySelector('.guest-chip__menu')).toBeTruthy();
    expect(chip.querySelector('.guest-chip__x')).toBeNull();
    modal.close();
  });

  it('普通名字不加 @、不显示状态、仍是 ✕', async () => {
    const { createEventModal } = await import('../src/js/modal.js');
    const modal = createEventModal({ store: makeStore(sharedCal()), user: me });
    modal.openNew({ start: at(12, 9) });
    addLocalName('张三');

    const chip = chipByText('张三');
    expect(chip).toBeTruthy();
    expect(chip.classList.contains('guest-chip--name')).toBe(true);
    expect(chip.textContent.trim().startsWith('@')).toBe(false);
    expect(chip.querySelector('.guest-chip__status')).toBeNull();
    expect(chip.querySelector('.guest-chip__menu')).toBeNull();
    expect(chip.querySelector('.guest-chip__x')).toBeTruthy();
    modal.close();
  });

  it('账号胶囊菜单里有转让发起人 / 权限设置 / 移除参与者', async () => {
    const { createEventModal } = await import('../src/js/modal.js');
    const modal = createEventModal({ store: makeStore(personalCal()), user: me });
    modal.openEdit(personalEvent(10));
    await tick();
    await tick();

    openChipMenu(chipByText('测试'));
    const labels = menuItems().map((b) => b.textContent.trim().replace('›', '').trim());
    expect(labels).toContain('转让发起人');
    expect(labels).toContain('权限设置');
    expect(labels).toContain('移除参与者');
    modal.close();
  });

  it('权限设置子菜单用「读写 / 只读」，不说「可编辑」', async () => {
    const { createEventModal } = await import('../src/js/modal.js');
    const modal = createEventModal({ store: makeStore(personalCal()), user: me });
    modal.openEdit(personalEvent(10));
    await tick();
    await tick();

    openChipMenu(chipByText('测试'));
    menuPick('权限设置');
    // 当前档位右侧会追加一个「✓」，按前缀判断。
    const labels = menuItems().map((b) => b.textContent.trim());
    expect(labels.some((l) => l.startsWith('读写'))).toBe(true);
    expect(labels.some((l) => l.startsWith('只读'))).toBe(true);
    expect(labels.some((l) => l.includes('可编辑'))).toBe(false);
    modal.close();
  });

  it('权限设置 → 只读，随事件保存为 guests[].role', async () => {
    let saved = null;
    const store = makeStore(personalCal());
    store.saveEvent = async (e) => {
      saved = e;
      return e;
    };
    const { createEventModal } = await import('../src/js/modal.js');
    const modal = createEventModal({ store, user: me });
    modal.openEdit(personalEvent(11));
    await tick();
    await tick();

    openChipMenu(chipByText('测试'));
    menuPick('权限设置');
    menuPick('只读');
    await save(modal);

    const row = saved.guests.find((g) => g.uid === 'u-b');
    expect(row.role).toBe('read');
    modal.close();
  });

  it('转让发起人 → 发出交接请求，保存不改 organizer 与状态', async () => {
    let saved = null;
    const store = makeStore(personalCal());
    store.createEventShareTransfer = vi.fn(async () => ({ ok: true }));
    store.saveEvent = async (e) => {
      saved = e;
      return e;
    };
    const { createEventModal } = await import('../src/js/modal.js');
    const modal = createEventModal({ store, user: me });
    modal.openEdit(personalEvent(12));
    await tick();
    await tick();

    openChipMenu(chipByText('测试'));
    menuPick('转让发起人');
    await tick();
    await save(modal);

    expect(store.createEventShareTransfer).toHaveBeenCalledWith('mine', 'e-share', 'u-b');
    // 1.0.19 G7：对方同意前不生效，保存不会改 organizer，也不把人标记为已接受。
    expect(saved.organizer).toEqual({ uid: 'u-me', name: '管理员' });
    expect(saved.guests.find((g) => g.uid === 'u-me')).toBeUndefined();
    const next = saved.guests.find((g) => g.uid === 'u-b');
    expect(next.status).toBe('needs-action');
    modal.close();
  });
  it('共享日历里只打 @ 不出账号候选，提示「没有可加的账号」', async () => {
    const { createEventModal } = await import('../src/js/modal.js');
    const store = makeStore(sharedCal());
    store.listShareUsers = async () => [
      { id: 'u-b', displayName: '测试' },
      { id: 'u-c', displayName: '周敏' },
    ];
    const modal = createEventModal({ store, user: me });
    modal.openNew({ start: at(12, 19) });
    await tick();
    await tick();

    document.querySelector('.guests__add').click();
    const input = document.querySelector('input[aria-label="添加参与者"]');
    input.focus();
    input.value = '@';
    for (let i = 0; i < 20 && !document.querySelector('.text-suggest__empty'); i += 1) {
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 5));
    }
    // 1.0.19 §4.2：共享日历的本地账号参与者只能是日历成员（锁定胶囊），不再给账号候选。
    expect(document.querySelector('.text-suggest__option')).toBeNull();
    const hint = document.querySelector('.text-suggest__empty');
    expect(hint).toBeTruthy();
    expect(hint.textContent).toContain('没有可加的账号');
    modal.close();
  });

  it('账号都已加入时，@ 给出「没有可加的账号」提示，不是静默关闭', async () => {
    const { createEventModal } = await import('../src/js/modal.js');
    const store = makeStore(sharedCal());
    // 设备上只有一位其他账号，而且已经在共享成员里 → 没有可加的候选。
    store.listShareUsers = async () => [{ id: 'u-b', displayName: '测试' }];
    const modal = createEventModal({ store, user: me });
    modal.openNew({ start: at(12, 23) });
    await tick();
    await tick();

    document.querySelector('.guests__add').click();
    const input = document.querySelector('input[aria-label="添加参与者"]');
    input.value = '@';
    for (let i = 0; i < 20 && !document.querySelector('.text-suggest__empty'); i += 1) {
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 5));
    }

    const hint = document.querySelector('.text-suggest__empty');
    expect(hint).toBeTruthy();
    expect(hint.textContent).toContain('没有可加的账号');
    expect(document.querySelector('.text-suggest__option')).toBeNull();
    modal.close();
  });

  it('共享日历的本地账号参与者锁定：没有菜单、也没有 ✕', async () => {
    const { createEventModal } = await import('../src/js/modal.js');
    const modal = createEventModal({ store: makeStore(sharedCal()), user: me });
    modal.openNew({ start: at(12, 21) });
    await tick();
    await tick();

    const chip = chipByText('测试');
    expect(chip).toBeTruthy();
    expect(chip.querySelector('.guest-chip__menu')).toBeNull();
    expect(chip.querySelector('.guest-chip__x')).toBeNull();
    modal.close();
  });

  it('转让请求发出后，对方仍是普通账号参与者，仍可改权限（个人日历）', async () => {
    let saved = null;
    const store = makeStore(personalCal());
    store.createEventShareTransfer = vi.fn(async () => ({ ok: true }));
    store.saveEvent = async (e) => {
      saved = e;
      return e;
    };
    const { createEventModal } = await import('../src/js/modal.js');
    const modal = createEventModal({ store, user: me });
    modal.openEdit(personalEvent(13));
    await tick();
    await tick();

    openChipMenu(chipByText('测试'));
    menuPick('转让发起人');
    await tick();

    // 1.0.19 G7：请求式交接，同意前“测试”仍是普通账号参与者（个人日历未锁定）。
    expect(store.createEventShareTransfer).toHaveBeenCalledWith('mine', 'e-share', 'u-b');
    const guestChip = [...document.querySelectorAll('.guest-chip--user')].find((c) =>
      c.textContent.includes('测试'),
    );
    expect(guestChip.textContent).not.toContain('组织者');
    expect(guestChip.textContent.trim().startsWith('@测试')).toBe(true);
    expect(guestChip.querySelector('.guest-chip__menu')).toBeTruthy();

    openChipMenu(guestChip);
    const labels = menuItems().map((b) => b.textContent.trim().replace('›', '').trim());
    expect(labels).toContain('权限设置');
    expect(labels).toContain('转让发起人');
    expect(labels).toContain('移除参与者');

    menuPick('权限设置');
    menuPick('只读');
    await save(modal);

    expect(saved.organizer).toEqual({ uid: 'u-me', name: '管理员' });
    const row = saved.guests.find((g) => g.uid === 'u-b');
    expect(row.role).toBe('read');
    modal.close();
  });
});

describe('1.0.11 数据层：逐人权限与本地账号组织者不被丢掉', () => {
  it('normalizeEvent 保留 guests[].role 与 organizer.uid', () => {
    const ev = normalizeEvent({
      id: 'e1',
      title: 'x',
      start: at(12, 1),
      end: at(12, 1) + 3_600_000,
      organizer: { uid: 'u-b', name: '测试' },
      guests: [
        { email: '', uid: 'u-b', name: '测试', status: 'accepted', role: 'read' },
        { email: '', name: '张三', status: 'accepted' },
      ],
    });
    expect(ev.organizer).toEqual({ uid: 'u-b', name: '测试' });
    expect(ev.guests[0].role).toBe('read');
    expect(ev.guests[1].role).toBeUndefined();
  });

  it('没有邮箱也没有 uid 的 organizer 仍按没有组织者处理', () => {
    const ev = normalizeEvent({
      id: 'e2',
      title: 'y',
      start: at(12, 2),
      end: at(12, 2) + 3_600_000,
      organizer: { name: '无名' },
    });
    expect(ev.organizer).toBeNull();
  });
});
