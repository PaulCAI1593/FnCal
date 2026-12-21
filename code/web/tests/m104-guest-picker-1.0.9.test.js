/**
 * 1.0.9（用户 2026-12-06 m00729）：
 *  1. 共享日历「参与者」里的真实账号要显示成主题色胶囊（不是灰色普通胶囊）；
 *  2. 胶囊左对齐；
 *  3. 常驻文本框改成「+」：点一次出现一行输入，回车加一个胶囊，可连续加；
 *  4. 没有邮箱的本地参与者要能存住（旧 normalizeGuests 会整条丢掉）。
 */
import { afterEach, describe, expect, it } from 'vitest';

import { normalizeEvent } from '../src/js/store.js';
import { buildAnnualCardLayout, buildAnnualReviewData } from '../src/js/lib/annual-review.js';

afterEach(() => {
  document.body.innerHTML = '';
});

const HOUR = 3_600_000;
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
    listShareUsers: async () => [],
    saveEvent: async (e) => e,
  };
}

describe('1.0.9 参与者胶囊：真实账号用主题色', () => {
  it('带 uid 的本地账号参与者 → guest-chip--user（主题色）', async () => {
    const { createEventModal } = await import('../src/js/modal.js');
    const cal = {
      id: 'proj',
      displayName: '项目排期',
      color: 'blue',
      type: 'vevent',
      shares: [{ uid: 'u-b', role: 'read' }],
    };
    const store = makeStore(cal);
    store.listShareUsers = async () => [{ id: 'u-b', displayName: '测试' }];
    const modal = createEventModal({ store, user: { email: '' } });
    modal.openNew({ start: at(12, 8) });
    await new Promise((r) => setTimeout(r, 0));

    const chips = [...document.querySelectorAll('.guest-chip')];
    expect(chips.length).toBeGreaterThan(0);
    expect(chips[0].classList.contains('guest-chip--user')).toBe(true);
    expect(chips[0].classList.contains('guest-chip--name')).toBe(false);
    expect(chips[0].textContent).toContain('测试');
    modal.close();
    document.body.innerHTML = '';
  });

  it('手打的普通名字仍是灰胶囊', async () => {
    const { createEventModal } = await import('../src/js/modal.js');
    // 普通名字只在共享日历里算参与者（1.0.5 口径），所以这里用共享日历。
    const cal = { id: 'proj2', displayName: '项目排期', color: 'blue', type: 'vevent', shares: [{ uid: 'u-x' }] };
    const modal = createEventModal({ store: makeStore(cal), user: { email: '' } });
    modal.openNew({ start: at(12, 9) });
    const plus = document.querySelector('.guests__add');
    plus.click();
    const input = document.querySelector('input[aria-label="添加参与者"]');
    input.value = '张三';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

    const chips = [...document.querySelectorAll('.guest-chip')];
    const local = chips.find((chip) => chip.textContent.includes('张三'));
    expect(local).toBeTruthy();
    expect(local.classList.contains('guest-chip--name')).toBe(true);
    modal.close();
    document.body.innerHTML = '';
  });
});

describe('1.0.9 参与者输入：加号 → 输入 → 回车加一个', () => {
  it('默认只有加号，输入框收着；点加号才出现输入并聚焦', async () => {
    const { createEventModal } = await import('../src/js/modal.js');
    const cal = { id: 'mine', displayName: '我的日历', color: 'blue', type: 'vevent' };
    const modal = createEventModal({ store: makeStore(cal), user: { email: 'me@x.com' } });
    modal.openNew({ start: at(12, 9) });
    const input = document.querySelector('input[aria-label="添加参与者"]');
    const plus = document.querySelector('.guests__add');
    expect(plus.hidden).toBe(false);
    expect(input.hidden).toBe(true);

    plus.click();
    expect(input.hidden).toBe(false);
    expect(plus.hidden).toBe(true);
    expect(document.activeElement).toBe(input);
    modal.close();
    document.body.innerHTML = '';
  });

  it('回车加一个胶囊后输入框留着，可以接着加下一个', async () => {
    const { createEventModal } = await import('../src/js/modal.js');
    const cal = { id: 'mine', displayName: '我的日历', color: 'blue', type: 'vevent' };
    const modal = createEventModal({ store: makeStore(cal), user: { email: 'me@x.com' } });
    modal.openNew({ start: at(12, 9) });
    document.querySelector('.guests__add').click();
    const input = document.querySelector('input[aria-label="添加参与者"]');

    input.value = 'ada@x.com';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(input.value).toBe('');
    expect(input.hidden).toBe(false);

    input.value = 'bob@x.com';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    const text = document.querySelector('.guests').textContent;
    expect(text).toContain('ada@x.com');
    expect(text).toContain('bob@x.com');
    modal.close();
    document.body.innerHTML = '';
  });
});

describe('1.0.9 本地参与者要能存住', () => {
  it('没有邮箱、有名字的参与者保留 uid，不再被丢掉', () => {
    const e = normalizeEvent({
      start: at(12, 1),
      end: at(12, 1) + HOUR,
      guests: [
        { email: '', name: '测试', uid: 'u-b', status: 'accepted' },
        { name: '张三', status: 'accepted' },
        { email: 'ada@x.com', name: 'Ada', status: 'accepted' },
        { email: 'not-an-email' }, // 既没邮箱也没名字：丢
        { name: '测试', status: 'accepted' }, // 同名重复：去重
      ],
    });
    expect(e.guests).toEqual([
      { email: '', name: '测试', status: 'accepted', uid: 'u-b' },
      { email: '', name: '张三', status: 'accepted' },
      { email: 'ada@x.com', name: 'Ada', status: 'accepted' },
    ]);
  });
});

describe('1.0.9 年度总结：共享日历图例用菱形', () => {
  function model(shared) {
    const events = [
      { start: at(5, 6), end: at(5, 6) + HOUR, allDay: false, title: '甲', calendarId: 'c1' },
      { start: at(5, 7), end: at(5, 7) + HOUR, allDay: false, title: '乙', calendarId: 'c2' },
    ];
    return buildAnnualReviewData({
      events,
      calendars: [
        { id: 'c1', name: '我的日历', color: '#2f5e9e' },
        { id: 'c2', name: '项目排期', color: '#8f6bd8', shares: shared ? [{ uid: 'u-b' }] : [] },
      ],
      tagOf: () => null,
      year: 2026,
      now: new Date(2026, 11, 31).getTime(),
    });
  }

  it('共享日历的图例画 diamond，自有日历仍画 arc', () => {
    const data = model(true);
    const sharedSlice = data.calendars.find((cal) => cal.id === 'c2');
    expect(sharedSlice.shared).toBe(true);
    const layout = buildAnnualCardLayout(data);
    const diamonds = layout.els.filter((item) => item.t === 'diamond');
    const arcs = layout.els.filter((item) => item.t === 'arc');
    expect(diamonds).toHaveLength(1);
    expect(diamonds[0].fill).toBe('#8f6bd8');
    // 「我的日历」那个图例仍是圆点
    expect(arcs.some((item) => item.fill === '#2f5e9e')).toBe(true);
  });

  it('没有共享时，两个图例都是圆点', () => {
    const data = model(false);
    const layout = buildAnnualCardLayout(data);
    expect(layout.els.filter((item) => item.t === 'diamond')).toHaveLength(0);
    expect(layout.els.filter((item) => item.t === 'arc')).toHaveLength(2);
  });
});
