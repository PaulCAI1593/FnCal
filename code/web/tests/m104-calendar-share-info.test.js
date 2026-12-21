/**
 * 1.0.0 P1（用户 2026-12-06）：日历设置里的共享内容。
 *
 * 发起人侧：显示「已共享给」名单（此时后端给 shares: [{uid, role}]）。
 * 参与者侧：显示「发起人 / 我的权限」。
 * 自己的普通日历：两者都不显示。
 */
import { describe, it, expect, afterEach } from 'vitest';

import { openCalendarSettings } from '../src/js/calendar-dialog.js';

afterEach(() => {
  document.body.replaceChildren();
});

const modal = () => document.querySelector('.dialog-scrim .modal');

const base = { id: 'cal-1', displayName: '共享', color: 'indigo', description: '' };

describe('日历设置里的共享信息', () => {
  it('发起人侧显示「已共享给」与每人的权限', () => {
    openCalendarSettings({
      calendar: { ...base, shares: [{ uid: 'u-b', role: 'read' }, { uid: 'u-c', role: 'write' }] },
    });
    const node = modal();
    expect(node.textContent).toContain('已共享给');
    // 名字尚未换成显示名时先显示 uid，不出现空白行。
    expect(node.textContent).toContain('u-b');
    expect(node.textContent).toContain('只读');
    expect(node.textContent).toContain('读写');
  });

  it('参与者侧显示「发起人 / 我的权限」', () => {
    openCalendarSettings({
      calendar: { ...base, shared: true, sharedBy: '管理员', role: 'read' },
    });
    const text = modal().textContent;
    expect(text).toContain('发起人');
    expect(text).toContain('管理员');
    expect(text).toContain('我的权限');
    expect(text).toContain('只读');
  });

  it('自己的普通日历不显示共享信息块', () => {
    openCalendarSettings({ calendar: { ...base } });
    const text = modal().textContent;
    expect(text).not.toContain('已共享给');
    expect(text).not.toContain('我的权限');
  });
});
