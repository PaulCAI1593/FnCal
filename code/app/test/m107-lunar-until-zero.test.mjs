#!/usr/bin/env node
/**
 * 1.0.16（用户，2026-12-18）：农历重复失效的 0 值兜底。
 *
 * 旧数据/其他写入方可能把 lunarUntil 存成 0（表示不结束）。服务端各处必须把
 * 0 当成「无结束日期」：lunarInfoOf、task-repeat 的农历推进、AI 视图。
 */

import { lunarInfoOf, lunarRepeatDates } from '../lib/lunar.mjs';
import { nextTaskDue } from '../lib/task-repeat.mjs';
import { lunarRuleViewOf } from '../lib/ai-model.mjs';
import { eventToIcs } from '../lib/ical.mjs';

const results = [];
let failures = 0;

function record(name, expected, actual, pass, detail = '') {
  results.push({ name, pass });
  if (!pass) failures += 1;
  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${name} | expected=${expected} actual=${actual}${detail ? ` | ${detail}` : ''}`);
}

const local = (y, m, d, h = 9) => new Date(y, m - 1, d, h, 0, 0, 0).getTime();
const ymd = (ms) => {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

const base = {
  lunar: true, lunarMonth: 11, lunarDay: 10, lunarLeap: false, lunarRule: 'YEARLY-LUNAR', lunarInterval: 1, lunarUntil: 0,
};

function main() {
  const info = lunarInfoOf(base);
  record('lunarInfoOf 把 lunarUntil:0 当无结束', 'null', String(info.until), info.until === null);

  const dates = lunarRepeatDates({ ...base, start: local(2026, 12, 18) }, { now: local(2026, 12, 18), years: 1 });
  const first = dates.dates[0];
  record('lunarRepeatDates 0 值仍展开出次年', '2027-12-07', first ? ymd(new Date(first.y, first.m - 1, first.d).getTime()) : 'empty', Boolean(first) && ymd(new Date(first.y, first.m - 1, first.d).getTime()) === '2027-12-07', `count=${dates.dates.length}`);

  const task = { id: 't1', title: '任务', due: local(2026, 12, 18, 0), allDay: true, lunar: true, lunarMonth: 11, lunarDay: 10, lunarLeap: false, lunarRule: 'YEARLY-LUNAR', lunarInterval: 1, lunarUntil: 0, repeatAnchor: local(2026, 12, 18, 0) };
  const next = nextTaskDue(task, local(2026, 12, 18, 0) + 24 * 60 * 60 * 1000);
  record('task-repeat 0 值仍推进到次年', '2027-12-07', next ? ymd(next) : 'null', next != null && ymd(next) === '2027-12-07');

  const view = lunarRuleViewOf({ ...base, lunarUntil: 0 });
  record('AI 视图把 lunarUntil:0 当无结束', 'null', view ? String(view.until) : 'no-view', Boolean(view) && view.until === null);

  const ics = eventToIcs({ id: 'e1', title: '农历', start: local(2026, 12, 18, 0), end: local(2026, 12, 19, 0) - 1, allDay: true, ...base, uid: 'e1@fncal' }, { now: local(2026, 12, 18) });
  record('ICS 不写 X-FNCAL-LUNAR-UNTIL（0 值）', 'no-until', ics.includes('X-FNCAL-LUNAR-UNTIL') ? 'has-until' : 'no-until', !ics.includes('X-FNCAL-LUNAR-UNTIL'));
  record('ICS 仍写 RDATE', 'has-rdate', ics.includes('RDATE') ? 'has-rdate' : 'no-rdate', /RDATE/.test(ics));

  const passed = results.length - failures;
  console.log(`\nSUMMARY: pass=${passed} fail=${failures} total=${results.length}`);
  process.exit(failures ? 1 : 0);
}

main();
