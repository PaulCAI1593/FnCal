#!/usr/bin/env node
/**
 * 0.9.13（任务 A）：绑定文件夹的附件递归包含子目录里的文件。
 *
 * 用户 2026-11-23 第①条：绑定的文件夹只列直接子文件，子目录里的文件看不到。
 * 口径（0.9.13 任务书）：
 *   - 深度上限沿用 10 层（根的直接子目录是第 1 层）；
 *   - 总条目上限沿用 `FOLDER_LIMITS.maxListEntries`（500），超出置 `truncated`；
 *   - 跳过隐藏文件（`.` 开头）与非媒体扩展名；
 *   - 不跟随符号链接越界：每个目录/文件都要 realpath 后落在绑定根内；
 *   - 条目带 `rel`（相对绑定根的正斜杠路径）与 `parentRel`；
 *   - id 由「根真实路径 + 相对路径」派生：直接子文件沿用旧公式（旧 id 兼容），
 *     子目录文件按相对路径区分，同目录同名/跨目录同名都不冲突；
 *   - 排序：先按目录分组（父目录相对路径用 collator 比），组内按文件名 collator；
 *   - `total` 是命中媒体文件总数（不受 limit 影响）。
 *
 * 跑法（cwd 必须是 `code` 目录）：
 *   node app/test/m913-folder-recursive.test.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const TMP = path.join(process.cwd(), 'build-tmp', `tmp-0913-folder-recursive-${process.pid}`);
if (!/code[\\/]build-tmp$/.test(path.dirname(TMP))) {
  throw new Error(`临时目录必须在 code/build-tmp 下，实际=${TMP}｜请从 code 目录运行本测试`);
}
const ROOT = path.join(TMP, 'bound');
const OUTSIDE = path.join(TMP, 'outside');

fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(ROOT, { recursive: true });
fs.mkdirSync(OUTSIDE, { recursive: true });

function put(rel, text = 'x') {
  const full = path.join(ROOT, ...rel.split('/'));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
}

// 根：2 个媒体文件 + 1 个非媒体。
put('a.txt', 'root-a');
put('报告.pdf', 'pdf');
put('cover.zip', 'zip');
put('.hidden.txt', 'hidden');
// 子目录：与根同名的 a.txt。
put('docs/a.txt', 'docs-a');
put('docs/note.md', '# note');
put('skip/clip.mp4', 'mp4');
put('skip/.secret.txt', 'secret');
put('empty/.keep.txt', 'no media');
// 深度：n1/…/n10 是第 10 层，at10.png 在第 10 层目录里；n11 里的文件超限。
const chain = Array.from({ length: 11 }, (_, i) => `n${i + 1}`);
put([...chain.slice(0, 10), 'at10.png'].join('/'), 'png10');
put([...chain, 'at11.png'].join('/'), 'png11');
// 越界符号链接：Windows 下用 junction（无需管理员），其它平台用 dir 链接。
fs.writeFileSync(path.join(OUTSIDE, 'outside.png'), 'outside');
let linkCreated = false;
try {
  fs.symlinkSync(OUTSIDE, path.join(ROOT, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  linkCreated = true;
} catch {
  // 没有建链权限就跳过该项断言（报告里注明）。
}

const { listFolderAttachments, readFolderAttachment, folderItemId } = await import(
  '../lib/folder-attachments.mjs'
);

const results = [];
let failures = 0;
function record(name, expected, actual, pass, detail = '') {
  results.push({ name, pass });
  if (!pass) failures += 1;
  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${name} | expected=${expected} actual=${actual}${detail ? ` | ${detail}` : ''}`);
}
const eq = (name, expected, actual, detail = '') => record(name, expected, actual, expected === actual, detail);
const ok = (name, actual, detail = '') => record(name, 'true', String(actual), Boolean(actual), detail);

const all = await listFolderAttachments(ROOT, { limit: 100 });
const rels = all.items.map((item) => item.rel);

// 1) 子目录文件出现，隐藏文件与非媒体被跳过。
for (const rel of ['docs/a.txt', 'docs/note.md', 'skip/clip.mp4', 'n1/n2/n3/n4/n5/n6/n7/n8/n9/n10/at10.png']) {
  ok(`子目录文件出现：${rel}`, rels.includes(rel));
}
ok('隐藏文件被跳过（.hidden.txt）', !rels.includes('.hidden.txt'));
ok('隐藏文件被跳过（skip/.secret.txt）', !rels.includes('skip/.secret.txt'));
ok('非媒体扩展名被跳过（cover.zip）', !rels.includes('cover.zip'));

// 2) 直接子文件沿用旧 id 公式（0.9.1 已有 id 不失效）。
const legacyA = `lnk_${crypto.createHash('sha256').update(`${ROOT}\u0000a.txt`).digest('hex').slice(0, 16)}`;
const rootA = all.items.find((item) => item.rel === 'a.txt');
eq('直接子文件 id 仍是旧公式', legacyA, rootA && rootA.id);
eq('folderItemId(根, 文件名) 与旧公式一致', legacyA, folderItemId(ROOT, 'a.txt'));

// 3) 同目录同名/跨目录同名 id 不冲突。
const docsA = all.items.find((item) => item.rel === 'docs/a.txt');
ok('根 a.txt 与 docs/a.txt 的 id 不同', rootA && docsA && rootA.id !== docsA.id, `root=${rootA && rootA.id} docs=${docsA && docsA.id}`);
const aIds = all.items.filter((item) => item.name === 'a.txt').map((item) => item.id);
eq('两条 a.txt 的 id 去重后仍是 2 条', 2, new Set(aIds).size);

// 4) rel / parentRel 语义。
eq('根文件的 parentRel 是空串', '', rootA && rootA.parentRel);
eq('根文件的 rel 就是文件名', 'a.txt', rootA && rootA.rel);
eq('docs/a.txt 的 parentRel', 'docs', docsA && docsA.parentRel);
eq('docs/a.txt 的 rel', 'docs/a.txt', docsA && docsA.rel);

// 5) 深度上限 10 层：第 10 层收录、第 11 层不收录。
ok('第 10 层的文件被收录', rels.includes('n1/n2/n3/n4/n5/n6/n7/n8/n9/n10/at10.png'));
ok('第 11 层的文件被排除', !rels.includes('n1/n2/n3/n4/n5/n6/n7/n8/n9/n10/n11/at11.png'));

// 6) 符号链接越界被拒。
if (linkCreated) {
  ok('越界符号链接里的文件不出现', !rels.includes('escape/outside.png'));
  eq('越界链接不增加 total', 6, all.total);
} else {
  console.log('[SKIP] 本机不能建符号链接，越界断言跳过');
}

// 7) total / truncated 语义：limit 只影响返回条目，不影响 total。
const expectedRels = [
  'a.txt',
  '报告.pdf',
  'docs/a.txt',
  'docs/note.md',
  'n1/n2/n3/n4/n5/n6/n7/n8/n9/n10/at10.png',
  'skip/clip.mp4',
];
eq('total 是命中媒体文件总数', 6, all.total);
eq('未超限时 truncated=false', false, all.truncated);
// 组顺序：根组 → docs → n1… → skip；组内 docs 的 a.txt 在 note.md 前。
// 根组两条之间的先后交给 ICU collator（中文环境里汉字与拉丁字母的次序由 ICU 定，
// 与 0.9.1 的 flat 列表一致），这里只断言「同组」「组间有序」。
const idx = (rel) => rels.indexOf(rel);
ok('根组在 docs 组之前', idx('a.txt') < idx('docs/a.txt') && idx('报告.pdf') < idx('docs/a.txt'));
ok('docs 组内按文件名排序', idx('docs/a.txt') < idx('docs/note.md'));
ok('docs 组在 n1… 组之前', idx('docs/note.md') < idx('n1/n2/n3/n4/n5/n6/n7/n8/n9/n10/at10.png'));
ok('n1… 组在 skip 组之前', idx('n1/n2/n3/n4/n5/n6/n7/n8/n9/n10/at10.png') < idx('skip/clip.mp4'));
eq('条目集合与顺序分组一致（排序后对比）', JSON.stringify(expectedRels.slice().sort()), JSON.stringify(rels.slice().sort()));

const small = await listFolderAttachments(ROOT, { limit: 2 });
eq('limit=2：条目数', 2, small.items.length);
eq('limit=2：truncated=true', true, small.truncated);
eq('limit=2：total 仍是 6', 6, small.total);
eq('limit=2：前两条都在根组', JSON.stringify(['a.txt', '报告.pdf']), JSON.stringify(small.items.map((item) => item.rel).sort()));

// 8) 按 id 读取子目录文件：走新递归结果定位，不拼根目录 + 文件名。
const found = await readFolderAttachment(ROOT, docsA && docsA.id);
ok('按 id 找到子目录文件', Boolean(found));
eq('按 id 读取到的是 docs/a.txt', path.join(ROOT, 'docs', 'a.txt'), found && found.filePath);
eq('按 id 读取时 item.rel 正确', 'docs/a.txt', found && found.item && found.item.rel);
eq('子目录文件内容正确', 'docs-a', found && fs.readFileSync(found.filePath, 'utf8'));

// 9) 旧 id（直接子文件）仍能按 id 读。
const foundRoot = await readFolderAttachment(ROOT, legacyA);
eq('旧 id 仍能读到根文件', path.join(ROOT, 'a.txt'), foundRoot && foundRoot.filePath);

// 10) 不存在的 id 返回 null，不抛。
eq('未知 id 返回 null', null, await readFolderAttachment(ROOT, 'lnk_0000000000000000'));

console.log(`\nSUMMARY: checks=${results.length} failed=${failures}`);
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(failures ? 1 : 0);
