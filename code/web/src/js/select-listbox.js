/**
 * 0.7.5（用户「下拉菜单的UI要符合整体设计」）：把原生 `<select>` 换成与全站
 * 同一套令牌的自定义 listbox。
 *
 * 做法：保留原生 select 作为**取值与事件源**（现有代码仍读 `select.value`、
 * 仍监听 `change`），只在它后面挂一个自绘控件；选择时改 select.value 并派发
 * change，再同步显示。这样 7 处调用点只需加一行 `enhanceSelect(sel)`。
 *
 * 令牌与 `0.7.4` 的分组下拉（`.tag-editor__group-*`）、`.tag-select`、
 * `.search__tag-menu` 一致：44px 高、`--r-md`、hover 只给鼠标设备。
 */
import { el } from './dom.js';
import { createFloatingLayer } from './floating-layer.js';
import { t } from '../i18n/index.js';

/** 同一时间只开一个下拉；点外部关闭。 */
const openInstances = new Set();
let menuSeq = 0;

function closeAllBut(keep) {
  for (const inst of [...openInstances]) {
    if (inst !== keep) inst.close();
  }
}

/**
 * 0.8.52（任务书 F.8 D3）：菜单挂在 `document.body` 上，弹窗被程序化关闭
 * （提交、切页、卸载）时不会自己消失。所有弹窗的关闭路径统一调用这里。
 */
export function closeAllOpenMenus() {
  for (const inst of [...openInstances]) inst.close();
  // 兜底：曾被 close() 之外的路径隐藏、或宿主子树已被删除的菜单，把 body 上
  // 残留的节点一并清掉（D3 的验收就是「关弹窗后 body 上没有菜单」）。
  for (const menu of document.querySelectorAll('.select-listbox__menu')) menu.remove();
}

export function enhanceSelect(select) {
  if (!select || select.dataset.listbox === '1' || select.tagName !== 'SELECT') return null;
  select.dataset.listbox = '1';

  const wrapper = el('div', { class: 'select-listbox' });
  const valueEl = el('span', { class: 'select-listbox__value' });
  const trigger = el('button', {
    class: 'select-listbox__trigger',
    type: 'button',
    'aria-haspopup': 'listbox',
    'aria-expanded': 'false',
    'aria-label': select.getAttribute('aria-label') || '',
  }, [valueEl, el('span', { class: 'select-listbox__chevron', 'aria-hidden': 'true', text: '▾' })]);
  menuSeq += 1;
  const menuId = `slb-menu-${menuSeq}`;
  const menu = el('div', {
    class: 'select-listbox__menu',
    role: 'listbox',
    id: menuId,
    hidden: true,
    'data-esc-owned': '',
    'aria-label': select.getAttribute('aria-label') || '',
  });
  trigger.setAttribute('aria-controls', menuId);
  // 原生控件放进包装层里（表单取值、既有 change 监听都靠它），只是不显示。
  // 调用点可以直接用返回的 `wrapper` 代替原来的 select；若 select 已经挂在
  // 文档上，先把包装层插到它的位置，避免整棵子树被摘下来。
  const parent = select.parentNode;
  if (parent) parent.insertBefore(wrapper, select);
  wrapper.append(select, trigger);
  // 0.8.46：菜单不再留在 wrapper 内 —— CalDAV 权限下拉在表格里被
  // `.cal-table__body` / `.cal-table__cell` 的 overflow:hidden 裁掉。
  // 挂到 body 后用 fixed 按 trigger 的 rect 定位，不改表格布局。
  // 0.9.25（R24）：几何统一交给 floating-layer，菜单只在打开时挂到 body。
  const layer = createFloatingLayer(menu, trigger, { minUsable: 96 });
  if (!menu.isConnected) (document.body || wrapper).append(menu);
  select.style.display = 'none';
  select.tabIndex = -1;

  const items = () => [...menu.querySelectorAll('.select-listbox__option')];
  let api = null;

  function render() {
    const rows = [...select.options].map((option) => {
      // 0.9.38 R67（用户真机：日历下拉项前没有色点）：调用点给日历 `<option>` 加
      // `data-color`（hex），条目就渲染一个色点；普通选项（「上次使用」等）没有该
      // 属性，仍是纯文字、不多留白。文字包一层 span，`textContent` 形状不变。
      const dotColor = String(option.dataset.color || '').trim();
      const label = el('span', { class: 'select-listbox__option-label', text: option.textContent });
      const children = dotColor
        ? [el('span', { class: 'cal-select__dot', style: { background: dotColor } }), label]
        : [label];
      return el('button', {
        class: dotColor
          ? 'select-listbox__option select-listbox__option--with-dot'
          : 'select-listbox__option',
        type: 'button',
        role: 'option',
        dataset: { value: option.value },
        'aria-selected': String(option.value === select.value),
        disabled: option.disabled,
        // 0.8.52（任务书 F.8 D8）：菜单宽度跟触发器同宽，长选项会被截断；
        // 加 `title` 让鼠标悬停能看到全文，宽度算法不动。
        title: option.textContent,
        on: { click: () => choose(option.value) },
      }, children);
    });
    menu.replaceChildren(...rows);
  }

  function sync() {
    const option = [...select.options].find((row) => row.value === select.value)
      || select.options[select.selectedIndex];
    // 0.9.25（R22）：空下拉不留空白触发器，统一显示「无可选项」并禁用；
    // 选项重新填好后由调用点的 sync() 恢复。
    const empty = select.options.length === 0;
    valueEl.textContent = empty ? t('select.noOptions') : (option ? option.textContent : '');
    trigger.disabled = Boolean(select.disabled) || empty;
    trigger.setAttribute('aria-disabled', String(trigger.disabled));
    wrapper.classList.toggle('is-disabled', Boolean(select.disabled) || empty);
    for (const item of items()) {
      item.setAttribute('aria-selected', String(item.dataset.value === select.value));
    }
  }

  /* 0.7.6（用户「点旁边失焦也关闭」）：监听在 open 时挂、close 时解绑，
     不再常驻一个 document 监听；多轮开合不会累积。 */
  function onOutside(event) {
    if (!(event.target instanceof Node)) return;
    if (wrapper.contains(event.target) || menu.contains(event.target)) return;
    close(false);
  }

  /* 0.8.46：菜单脱离 wrapper 后，页面滚动/缩放会与 fixed 坐标脱节，直接关闭。
     0.9.23（R10）：菜单自身是限高后的 overflow-y:auto 滚动容器，滚它也会冒泡到
     捕获阶段的 window scroll；先放行菜单内部的滚动，否则一滚就关。 */
  function onViewportChange(event) {
    if (event && event.target instanceof Node && menu.contains(event.target)) return;
    close(false);
  }

  function bindViewport() {
    window.addEventListener('scroll', onViewportChange, true);
    window.addEventListener('resize', onViewportChange);
  }

  function unbindViewport() {
    window.removeEventListener('scroll', onViewportChange, true);
    window.removeEventListener('resize', onViewportChange);
  }

  function open() {
    if (select.disabled) return;
    closeAllBut(api);
    render();
    layer.open();
    trigger.setAttribute('aria-expanded', 'true');
    openInstances.add(api);
    document.addEventListener('pointerdown', onOutside, true);
    bindViewport();
    const list = items();
    const at = Math.max(0, list.findIndex((item) => item.getAttribute('aria-selected') === 'true'));
    if (list[at]) list[at].focus();
  }

  function close(focusTrigger = false) {
    if (menu.hidden) return;
    layer.close();
    trigger.setAttribute('aria-expanded', 'false');
    openInstances.delete(api);
    document.removeEventListener('pointerdown', onOutside, true);
    unbindViewport();
    if (focusTrigger) trigger.focus();
  }

  function choose(value) {
    if (select.value !== value) {
      select.value = value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }
    sync();
    close(true);
  }

  trigger.addEventListener('click', () => {
    if (menu.hidden) open();
    else close(true);
  });
  trigger.addEventListener('keydown', (e) => {
    if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(e.key)) {
      e.preventDefault();
      open();
    }
  });
  menu.addEventListener('keydown', (e) => {
    const list = items();
    const at = list.indexOf(document.activeElement);
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close(true);
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      if (!list.length) return;
      const step = e.key === 'ArrowDown' ? 1 : -1;
      const from = at < 0 ? (step > 0 ? -1 : 0) : at;
      list[(from + step + list.length) % list.length].focus();
      return;
    }
    if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      e.stopPropagation();
      if (list.length) (e.key === 'Home' ? list[0] : list[list.length - 1]).focus();
      return;
    }
    if (e.key === 'Enter' || e.key === ' ') {
      if (at < 0) return;
      e.preventDefault();
      e.stopPropagation();
      document.activeElement.click();
      return;
    }
    // 0.8.52（任务书 F.8 D4）：原来走 `close(false)`，菜单一藏焦点就落到 body，
    // 键盘用户接着按 Tab 会从页面开头跳。改为回焦触发器，Shift+Tab 同一条路径。
    if (e.key === 'Tab') close(true);
  });
  select.addEventListener('change', sync);
  if (typeof MutationObserver === 'function') {
    new MutationObserver(() => {
      if (!menu.hidden) render();
      sync();
    }).observe(select, { childList: true, subtree: true, attributes: true, attributeFilter: ['selected', 'disabled'] });
  }

  api = { wrapper, trigger, menu, select, open, close: () => close(false), sync };
  sync();
  trigger.setAttribute('aria-expanded', 'false');
  return api;
}
