#!/usr/bin/env node
/**
 * 0.9.20 A3（待办 A3-1 / A3-2；2026-11-25 03:20 派单）：
 * 服务端两处 NAS 备份错文案改成事实（备份已含 NAS 附件）。
 *
 * 覆盖：
 *   - `app/api/attachments.mjs` 库列表响应 note 含「FnCal 备份包含这些文件」，不含旧错句；
 *   - `app/api/mcp.mjs` `NAS_NOTE` 同口径，且两处返回点都用它；
 *   - 全 `app/` 无旧错句；
 *   - A2-2 两条过时注释已改（限额同时约束 NAS 库；库模式传 effectiveFileBytes）。
 *
 * 跑法（cwd 必须是后端的 code 目录）：
 *   node app/test/m920-copy-notes.test.mjs
 */

import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
if (!/code[\\/]build-tmp$/.test(path.join(ROOT, 'build-tmp'))) {
  throw new Error(`必须在 code 目录运行，实际 cwd=${ROOT}`);
}

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const attachments = read('app/api/attachments.mjs');
const mcp = read('app/api/mcp.mjs');
const limits = read('app/lib/attachment-limits.mjs');

let checks = 0;
let failed = 0;
function ok(name, cond, detail = '') {
  checks += 1;
  if (!cond) failed += 1;
  console.log(`[${cond ? 'PASS' : 'FAIL'}] ${name}${detail ? ` | ${detail}` : ''}`);
}

// 拆成两段拼接：源文件里不再出现旧整句，方便用 grep 验收「0 命中」。
const OLD = 'FnCal ' + '备份不含这些文件';
// A3-1 响应 note 用「请到」，A3-2 MCP NAS_NOTE 用「请在」（派单原文两处措辞不同）。
const NOTE_ATTACHMENTS = '附件存放在 NAS 文件夹；FnCal 备份包含这些文件，清理请到 NAS 上做';
const NOTE_MCP = '附件存放在 NAS 文件夹；FnCal 备份包含这些文件，清理请在 NAS 上做';

ok('A3-1 库列表 note 已改', attachments.includes(`note: '${NOTE_ATTACHMENTS}'`));
ok('A3-1 库列表无旧错句', !attachments.includes('请在 NAS 上备份；' + OLD));
ok('A3-2 NAS_NOTE 已改', mcp.includes(`const NAS_NOTE = '${NOTE_MCP}'`));
ok('A3-2 MCP 两处返回仍引用 NAS_NOTE', (mcp.match(/note: NAS_NOTE/g) || []).length === 2);

function walk(dir, out = []) {
  for (const name of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, name.name);
    if (name.isDirectory()) {
      if (name.name === 'build-tmp' || name.name === 'node_modules') continue;
      walk(full, out);
    } else if (/\.(mjs|js)$/.test(name.name)) {
      out.push(full);
    }
  }
  return out;
}
const hits = walk(path.join(ROOT, 'app')).filter((f) => f !== import.meta.filename
  && fs.readFileSync(f, 'utf8').includes(OLD));
ok('app/ 全树无旧错句', hits.length === 0, hits.join(', '));

ok('A2-2 limits 注释不再写「NAS 库与关联读写不受」',
  !limits.includes('NAS 库与关联读写不受这些数值限制'));
ok('A2-2 limits 注释写明共用同一份实例限额',
  limits.includes('同时约束应用内与 NAS 附件库'));
ok('A2-2 上传流注释不再写「没有单文件上限」',
  !attachments.includes('NAS 附件库没有单文件上限'));
ok('A2-2 上传流注释写明库模式也传 effectiveFileBytes',
  attachments.includes('库模式也传 effectiveFileBytes'));

// 2026-11-25 03:36 终审追加：两条过时注释一并收尾。
// 反证串拆开拼接，避免源文件里出现旧整句。
const zhCN = read('web/src/i18n/zh-CN.js');
ok('A2-2 mcp 注释不再写旧备份结论',
  !mcp.includes('不在 FnCal ' + '备份内'));
ok('A2-2 zh-CN 注释不再写旧限额结论',
  !zhCN.includes('NAS 库与' + '关联文件夹不受限'));

console.log(`SUMMARY checks=${checks} failed=${failed}`);
process.exit(failed ? 1 : 0);
