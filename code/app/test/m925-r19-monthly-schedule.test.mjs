/**
 * 0.9.25 R19：自动备份周期新增「每月」
 *
 * 口径：每月在同一日同一时刻跑；锚日 = 保存这份设置的那天（settings.updatedAt）。
 * 当月没有该日时回落当月最后一天（31 日 → 2 月 28/29）。
 */
import assert from 'node:assert/strict';
import {
  normalizeSettings,
  validateSettingsPatch,
  scheduleIntervalMs,
  nextRunAt,
  nextRunAtAfter,
  catchupState,
} from '../lib/backup-settings.mjs';

let pass = 0;
let fail = 0;
function ok(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`ok   ${name}`);
  } catch (err) {
    fail += 1;
    console.log(`FAIL ${name}: ${err && err.message}`);
  }
}

const local = (y, m, d, hh = 3, mm = 30) => new Date(y, m - 1, d, hh, mm, 0, 0).toISOString();
const settings = (kind, updatedAt) => normalizeSettings({
  enabled: true,
  schedule: { kind, time: '03:30', weekday: 1, everyDays: 3 },
  updatedAt,
});

ok('R19-B1 normalize 接受 monthly 并保留钟点', () => {
  const s = normalizeSettings({ schedule: { kind: 'monthly', time: '04:10' } });
  assert.equal(s.schedule.kind, 'monthly');
  assert.equal(s.schedule.time, '04:10');
  // 不改默认值
  assert.equal(s.schedule.weekday, 1);
  assert.equal(s.schedule.everyDays, 3);
});

ok('R19-B2 校验接受 monthly、拒绝未知周期', () => {
  assert.doesNotThrow(() => validateSettingsPatch({ schedule: { kind: 'monthly' } }));
  assert.throws(() => validateSettingsPatch({ schedule: { kind: 'yearly' } }), /周期只能是/);
});

ok('R19-B3 31 日锚点在 2 月回落月末（2026 非闰年 → 28 日）', () => {
  const s = settings('monthly', local(2026, 1, 31, 10, 0));
  const next = nextRunAt(s, new Date(2026, 1, 1, 0, 0));
  assert.equal(next, local(2026, 2, 28));
});

ok('R19-B4 15 日锚点每月 15 日同一时刻', () => {
  const s = settings('monthly', local(2026, 1, 15, 10, 0));
  const next = nextRunAt(s, new Date(2026, 1, 20, 9, 0));
  assert.equal(next, local(2026, 3, 15));
});

ok('R19-B5 当月未到点：本月同一天', () => {
  const s = settings('monthly', local(2026, 1, 15, 10, 0));
  assert.equal(nextRunAt(s, new Date(2026, 1, 2, 0, 0)), local(2026, 2, 15));
});

ok('R19-B6 已过点：跳到下个月', () => {
  const s = settings('monthly', local(2026, 1, 15, 10, 0));
  assert.equal(nextRunAt(s, new Date(2026, 1, 15, 4, 0)), local(2026, 3, 15));
});

ok('R19-B7 nextRunAtAfter 从上次成功推下一个月（31 → 2/28）', () => {
  const s = settings('monthly', local(2026, 1, 31, 10, 0));
  const next = nextRunAtAfter(s, local(2026, 1, 31), new Date(2026, 1, 1));
  assert.equal(next, local(2026, 2, 28));
});

ok('R19-B8 catchupState 月度：未到不跑、过点跑一次、跨两月算补跑', () => {
  const s = settings('monthly', local(2026, 1, 15, 10, 0));
  const status = { lastSuccessAt: local(2026, 1, 15) };
  const before = catchupState(s, status, new Date(2026, 1, 14, 0, 0).getTime());
  assert.equal(before.due, false);
  assert.equal(before.dueAt, new Date(local(2026, 2, 15)).getTime());
  const due = catchupState(s, status, new Date(2026, 1, 16, 0, 0).getTime());
  assert.equal(due.due, true);
  assert.equal(due.catchup, false);
  const catchup = catchupState(s, status, new Date(2026, 2, 20, 0, 0).getTime());
  assert.equal(catchup.due, true);
  assert.equal(catchup.catchup, true);
});

ok('R19-B9 scheduleIntervalMs monthly 落在 28–31 天', () => {
  const s = settings('monthly', local(2026, 1, 31, 10, 0));
  const ms = scheduleIntervalMs(s);
  const days = ms / (24 * 60 * 60 * 1000);
  assert.ok(days >= 28 && days <= 31, `days=${days}`);
});

ok('R19-B10 daily/weekly/everyNDays 不回归', () => {
  assert.equal(scheduleIntervalMs(normalizeSettings({ schedule: { kind: 'daily' } })), 24 * 60 * 60 * 1000);
  assert.equal(scheduleIntervalMs(normalizeSettings({ schedule: { kind: 'weekly' } })), 7 * 24 * 60 * 60 * 1000);
  assert.equal(scheduleIntervalMs(normalizeSettings({ schedule: { kind: 'everyNDays', everyDays: 3 } })), 3 * 24 * 60 * 60 * 1000);
});

console.log(`SUMMARY: pass=${pass} fail=${fail}`);
if (fail) process.exitCode = 1;
