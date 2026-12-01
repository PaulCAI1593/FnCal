/**
 * 0.9.33 R65：自动备份「下次时间」必须按设置的钟点与星期算
 *
 * 用户 2026-11-26 报：设了每周一 00:00，界面显示下次 12/3 14:01。
 * 根因：nextRunAtAfter / catchupState 对 daily / weekly / everyNDays 直接拿
 * 「上次成功 + 固定毫秒数」，忽略钟点与星期，于是备份在「上次成功时刻 + 7 天」跑。
 */
import assert from 'node:assert/strict';
import { nextRunAt, nextRunAtAfter, catchupState } from '../lib/backup-settings.mjs';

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

const local = (y, m, d, hh = 0, mm = 0) => new Date(y, m - 1, d, hh, mm, 0, 0).toISOString();

const weekly = { enabled: true, schedule: { kind: 'weekly', time: '00:00', weekday: 1 } };
const daily = { enabled: true, schedule: { kind: 'daily', time: '00:00' } };
const every3 = { enabled: true, schedule: { kind: 'everyNDays', time: '00:00', everyDays: 3 } };

// 2026-11-26 是周四 14:01；2026-11-30 是周一。
const LAST = '2026-11-26T14:01:11+08:00';

ok('R65-B1 每周一 00:00：上次周四 14:01 → 下次周一 00:00（不是 +7 天的周四 14:01）', () => {
  assert.equal(nextRunAtAfter(weekly, LAST), local(2026, 11, 30));
});

ok('R65-B2 每周一 00:00：上次正好是周一 00:00 → 下周一 00:00', () => {
  assert.equal(nextRunAtAfter(weekly, local(2026, 11, 30)), local(2026, 12, 7));
});

ok('R65-B3 每天 00:00：上次周四 14:01 → 次日 00:00', () => {
  assert.equal(nextRunAtAfter(daily, LAST), local(2026, 11, 27));
});

ok('R65-B4 每 3 天 00:00：上次周四 14:01 → 11/29 00:00', () => {
  assert.equal(nextRunAtAfter(every3, LAST), local(2026, 11, 29));
});

ok('R65-B5 catchup 按周一算：11/30 00:01 到点、12/7 00:01 才算补跑', () => {
  const status = { lastSuccessAt: local(2026, 11, 26, 14, 1) };
  const due = catchupState(weekly, status, new Date(2026, 10, 30, 0, 1).getTime());
  assert.equal(due.due, true);
  assert.equal(due.catchup, false);
  assert.equal(due.dueAt, new Date(local(2026, 11, 30)).getTime());
  const caught = catchupState(weekly, status, new Date(2026, 11, 7, 0, 1).getTime());
  assert.equal(caught.due, true);
  assert.equal(caught.catchup, true);
});

ok('R65-B6 没有成功记录时 nextRunAt 也按周一 00:00', () => {
  assert.equal(nextRunAt(weekly, new Date(2026, 10, 26, 14, 1)), local(2026, 11, 30));
});

ok('R65-B7 未到点：11/29 23:59 还不跑', () => {
  const status = { lastSuccessAt: local(2026, 11, 26, 14, 1) };
  const before = catchupState(weekly, status, new Date(2026, 10, 29, 23, 59).getTime());
  assert.equal(before.due, false);
});

console.log(`SUMMARY pass=${pass} fail=${fail}`);
if (fail > 0) process.exitCode = 1;
