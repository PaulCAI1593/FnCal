/**
 * 1.0.0 P1（用户 2026-12-06 选方案 1）：共享日历里新建日程时，参与者默认带上
 * 共享成员；本地账号只存名称、不写邮箱，导出 ICS 不写 ATTENDEE。
 */
import { describe, it, expect } from 'vitest';

import { guestLabel, sharedMemberRows } from '../src/js/lib/shared-members.js';

const USERS = [
  { id: 'u-owner', displayName: '管理员' },
  { id: 'u-b', displayName: 'test2' },
  { id: 'u-c', displayName: '张三' },
];

describe('共享成员预填', () => {
  it('发起人侧：按 shares 顺序预填已接受的人，名称查用户名单', () => {
    const cal = { id: 'c1', shares: [{ uid: 'u-b', role: 'read' }, { uid: 'u-c', role: 'write' }] };
    expect(sharedMemberRows(cal, USERS)).toEqual([
      { uid: 'u-b', name: 'test2', status: 'accepted' },
      { uid: 'u-c', name: '张三', status: 'accepted' },
    ]);
  });

  it('参与者侧：只预填发起人一条', () => {
    const cal = { id: 'c2', shared: true, sharedBy: '管理员', ownerId: 'u-owner', role: 'read' };
    expect(sharedMemberRows(cal, USERS)).toEqual([
      { uid: 'u-owner', name: '管理员', status: 'accepted' },
    ]);
  });

  it('自己的普通日历：不预填', () => {
    expect(sharedMemberRows({ id: 'own' }, USERS)).toEqual([]);
    expect(sharedMemberRows({ id: 'own', shares: [] }, USERS)).toEqual([]);
    expect(sharedMemberRows(null, USERS)).toEqual([]);
  });

  it('名单里查不到名字的人跳过，不写 uid 当显示名', () => {
    const cal = { id: 'c3', shares: [{ uid: 'u-gone', role: 'read' }] };
    expect(sharedMemberRows(cal, USERS)).toEqual([]);
  });

  it('预填的条目不写邮箱（导出不写 ATTENDEE）', () => {
    const cal = { id: 'c1', shares: [{ uid: 'u-b', role: 'read' }] };
    const rows = sharedMemberRows(cal, USERS);
    expect(rows.every((row) => row.email === undefined)).toBe(true);
    expect(rows.every((row) => row.uid && row.name)).toBe(true);
  });

  it('参与者行显示名：有邮箱用「名称 — 邮箱」，本地账号只显示名称', () => {
    expect(guestLabel({ email: 'a@b.c', name: '李四' })).toBe('李四 — a@b.c');
    expect(guestLabel({ email: 'a@b.c' })).toBe('a@b.c');
    expect(guestLabel({ uid: 'u-b', name: 'test2' })).toBe('test2');
    // 1.0.24：查不到显示名时不把 uid 直接露出来，给尾号占位。
    expect(guestLabel({ uid: 'u-b' })).toBe('未知用户（尾号 u-b）');
    expect(guestLabel({ uid: 'u-b' }, USERS)).toBe('test2');
    expect(guestLabel(null)).toBe('');
  });
});
