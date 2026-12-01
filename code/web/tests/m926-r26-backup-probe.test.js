/**
 * 0.9.26 R26：三态「测试写入」按钮共用件（`probe-button.js`）。
 *
 * 口径（`product/0.9.26-批次口径.md` §R26）：
 *   - 附件存放位置与备份位置用同一份实现，四个备份目标共用一个按钮；
 *   - 默认「测试写入」/ 点击中「测试中…」不可点 / 成功绿底「可写」/ 失败红底「不可用」；
 *   - 结束后恢复可点，可再点重测；连点只发一次请求；
 *   - 结果只由按钮本体表达，页面不再出结论行；失败原因 toast 一次。
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createProbeButton } from '../src/js/probe-button.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const READ = (rel) => readFileSync(join(root, rel), 'utf8');
const probe = READ('src/js/probe-button.js');
const backup = READ('src/js/backup-settings.js');
const account = READ('src/js/account-dialog.js');
const i18n = READ('src/i18n/zh-CN.js');

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function labels() {
  return {
    label: '测试写入',
    busyLabel: '测试中…',
    okLabel: '可写',
    failLabel: '不可用',
  };
}

describe('0.9.26 R26 三态探测按钮', () => {
  it('R26-1 默认态可点，进「测试中…」时不可点，成功后给「可写」并恢复可点', async () => {
    let resolveRun;
    const run = vi.fn(() => new Promise((resolve) => { resolveRun = resolve; }));
    const button = createProbeButton({ ...labels(), run });
    expect(button.textContent).toBe('测试写入');
    expect(button.disabled).toBe(false);

    button.click();
    await flush();
    expect(run).toHaveBeenCalledTimes(1);
    expect(button.textContent).toBe('测试中…');
    expect(button.disabled).toBe(true);

    resolveRun({ ok: true });
    await flush();
    expect(button.textContent).toBe('可写');
    expect(button.dataset.state).toBe('ok');
    expect(button.disabled).toBe(false);
  });

  it('R26-2 连点只发一次请求；结束后可再点重测', async () => {
    let resolveRun;
    const run = vi.fn(() => new Promise((resolve) => { resolveRun = resolve; }));
    const button = createProbeButton({ ...labels(), run });

    button.click();
    button.click();
    button.click();
    await flush();
    expect(run).toHaveBeenCalledTimes(1);

    resolveRun({ ok: true });
    await flush();
    button.click();
    await flush();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('R26-3 失败给「不可用」+ 红底，并把原因交给 onFail 一次', async () => {
    const onFail = vi.fn();
    const button = createProbeButton({
      ...labels(),
      run: async () => ({ ok: false, message: '连接被拒绝' }),
      onFail,
    });
    button.click();
    await flush();
    expect(button.textContent).toBe('不可用');
    expect(button.dataset.state).toBe('fail');
    expect(onFail).toHaveBeenCalledTimes(1);
    expect(onFail).toHaveBeenCalledWith('连接被拒绝');
    expect(button.disabled).toBe(false);
  });

  it('R26-4 抛异常按失败处理，不把按钮卡在「测试中…」', async () => {
    const onFail = vi.fn();
    const button = createProbeButton({
      ...labels(),
      run: async () => { throw new Error('网络错误'); },
      onFail,
    });
    button.click();
    await flush();
    expect(button.textContent).toBe('不可用');
    expect(button.dataset.state).toBe('fail');
    expect(onFail).toHaveBeenCalledWith('网络错误');
    expect(button.disabled).toBe(false);
  });

  it('R26-5 禁用时不发请求；运行中改权限不提前解禁', async () => {
    let resolveRun;
    const run = vi.fn(() => new Promise((resolve) => { resolveRun = resolve; }));
    const button = createProbeButton({ ...labels(), run, disabled: true });
    button.click();
    await flush();
    expect(run).not.toHaveBeenCalled();
    expect(button.disabled).toBe(true);

    button.setDisabled(false);
    button.click();
    await flush();
    expect(run).toHaveBeenCalledTimes(1);

    // 运行中同步权限（例如 canEdit 变 false）不能把按钮提前点亮。
    button.setDisabled(false);
    expect(button.disabled).toBe(true);
    resolveRun({ ok: true });
    await flush();
    expect(button.disabled).toBe(false);
  });

  it('R26-6 没有目标时退回默认文字，不留下一次的颜色', async () => {
    const button = createProbeButton({ ...labels(), run: async () => ({ skip: true }) });
    button.click();
    await flush();
    expect(button.textContent).toBe('测试写入');
    expect(button.dataset.state).toBeUndefined();
    expect(button.disabled).toBe(false);
  });
});

describe('0.9.26 R26 两处同一份、不写页面文字', () => {
  it('R26-7 附件与备份都从 probe-button.js 取同一个件', () => {
    expect(account).toContain("import { createProbeButton } from './probe-button.js'");
    expect(backup).toContain("import { createProbeButton } from './probe-button.js'");
    // 附件侧不再手写三段文字与 dataset 开关。
    expect(account).not.toMatch(/attachmentRootTest\.textContent/);
    expect(account).toContain('attachmentRootTest.setDisabled(!canEdit)');
  });

  it('R26-8 备份侧删掉 testState 结论行，按钮用共用件', () => {
    expect(backup).not.toContain('testState');
    expect(backup).toContain('const testButton = createProbeButton({');
    // 0.9.26 R36：两处都不再各传 class，统一走共用件默认的 `btn settings__btn`
    // （`btn` 给边框、`settings__btn` 是状态色钩子；早先备份传 `btn` 导致「可写」不变绿）。
    expect(backup).not.toContain("className: 'btn'");
    expect(account).not.toContain('className:');
    expect(backup).toMatch(/section\(t\('settings\.advanced\.backup\.destination'\), \[destSeg, nasBox, webdavBox, s3Box, testButton\]\)/);
    // 失败原因只 toast 一次，成功不再弹 toast。
    expect(backup).toMatch(/toast\(message, \{ variant: 'danger' \}\)/);
    expect(backup).not.toMatch(/toast\(t\('settings\.advanced\.backup\.testOk'\)\)/);
  });

  it('R26-9 自动备份开关仍先探测再落库，且探测不再写页面文字', () => {
    expect(backup).toMatch(/const outcome = await probeDestination\(\);\s*\n\s*if \(!outcome\.ok\)/);
    expect(backup).not.toMatch(/runTest\(/);
  });

  it('R26-10 四个文案键是「测试写入 / 测试中… / 可写 / 不可用」', () => {
    expect(i18n).toContain("'settings.advanced.backup.probe': '测试写入'");
    expect(i18n).toContain("'settings.advanced.backup.probeBusy': '测试中…'");
    expect(i18n).toContain("'settings.advanced.backup.probeOk': '可写'");
    expect(i18n).toContain("'settings.advanced.backup.probeFail': '不可用'");
  });

  it('R26-12 默认 class 统一为 btn settings__btn：有边框、成功绿底、失败红底', () => {
    const css = readFileSync(join(root, 'src/styles/calendar.css'), 'utf8');
    // 共用件默认值：btn 给边框与高度，settings__btn 是状态色钩子；不再带 btn--ghost。
    expect(probe).toContain("className = 'btn settings__btn'");
    // 注释里提到旧值不算；只看 class 默认值本身不再带 ghost。
    expect(probe).not.toMatch(/className\s*=\s*'[^']*btn--ghost/);
    // 状态色仍只认 ok / fail。
    expect(css).toMatch(/\.settings__btn\[data-state='ok'\] \{[^}]*background: var\(--success-ink\)/);
    expect(css).toMatch(/\.settings__btn\[data-state='fail'\] \{[^}]*background: var\(--danger-ink\)/);
    expect(css).not.toContain(".settings__btn[data-state='warn']");
    expect(css).not.toContain(".settings__btn[data-state='unknown']");
  });

  it('R26-11 共用件本身有连点守卫与状态清理', () => {
    expect(probe).toMatch(/if \(running \|\| blocked\) return null/);
    expect(probe).toContain("button.dataset.state = outcome.ok ? 'ok' : 'fail'");
    expect(probe).toContain('button.setDisabled = setDisabled');
  });
});
