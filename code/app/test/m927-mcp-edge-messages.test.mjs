#!/usr/bin/env node
/**
 * 0.9.26 R27：MCP 极端情况的提示补齐。
 *
 * 口径（`product/0.9.26-批次口径.md` §R27）：
 *   1. 每个 `code` 都带非空中文 `message`（`no_proposals` 是「0 条」状态，不是错误，例外）；
 *   2. 技能说明 §5 失败表覆盖全部错误码，缺一条即失败；
 *   3. `confirmation_timeout` 三处用同一句中文。
 *
 * 跑法（cwd 必须是 `code/` 目录）：
 *   node app/test/m927-mcp-edge-messages.test.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const codeDir = path.resolve(here, '..', '..');
const mcpPath = path.join(codeDir, 'app', 'api', 'mcp.mjs');
const skillPath = path.resolve(codeDir, '..', 'skills', 'fncal-mcp', 'SKILL.md');

const mcp = fs.readFileSync(mcpPath, 'utf8');
const skill = fs.readFileSync(skillPath, 'utf8');

let checks = 0;
let failed = 0;
function ok(name, fn) {
  checks += 1;
  try {
    fn();
  } catch (err) {
    failed += 1;
    console.log(`[FAIL] ${name} | ${err.message}`);
  }
}
function assert(cond, message) {
  if (!cond) throw new Error(message);
}

/** 所有字面量错误码：`code: '...'`（含 `code:'...'`），跳过注释里的示例。 */
function literalCodes(src) {
  const out = [];
  const re = /code:\s*'([a-z][a-z_0-9]*)'/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const lineStart = src.lastIndexOf('\n', m.index) + 1;
    const lineBefore = src.slice(lineStart, m.index);
    if (lineBefore.includes('//') || lineBefore.includes('*')) continue;
    out.push({ code: m[1], index: m.index });
  }
  return out;
}

/** 从某个位置出发，取包住它的那个 `{}` 对象的全文（用于检查同对象里有没有 message）。 */
function enclosingObject(src, index) {
  let depth = 0;
  let start = -1;
  for (let i = index - 1; i >= 0; i -= 1) {
    const ch = src[i];
    if (ch === '}') depth += 1;
    else if (ch === '{') {
      if (depth === 0) { start = i; break; }
      depth -= 1;
    }
  }
  if (start < 0) return '';
  depth = 0;
  for (let i = start; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  return src.slice(start);
}

const codes = literalCodes(mcp);
const uniqueCodes = [...new Set(codes.map((c) => c.code))].sort();

const REQUIRED = [
  'attachment_confirm_required',
  'attachment_forbidden',
  'attachment_link_forbidden',
  'attachment_too_large_for_mcp',
  'confirmation_timeout',
  'invalid',
  'restore_in_progress',
  'session_not_found',
  'sse_required',
  'too_large',
];

// `no_proposals` 是「0 条待确认」的正常回包（total: 0），不是错误，口径不要求 message。
const NON_ERROR_CODES = new Set(['no_proposals']);

// 运行时经 `code: decision.code` 透传的码（`app/lib/attachment-policy.mjs`）：没有字面量出现，
// 但调用方照样会看到，§5 必须能查到。
const DECISION_CODES = ['not_found', 'attachment_too_large'];

const TIMEOUT_TEXT = '确认超时，本次操作没有执行；需要时请重新发起一次。';

ok('R27-1 口径点名的 10 个码都在服务端出现', () => {
  for (const code of REQUIRED) {
    assert(uniqueCodes.includes(code), `缺少错误码 ${code}`);
  }
});

ok('R27-1b 附件策略确实会透传这几个码', () => {
  const policyPath = path.join(codeDir, 'app', 'lib', 'attachment-policy.mjs');
  const policy = fs.readFileSync(policyPath, 'utf8');
  for (const code of DECISION_CODES) {
    assert(policy.includes(`deny('${code}'`), `attachment-policy 里没有 ${code}`);
  }
});

ok('R27-2 每个错误码的对象里都有非空 message', () => {
  for (const { code, index } of codes) {
    if (NON_ERROR_CODES.has(code)) continue;
    const obj = enclosingObject(mcp, index);
    // 允许简写 `{ code, field, message }`，所以只认键名出现。
    assert(/\bmessage\b/.test(obj), `${code} 的对象没有 message：${obj.slice(0, 120)}`);
    // 有 message 键以后，值不能是空串（`message: pending.message` 这类变量引用除外）。
    const empty = /message:\s*(''|""|null)/.test(obj);
    assert(!empty, `${code} 的 message 是空值`);
  }
});

ok('R27-3 message 是中文、不裸露英文错误码', () => {
  for (const { code, index } of codes) {
    if (NON_ERROR_CODES.has(code)) continue;
    const obj = enclosingObject(mcp, index);
    const m = /message:\s*'([^']*)'/.exec(obj);
    if (!m) continue; // 变量引用（如 pending.message）由 R27-2 的键检查兜住
    const text = m[1];
    if (!text) continue;
    assert(/[\u4e00-\u9fa5]/.test(text), `${code} 的 message 不是中文：${text}`);
    if (code !== 'invalid') {
      assert(!text.includes(code), `${code} 的 message 里裸露了错误码：${text}`);
    }
  }
});

ok('R27-4 confirmation_timeout 三处都带同一句中文', () => {
  const hits = codes.filter((c) => c.code === 'confirmation_timeout');
  assert(hits.length === 3, `confirmation_timeout 出现 ${hits.length} 次，应为 3 次`);
  for (const { index } of hits) {
    const obj = enclosingObject(mcp, index);
    assert(obj.includes('CONFIRMATION_TIMEOUT_TEXT'), `第 ${index} 处没用单点常量：${obj.slice(0, 120)}`);
  }
  assert(mcp.includes(`const CONFIRMATION_TIMEOUT_TEXT = '${TIMEOUT_TEXT}';`), '单点常量文案不对');
});

ok('R27-5 技能说明 §5 覆盖全部错误码（0 缺口）', () => {
  const start = skill.indexOf('## 5 Failure text you will see');
  const end = skill.indexOf('## 6 Boundaries');
  assert(start >= 0 && end > start, '找不到 §5 失败表');
  const table = skill.slice(start, end);
  const missing = [...uniqueCodes, ...DECISION_CODES].filter((code) => !table.includes(code));
  assert(missing.length === 0, `§5 缺 ${missing.length} 条：${missing.join(', ')}`);
});

ok('R27-6 §5 表行数与错误码集合一一对应', () => {
  const start = skill.indexOf('## 5 Failure text you will see');
  const end = skill.indexOf('## 6 Boundaries');
  const rows = skill
    .slice(start, end)
    .split(/\r?\n/)
    .filter((line) => /^\|\s*(tool |HTTP |`|\{)/.test(line));
  const total = uniqueCodes.length + DECISION_CODES.length;
  assert(rows.length >= total, `§5 只有 ${rows.length} 行，少于 ${total} 个码`);
});

ok('R27-7 技能 frontmatter 版本与最低 FnCal 版本同步', () => {
  const version = /^version:\s*(\S+)$/m.exec(skill);
  const min = /^fncalMinVersion:\s*(\S+)$/m.exec(skill);
  assert(version && min, 'SKILL.md 缺 version 或 fncalMinVersion');
  assert(version[1] === min[1], `version=${version[1]} 与 fncalMinVersion=${min[1]} 不一致`);
  assert(version[1] === '0.9.29', `技能版本应为 0.9.29，实际 ${version[1]}`);
});

console.log(`\nSUMMARY: pass=${checks - failed} fail=${failed} codes=${uniqueCodes.length + DECISION_CODES.length}`);
process.exit(failed === 0 ? 0 : 1);
