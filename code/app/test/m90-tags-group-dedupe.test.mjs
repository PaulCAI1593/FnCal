#!/usr/bin/env node
/**
 * 0.9.10（G4）：标签接口返回两份同 id `grp_default` 的「未分组」。
 *
 * 现象：`GET /api/v1/tags` 的 `groups` 里 `grp_default` 出现两次（order 0 与 1）。
 * 根因：`migrateTagState()` 只 map+filter，不按 id 去重；`normalizeOrders()`
 * 只压 order，于是两份原样保留。
 *
 * 本文件锁这些事实（读路径与 `GET /api/v1/tags` 同一条：readState → migrateTagState）：
 *   ① 存量两份 grp_default → 读一次只剩一份，保留 order 最小的那条（name/order 也取它）。
 *   ② 标签仍挂在 `grp_default` 上；不新增分组、不改 DEFAULT_GROUP_ID。
 *   ③ 去重会触发一次写回；第二次读不再写回（不反复写盘）。
 *   ④ 其它分组的重复 id 同样去重（不只默认组）。
 *   ⑤ 不变量：默认分组存在；每个标签的 groupId 必须存在于返回的分组里。
 *
 * 运行：在 `code/` 下 `node app/test/m90-tags-group-dedupe.test.mjs`。
 */

import path from 'node:path';

const TMP = path.join(process.cwd(), 'build-tmp', `tmp-m90-tags-${process.pid}`);
if (!/code[\\/]build-tmp$/.test(path.dirname(TMP))) {
  throw new Error(`临时目录必须在 code/build-tmp 下，实际=${TMP}｜请从 code 目录运行本测试`);
}

const { createTagStore, migrateTagState, DEFAULT_GROUP_ID } = await import('../lib/tags.mjs');

const results = [];
let failures = 0;
function record(name, expected, actual, pass, detail = '') {
  results.push({ name, pass });
  if (!pass) failures += 1;
  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${name} | expected=${expected} actual=${actual}${detail ? ` | ${detail}` : ''}`);
}
const eq = (name, expected, actual, detail = '') => record(name, expected, actual, expected === actual, detail);
const ok = (name, actual, detail = '') => record(name, 'true', String(actual), Boolean(actual), detail);

function memoryStore(initial = {}) {
  const files = new Map(Object.entries(initial));
  let writes = 0;
  return {
    get writes() { return writes; },
    files,
    async readUserData(name) {
      return files.has(name) ? JSON.parse(JSON.stringify(files.get(name))) : {};
    },
    async writeUserData(name, value) {
      writes += 1;
      files.set(name, JSON.parse(JSON.stringify(value)));
    },
  };
}

const silent = { info: () => {}, warn: () => {} };
const TAGS_KEY = 'cal:default:tags';

/* ------------------------------------------------ ① 两份 grp_default */

{
  const store = memoryStore({
    kv: {
      [TAGS_KEY]: {
        version: 2,
        groups: [
          { id: DEFAULT_GROUP_ID, name: '未分组', order: 0 },
          { id: DEFAULT_GROUP_ID, name: '未分组', order: 1 },
          { id: 'grp_work01', name: '工作', order: 2 },
        ],
        tags: [
          { id: 'tag_aaaaaaaa', emoji: '📌', name: '会议', groupId: DEFAULT_GROUP_ID, order: 0, createdAt: 1 },
          { id: 'tag_bbbbbbbb', emoji: '🍎', name: '水果', groupId: 'grp_work01', order: 0, createdAt: 2 },
        ],
      },
    },
  });
  const tags = createTagStore({ store, logger: silent });
  const state = await tags.list();
  const defaults = state.groups.filter((group) => group.id === DEFAULT_GROUP_ID);
  eq('① 读一次：grp_default 只剩一份', 1, defaults.length);
  eq('① 保留 order 最小那条的 name', '未分组', defaults[0]?.name);
  eq('① 保留 order 最小那条的 order', 0, defaults[0]?.order);
  eq('① 其它分组保留', '未分组,工作', state.groups.map((group) => group.name).join(','));
  eq('① 标签归属不变', DEFAULT_GROUP_ID, state.tags.find((tag) => tag.id === 'tag_aaaaaaaa')?.groupId);
  eq('① 分组数 2（默认 + 工作）', 2, state.groups.length);
  eq('① 去重触发一次写回', 1, store.writes);

  const again = await tags.list();
  eq('③ 第二次读：分组仍是 2 个', 2, again.groups.length);
  eq('③ 第二次读不重复写盘', 1, store.writes);
}

/* ------------------------------------------------ ② 其它分组重复 id */

{
  const store = memoryStore({
    kv: {
      [TAGS_KEY]: {
        version: 2,
        groups: [
          { id: DEFAULT_GROUP_ID, name: '未分组', order: 0 },
          { id: 'grp_dup001', name: '旅行', order: 2 },
          { id: 'grp_dup001', name: '旅行（旧）', order: 1 },
        ],
        tags: [{ id: 'tag_cccccccc', emoji: '✈️', name: '机票', groupId: 'grp_dup001', order: 0, createdAt: 3 }],
      },
    },
  });
  const tags = createTagStore({ store, logger: silent });
  const state = await tags.list();
  const travel = state.groups.filter((group) => group.id === 'grp_dup001');
  eq('④ 非默认分组同 id 也去重', 1, travel.length);
  eq('④ 保留 order 最小者（名称取旧的那条）', '旅行（旧）', travel[0]?.name);
  eq('④ 标签仍挂在该 id 上', 'grp_dup001', state.tags[0]?.groupId);
}

/* ------------------------------------------------ ⑤ 不变量 + migrate 直接调用 */

{
  const migrated = migrateTagState({
    version: 2,
    groups: [
      { id: DEFAULT_GROUP_ID, name: '未分组', order: 0 },
      { id: DEFAULT_GROUP_ID, name: '未分组', order: 1 },
    ],
    tags: [
      { id: 'tag_dddddddd', emoji: '📌', name: '无主标签', groupId: 'grp_nothere', order: 0 },
    ],
  });
  const ids = migrated.state.groups.map((group) => group.id);
  eq('⑤ 默认分组存在且唯一', 1, ids.filter((id) => id === DEFAULT_GROUP_ID).length);
  ok('⑤ 标签 groupId 必须存在', ids.includes(migrated.state.tags[0]?.groupId), migrated.state.tags[0]?.groupId);
  eq('⑤ 指向不存在分组的标签挂回默认组', DEFAULT_GROUP_ID, migrated.state.tags[0]?.groupId);
  eq('⑤ 去重视为需要写回', true, migrated.migrated);
}

/* ------------------------------------------------ 汇总 */

const pass = results.filter((item) => item.pass).length;
const fail = results.length - pass;
console.log(`SUMMARY: pass=${pass} fail=${fail}`);
process.exit(fail ? 1 : 0);
