/**
 * 0.9.26 R25：每月备份可选「几号」
 *
 * 口径：schedule.dayOfMonth（整数 1–31）优先；缺省沿用 0.9.25 的锚日（settings.updatedAt），
 * 老配置不迁移、不改写；当月没有该日时回落当月最后一天。
 */
import assert from 'node:assert/strict';
import {
  normalizeSettings,
  validateSettingsPatch,
  nextMonthlyAt,
  monthlyDayOf,
  nextRunAt,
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
const monthly = ({ day, updatedAt, time = '03:30' } = {}) => normalizeSettings({
  enabled: true,
  schedule: {
    kind: 'monthly',
    time,
    ...(day === undefined ? {} : { dayOfMonth: day }),
  },
  ...(updatedAt ? { updatedAt } : {}),
});

ok('R25-B1 normalize 保留 1–31 的整数日期', () => {
  assert.equal(normalizeSettings({ schedule: { kind: 'monthly', dayOfMonth: 15 } }).schedule.dayOfMonth, 15);
  assert.equal(normalizeSettings({ schedule: { kind: 'monthly', dayOfMonth: 1 } }).schedule.dayOfMonth, 1);
  assert.equal(normalizeSettings({ schedule: { kind: 'monthly', dayOfMonth: 31 } }).schedule.dayOfMonth, 31);
});

ok('R25-B2 normalize 丢弃 0 / 32 / 小数 / 字符串', () => {
  for (const bad of [0, 32, 1.5, '5', -1, null, NaN]) {
    const schedule = normalizeSettings({ schedule: { kind: 'monthly', dayOfMonth: bad } }).schedule;
    assert.equal(Object.hasOwn(schedule, 'dayOfMonth'), false, `bad=${String(bad)}`);
  }
});

ok('R25-B3 老配置不带 dayOfMonth 键（不迁移、不改写）', () => {
  const schedule = normalizeSettings({ schedule: { kind: 'monthly', time: '04:00' } }).schedule;
  assert.equal(Object.hasOwn(schedule, 'dayOfMonth'), false);
  assert.deepEqual(schedule, { kind: 'monthly', time: '04:00', weekday: 1, everyDays: 3 });
});

ok('R25-B4 校验接受 1 / 31 / 缺省 / null', () => {
  for (const good of [1, 31, undefined, null]) {
    const schedule = good === undefined ? { kind: 'monthly' } : { kind: 'monthly', dayOfMonth: good };
    assert.doesNotThrow(() => validateSettingsPatch({ schedule }));
  }
});

ok('R25-B5 校验拒绝 0 / 32 / 小数 / 字符串', () => {
  for (const bad of [0, 32, 1.5, '5']) {
    assert.throws(() => validateSettingsPatch({ schedule: { kind: 'monthly', dayOfMonth: bad } }), /每月日期必须是 1–31 的整数/);
  }
});

ok('R25-B6 显式日期覆盖 updatedAt 锚日', () => {
  const s = monthly({ day: 5, updatedAt: local(2026, 1, 15, 10, 0) });
  assert.equal(nextMonthlyAt(s, new Date(2026, 1, 1, 0, 0), 3, 30).toISOString(), local(2026, 2, 5));
});

ok('R25-B7 日期 1：已过点跳到下月 1 日', () => {
  const s = monthly({ day: 1, updatedAt: local(2026, 1, 20, 10, 0) });
  assert.equal(nextMonthlyAt(s, new Date(2026, 0, 10, 0, 0), 3, 30).toISOString(), local(2026, 2, 1));
});

ok('R25-B8 日期 28：当月未到算本月 28 日', () => {
  const s = monthly({ day: 28 });
  assert.equal(nextMonthlyAt(s, new Date(2026, 0, 30, 0, 0), 3, 30).toISOString(), local(2026, 2, 28));
});

ok('R25-B9 日期 31 遇 2 月回落 28（2026 非闰年）', () => {
  const s = monthly({ day: 31 });
  assert.equal(nextMonthlyAt(s, new Date(2026, 0, 31, 5, 0), 3, 30).toISOString(), local(2026, 2, 28));
});

ok('R25-B10 日期 31 遇闰年 2 月回落 29（2028）', () => {
  const s = monthly({ day: 31 });
  assert.equal(nextMonthlyAt(s, new Date(2028, 0, 31, 5, 0), 3, 30).toISOString(), local(2028, 2, 29));
});

ok('R25-B11 日期 31 遇 30 天的月回落 30 日', () => {
  const s = monthly({ day: 31 });
  assert.equal(nextMonthlyAt(s, new Date(2026, 2, 31, 5, 0), 3, 30).toISOString(), local(2026, 4, 30));
});

ok('R25-B12 nextRunAt 走显式日期', () => {
  const s = monthly({ day: 20, updatedAt: local(2026, 1, 15, 10, 0) });
  assert.equal(nextRunAt(s, new Date(2026, 1, 1, 0, 0)), local(2026, 2, 20));
});

ok('R25-B13 monthlyDayOf 缺省回退 updatedAt 锚日', () => {
  const s = monthly({ updatedAt: local(2026, 1, 9, 10, 0) });
  assert.equal(monthlyDayOf(s, new Date(2026, 1, 2)), 9);
  assert.equal(monthlyDayOf(monthly({ day: 7 }), new Date(2026, 1, 2)), 7);
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
