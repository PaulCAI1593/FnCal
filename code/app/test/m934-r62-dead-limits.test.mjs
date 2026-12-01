#!/usr/bin/env node
/**
 * 0.9.34 R62：附件限额死常量与无消费者的 `limits` 字段已删除
 *
 * 口径（`product/0.9.34-批次口径.md` §二·R62）：
 *   - 删 `app/lib/attachments.mjs` 的 20 MB / 100 MB 常量；
 *   - 删 `app/api/attachments.mjs` 返回的 `limits` 字段；
 *   - 删后这两个文件里不得再出现这两个字面量；限额只从 `attachment-limits.mjs` 按实例设置算。
 *
 * 跑法（cwd 必须是 `code` 目录）：
 *   node app/test/m934-r62-dead-limits.test.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

let pass = 0;
let fail = 0;
function check(name, expected, actual, detail = '') {
  const okv = expected === actual;
  if (okv) pass += 1;
  else fail += 1;
  console.log(`[${okv ? 'PASS' : 'FAIL'}] ${name} | expected=${expected} actual=${actual}${detail ? ` | ${detail}` : ''}`);
}

const root = process.cwd();
const libPath = path.join(root, 'app', 'lib', 'attachments.mjs');
const apiPath = path.join(root, 'app', 'api', 'attachments.mjs');
const libSrc = fs.readFileSync(libPath, 'utf8');
const apiSrc = fs.readFileSync(apiPath, 'utf8');

// R62-A：字面量消失
check('R62-A1 lib/attachments.mjs 不再有 20 MB 字面量', false, /20 \* 1024 \* 1024/.test(libSrc));
check('R62-A2 lib/attachments.mjs 不再有 100 MB 字面量', false, /100 \* 1024 \* 1024/.test(libSrc));
check('R62-A3 api/attachments.mjs 不再有 20 MB 字面量', false, /20 \* 1024 \* 1024/.test(apiSrc));
check('R62-A4 api/attachments.mjs 不再有 100 MB 字面量', false, /100 \* 1024 \* 1024/.test(apiSrc));

// R62-B：导出与返回值消失
const lib = await import('../lib/attachments.mjs');
check('R62-B1 lib 不再导出 ATTACHMENT_LIMITS', 'undefined', typeof lib.ATTACHMENT_LIMITS);
check('R62-B2 lib 不再导出 MAX_UPLOAD_BODY_BYTES', 'undefined', typeof lib.MAX_UPLOAD_BODY_BYTES);
check('R62-B3 api 源码不再返回 limits', false, /limits: \{ \.\.\.ATTACHMENT_LIMITS \}/.test(apiSrc));
check('R62-B4 api 源码无 BACKEND_LIMITS 残留', false, /BACKEND_LIMITS/.test(apiSrc));
const api = await import('../api/attachments.mjs');
check('R62-B5 api 模块可加载并导出 createAttachmentsApi', 'function', typeof api.createAttachmentsApi);

// R62-C：活的限额模块仍在，且 app 限额来自实例设置
const limits = await import('../lib/attachment-limits.mjs');
check('R62-C1 attachment-limits 仍导出 ATTACHMENT_LIMITS', 'object', typeof limits.ATTACHMENT_LIMITS);
check('R62-C2 uploadLinkMaxBytes 仍在', 4 * 1024 * 1024 * 1024, limits.ATTACHMENT_LIMITS.uploadLinkMaxBytes);
const appCfg = limits.appLimitsOf({ eventLimitMB: 40, fileLimitEnabled: true, fileLimitMB: 20 });
check('R62-C3 appLimitsOf 按实例设置算单日程上限', 40 * 1024 * 1024, appCfg.maxEventBytes);
check('R62-C4 appLimitsOf 按实例设置算单文件上限', 20 * 1024 * 1024, appCfg.maxFileBytes);
check('R62-C5 appLimitsOf 无 perEvent 条数上限', null, appCfg.maxPerEvent);

// R62-D：nas-attachments 不再转出死常量
const nasSrc = fs.readFileSync(path.join(root, 'app', 'lib', 'nas-attachments.mjs'), 'utf8');
check('R62-D1 nas-attachments 不再转出 ATTACHMENT_LIMITS', false, /sniffAttachmentType, ATTACHMENT_LIMITS \}/.test(nasSrc));
const nas = await import('../lib/nas-attachments.mjs');
check('R62-D2 nas-attachments 仍导出 NAS_ATTACHMENT_LIMITS', 'object', typeof nas.NAS_ATTACHMENT_LIMITS);

console.log(`SUMMARY checks=${pass + fail} failed=${fail}`);
process.exit(fail ? 1 : 0);
