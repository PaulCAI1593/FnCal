#!/usr/bin/env node
/* 1.0.19（A2 / R3）后端：本地账号发起人与无 email 参与人落 `.ics` 并读回。
 *
 * 口径：`product/1.0.19-共享权限与服务端执行-任务书-开发.md` §3.2。
 * 根因：`eventToIcs` 只写有 email 的 ORGANIZER / ATTENDEE，本地账号参与者
 * （无 email）保存后丢失；`eventFromIcs` 也不读回 uid / 角色 / 状态。
 *
 * 覆盖：
 *   P1 发起人只有 uid + 名称 → 写 `X-FNCAL-ORGANIZER-UID/-NAME`，读回一致。
 *   P2 有 email 的发起人再加 uid → ORGANIZER 与 X- 属性都在，读回 email + uid + 名称。
 *   P3 无 email 的本地参与人（uid / 角色 / 状态 / 名称）→ 写 `X-FNCAL-PARTICIPANT`，读回一致。
 *   P4 有 email 的外部参与人仍写 ATTENDEE，读回为 email 参与人、不被当成本地账号。
 *   P5 只有名字（无 uid）的参与人 → 写属性、读回不带 uid（仅记录，不是本地账号）。
 *   P6 读回再写：属性与字段不丢（R3）。
 *   P7 无发起人、无参与人 → 不写任何 X-FNCAL-ORGANIZER / X-FNCAL-PARTICIPANT。
 *
 * 跑法（cwd = code 目录）：
 *   node app/test/m112-participants-persist.test.mjs
 */
import { eventFromIcs, eventToIcs } from '../lib/ical.mjs';

let failures = 0;
let total = 0;
function record(name, expected, actual, pass, detail = '') {
  total += 1;
  if (!pass) failures += 1;
  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${name} | expected=${expected} actual=${actual}${detail ? ` | ${detail}` : ''}`);
}
const eq = (name, expected, actual, detail = '') => record(name, expected, actual, expected === actual, detail);
const ok = (name, actual, detail = '') => record(name, 'true', String(actual), Boolean(actual), detail);
/** ICS 折行展开后比对（中文行会按 75 字节折行）。 */
const flat = (text) => String(text).replace(/\r?\n[ \t]/g, '');

const START = Date.UTC(2026, 11, 20, 1, 0);
const BASE = {
  id: 'evt-p1',
  uid: 'evt-p1',
  title: '共享周会',
  start: START,
  end: START + 3600000,
  allDay: false,
};

/* P1：发起人只有 uid + 名称 */
{
  const ics = eventToIcs({ ...BASE, organizer: { uid: 'u-owner', name: '张三' } });
  ok('P1 写出 X-FNCAL-ORGANIZER-UID', /^X-FNCAL-ORGANIZER-UID:u-owner\r?$/m.test(ics));
  ok('P1 写出 X-FNCAL-ORGANIZER-NAME', /^X-FNCAL-ORGANIZER-NAME:张三\r?$/m.test(ics));
  ok('P1 不写无 email 的 ORGANIZER', !/^ORGANIZER/m.test(ics));
  const ev = await eventFromIcs(ics);
  eq('P1 读回 organizer.uid', 'u-owner', ev.organizer && ev.organizer.uid);
  eq('P1 读回 organizer.name', '张三', ev.organizer && ev.organizer.name);
  eq('P1 读回 organizer.email 为空', undefined, ev.organizer && ev.organizer.email);
}

/* P2：有 email 的发起人再加 uid */
{
  const ics = eventToIcs({
    ...BASE,
    organizer: { uid: 'u-owner', name: '张三', email: 'owner@example.com' },
  });
  ok('P2 写 ORGANIZER', /^ORGANIZER;CN=张三:mailto:owner@example\.com\r?$/m.test(ics));
  ok('P2 写 X-FNCAL-ORGANIZER-UID', /^X-FNCAL-ORGANIZER-UID:u-owner\r?$/m.test(ics));
  const ev = await eventFromIcs(ics);
  eq('P2 读回 email', 'owner@example.com', ev.organizer && ev.organizer.email);
  eq('P2 读回 uid', 'u-owner', ev.organizer && ev.organizer.uid);
  eq('P2 读回 name', '张三', ev.organizer && ev.organizer.name);
}

/* P3：本地账号参与人（无 email） */
{
  const ics = eventToIcs({
    ...BASE,
    guests: [
      { email: '', name: '李四', uid: 'u-2', role: 'read', status: 'accepted' },
      { email: '', name: '王五', uid: 'u-3', role: 'write', status: 'needs-action' },
    ],
  });
  ok(
    'P3 写 X-FNCAL-PARTICIPANT（李四）',
    /^X-FNCAL-PARTICIPANT;UID="u-2";ROLE=read;STATUS=accepted:李四\r?$/m.test(ics),
  );
  ok(
    'P3 写 X-FNCAL-PARTICIPANT（王五）',
    /^X-FNCAL-PARTICIPANT;UID="u-3";ROLE=write;STATUS=needs-action:王五\r?$/m.test(ics),
  );
  ok('P3 不写 ATTENDEE', !/^ATTENDEE/m.test(ics));
  const ev = await eventFromIcs(ics);
  eq('P3 读回 2 位参与人', 2, ev.guests.length);
  const li = ev.guests.find((g) => g.uid === 'u-2');
  const wang = ev.guests.find((g) => g.uid === 'u-3');
  eq('P3 李四 name', '李四', li && li.name);
  eq('P3 李四 role', 'read', li && li.role);
  eq('P3 李四 status', 'accepted', li && li.status);
  eq('P3 李四 email 为空', '', li && li.email);
  eq('P3 王五 role', 'write', wang && wang.role);
  eq('P3 王五 status', 'needs-action', wang && wang.status);
}

/* P4：有 email 的外部参与人 */
{
  const ics = eventToIcs({
    ...BASE,
    guests: [{ email: 'ext@example.com', name: '赵六', status: 'tentative' }],
  });
  ok('P4 写 ATTENDEE', /^ATTENDEE;CN=赵六;PARTSTAT=TENTATIVE;ROLE=REQ-PARTICIPANT;RSVP=TRUE:mailto:ext@example\.com\r?$/m.test(flat(ics)));
  ok('P4 不写 X-FNCAL-PARTICIPANT', !/X-FNCAL-PARTICIPANT/.test(ics));
  const ev = await eventFromIcs(ics);
  eq('P4 读回 1 位参与人', 1, ev.guests.length);
  eq('P4 读回 email', 'ext@example.com', ev.guests[0] && ev.guests[0].email);
  eq('P4 外部参与人不带 uid', undefined, ev.guests[0] && ev.guests[0].uid);
}

/* P5：只有名字（无 uid）的参与人 */
{
  const ics = eventToIcs({ ...BASE, guests: [{ email: '', name: '只记录', status: 'needs-action' }] });
  ok('P5 写参与人属性', /^X-FNCAL-PARTICIPANT;UID=;ROLE=write;STATUS=needs-action:只记录\r?$/m.test(flat(ics)));
  const ev = await eventFromIcs(ics);
  eq('P5 读回 1 位参与人', 1, ev.guests.length);
  eq('P5 名字', '只记录', ev.guests[0] && ev.guests[0].name);
  eq('P5 不带 uid（仅记录）', undefined, ev.guests[0] && ev.guests[0].uid);
}

/* P6：读回再写不丢 */
{
  const first = eventToIcs({
    ...BASE,
    organizer: { uid: 'u-owner', name: '张三' },
    guests: [{ email: '', name: '李四', uid: 'u-2', role: 'read', status: 'accepted' }],
  });
  const ev = await eventFromIcs(first);
  const second = eventToIcs(ev);
  ok('P6 再写保留发起人 uid', /^X-FNCAL-ORGANIZER-UID:u-owner\r?$/m.test(second));
  ok('P6 再写保留参与人', /^X-FNCAL-PARTICIPANT;UID="u-2";ROLE=read;STATUS=accepted:李四\r?$/m.test(second));
  const again = await eventFromIcs(second);
  eq('P6 再读参与人数', 1, again.guests.length);
  eq('P6 再读参与人 uid', 'u-2', again.guests[0] && again.guests[0].uid);
}

/* P7：没有发起人、没有参与人时不写属性 */
{
  const ics = eventToIcs({ ...BASE });
  ok('P7 无 X-FNCAL-ORGANIZER', !/X-FNCAL-ORGANIZER/.test(ics));
  ok('P7 无 X-FNCAL-PARTICIPANT', !/X-FNCAL-PARTICIPANT/.test(ics));
  const ev = await eventFromIcs(ics);
  eq('P7 organizer 为空', null, ev.organizer);
  eq('P7 guests 为空', 0, ev.guests.length);
}

console.log(`SUMMARY: pass=${total - failures} fail=${failures}`);
process.exit(failures ? 1 : 0);
