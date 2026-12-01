/**
 * 0.9.20 文案批次 D2 + D3（文案审查 §D2 / §D3；2026-11-25 03:39 派单）。
 *
 * 静态断言，不启动浏览器：
 *   D2 七条文案改成指针式短句，主位原句保留；
 *   D2 绑定态只留 `editor.folderReadOnly` 合并句，`editor.attachmentFolderReadOnly` 已删；
 *   D3 四个重复 key 删除，引用改指向保留 key；
 *   D3 `error.conflict` / `error.precondition` 按裁定保持两条。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '..', 'src');
const I18N = readFileSync(path.join(SRC, 'i18n', 'zh-CN.js'), 'utf8');
const MODAL = readFileSync(path.join(SRC, 'js', 'modal.js'), 'utf8');
const RECURRENCE = readFileSync(path.join(SRC, 'js', 'recurrence-dialog.js'), 'utf8');
const DATA_IO = readFileSync(path.join(SRC, 'js', 'data-io.js'), 'utf8');

describe('0.9.20 D2 跨页同义改短指针', () => {
  it('D2-1 权限独立三处分别改口径', () => {
    expect(I18N).toContain("'settings.ai.credentials.independentHint': '这里的权限只影响 AI；CalDAV 客户端到「我的安全 → CalDAV 专用密码」设置。'");
    expect(I18N).toContain("'security.connections.independentHint': '接入凭据与 CalDAV 专用密码各自独立，权限分别设置。'");
    expect(I18N).toContain("'security.dav.independentHint': 'CalDAV 专用密码只管 CalDAV 客户端。");
  });

  it('D2-2 两步验证主位保留、副位改短', () => {
    expect(I18N).toContain("'security.dav.selfHint': '开启两步验证后，CalDAV 客户端必须用专用密码登录（主密码会返回 401）。'");
    expect(I18N).toContain("'security.self.davHint': '连不上时先确认客户端用的是专用密码，不是主密码。'");
  });

  it('D2-3 写入方式与时间窗口只改副位', () => {
    expect(I18N).toContain("'settings.ai.editor.block.operationHint': '「提案」需要你在 FnCal 里确认");
    expect(I18N).toContain("'settings.ai.writeMode.hintProposal': '提案模式的写入要你批准后才生效。'");
    expect(I18N).toContain("'settings.ai.editor.windowHint': '默认过去 7 天、未来 90 天");
    expect(I18N).toContain("'settings.ai.editor.block.windowHint': '只限 AI 能读到的范围；「不限制」为该侧不限。'");
  });

  it('D2-5 网络不可用两句改短，offline.body 保持原文', () => {
    expect(I18N).toContain("'login.error.network': '登录失败：无法连接服务器。请确认服务已启动后重试。'");
    expect(I18N).toContain("'error.network': '无法连接服务器。请检查网络后重试。'");
    expect(I18N).toContain("'offline.body': '无法连接服务器，本机也没有可用的缓存。请恢复连接后重试。'");
  });

  it('D2-6 绑定态只留合并句', () => {
    expect(I18N).not.toContain('editor.attachmentFolderReadOnly');
    expect(I18N).toContain("'editor.folderReadOnly': '只读：附件跟随 NAS 目录增删；要上传或删除，请在 NAS 上做。'");
    expect(MODAL).toContain('fields.attachmentStorage.hidden = true;');
  });
});

describe('0.9.20 D3 同文双 key 合并', () => {
  it('D3-1 四个重复 key 已删', () => {
    for (const key of ['empty.noResults', 'recurrence.option.monthlyByLastWeekday', 'recurrence.option.monthlyByNth', 'io.subscribe.urlInvalid']) {
      expect(I18N).not.toContain(`'${key}'`);
    }
  });

  it('D3-2 引用改指向保留 key', () => {
    expect(RECURRENCE).toContain("t('recurrence.preset.monthlyLast', {");
    expect(RECURRENCE).toContain("t('recurrence.preset.monthly', {");
    expect(RECURRENCE).not.toContain('recurrence.option.monthlyByLastWeekday');
    expect(RECURRENCE).not.toContain('recurrence.option.monthlyByNth');
    expect(DATA_IO).toContain("t('calendar.subscription.urlInvalid')");
    expect(DATA_IO).not.toContain("t('io.subscribe.urlInvalid')");
    expect(I18N).toContain("'search.empty.noMatch': '没有匹配「{query}」的事件。'");
  });

  it('D3-3 error.conflict 与 error.precondition 按裁定各留一条', () => {
    const text = '数据已被其他设备修改。本次修改没有写入。请刷新后重试。';
    expect(I18N.split(text).length - 1).toBe(2);
  });
});
