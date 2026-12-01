/**
 * 0.9.26 R26：三态「测试写入」按钮的唯一实现。
 *
 * 0.9.22 R9（口径 §2 R9）先做在附件存放位置上，R26 抽成共用件，附件和备份两处同一份：
 * 默认态正常可点；点击后「测试中…」且不可点；成功写绿底「可写」、失败写红底「不可用」
 * （`data-state="ok" / "fail"` 由既有样式上色）；结束后恢复可点，可再点重测。
 *
 * 结果只由按钮本体表达，页面不再产生结论行；失败原因交给调用方（一般用 toast 说一次）。
 *
 * 0.9.28 R36（用户 2026-11-26）：默认 class 定为 `btn settings__btn`——`btn` 给可见边框
 * 与高度，`settings__btn` 是状态色钩子（成功绿底「可写」、失败红底「不可用」）。此前默认
 * 带 `btn--ghost` 没有边框，备份那处又自传 `btn` 丢掉状态色钩子，两处各自不对；现在
 * 两处都用默认值，不再各传 class，也就不存在第二条分支。
 * 用法：
 *   const probe = createProbeButton({
 *     label, busyLabel, okLabel, failLabel,
 *     run: async () => ({ ok: true, message: '' }),   // 允许返回布尔值
 *     onFail: (message) => toast(message),
 *   });
 *   probe.setDisabled(true);   // 跟随权限
 */
import { el } from './dom.js';

export function createProbeButton({
  label,
  busyLabel,
  okLabel,
  failLabel,
  run,
  onFail = null,
  disabled = false,
  className = 'btn settings__btn',
  ariaLabel = '',
} = {}) {
  const button = el('button', {
    class: className,
    type: 'button',
    text: label,
    ...(ariaLabel ? { 'aria-label': ariaLabel } : {}),
  });
  let running = false;
  let blocked = disabled === true;
  button.disabled = blocked;

  /** 跟随外部权限切换；正在测试时不动 disabled，结束由 activate 收尾。 */
  function setDisabled(value) {
    blocked = value === true;
    if (!running) button.disabled = blocked;
  }

  async function activate() {
    // 禁用只是外观，处理器自己再挡一次（键盘/脚本连点）。
    if (running || blocked) return null;
    running = true;
    button.disabled = true;
    button.textContent = busyLabel;
    delete button.dataset.state;
    let outcome = { ok: false, message: '' };
    try {
      const result = await run();
      if (result && typeof result === 'object' && result.skip === true) {
        button.textContent = label;
        running = false;
        button.disabled = blocked;
        return null;
      }
      outcome = result && typeof result === 'object'
        ? { ok: result.ok === true, message: result.message || '' }
        : { ok: result === true, message: '' };
    } catch (err) {
      outcome = { ok: false, message: (err && err.message) || '' };
    }
    // 先清旧色再进结论色：与 R9 一致，避免上一次的绿/红残留。
    button.textContent = outcome.ok ? okLabel : failLabel;
    button.dataset.state = outcome.ok ? 'ok' : 'fail';
    if (!outcome.ok && typeof onFail === 'function') onFail(outcome.message);
    running = false;
    button.disabled = blocked;
    return outcome.ok;
  }

  button.addEventListener('click', () => void activate());
  button.setDisabled = setDisabled;
  return button;
}
