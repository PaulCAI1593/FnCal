/**
 * 0.8.52：共享日期字段（按钮 + 隐藏原生真值 + `.date-pop` 弹层）。
 *
 * 0.9.25（R24）：全站日期唯一入口。事件编辑器的 `createDateField()` 也并入这里
 * （`classNames` 传编辑器那套类名，`lunar` 传农历态读取函数，`subText:'solar'`
 * 让农历态副行显示公历 M/D），不再各写一套 DOM。
 *
 * 可见控件是按钮，原生 `<input type="date">` 只作**真值**（`tabindex="-1"`、
 * 视觉隐藏），校验 / 表单提交 / change 监听全部沿用旧管线，调用方不用改。
 */
import { el } from './dom.js';
import { icon } from './icons.js';
import { openDatePopover } from './date-popover.js';
import { fromDateTimeInputs } from './date-utils.js';
import { lunarDayLabel, lunarMonthLabel, solarToLunar } from './lib/lunar-core.js';
import { t } from '../i18n/index.js';

/** 公历真值 `YYYY-MM-DD` → 文案 `YYYY年M月D日`。非法 / 空值回空串。 */
function formatDateText(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ''));
  if (!match) return '';
  return t('editor.dateTitle.solarFull', {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
  });
}

const DEFAULT_CLASSES = {
  node: 'date-field',
  btn: 'date-field__btn',
  main: 'date-field__text',
  sub: 'date-field__sub',
  native: 'date-field__native',
};

export function createDateFieldButton({
  value = '',
  name = '',
  ariaLabel = '',
  placeholder = '',
  allowClear = false,
  weekStartsOn,
  onChange,
  // 0.9.25（R24）：农历态 + 副行；编辑器传函数，普通日期框不传。
  lunar = false,
  subText = '',
  classNames = {},
  dispatchChange = true,
  // 0.9.25（R24）：搜索框要图标与空态类，重复弹层要最早日期。
  withIcon = false,
  emptyClass = '',
  min = '',
  // 0.9.25（R24）：差异用枚举收口，不再新增布尔参数。
  // 'raw' = 主行直接显示真值 `YYYY-MM-DD`（搜索筛选），默认按中文公历文案。
  variant = '',
} = {}) {
  const cls = { ...DEFAULT_CLASSES, ...classNames };
  const main = el('span', { class: cls.main });
  const sub = el('span', { class: cls.sub });
  const input = el('input', {
    class: cls.native,
    type: 'date',
    tabindex: '-1',
    'aria-hidden': 'true',
    'aria-label': ariaLabel,
    name,
  });
  if (min) input.min = min;
  const btn = el(
    'button',
    {
      class: cls.btn,
      type: 'button',
      'aria-haspopup': 'dialog',
      'aria-label': ariaLabel || placeholder || t('dateField.placeholder'),
    },
    [main, sub],
  );

  const isLunar = () => (typeof lunar === 'function' ? Boolean(lunar()) : Boolean(lunar));

  function render() {
    const dateText = formatDateText(input.value);
    if (isLunar() && dateText) {
      const date = fromDateTimeInputs(input.value, '00:00');
      const parts = date && !Number.isNaN(date.getTime()) ? solarToLunar(date.getTime()) : null;
      if (parts) {
        main.textContent = t('editor.dateTitle.lunarFull', {
          year: parts.year,
          month: lunarMonthLabel(parts.month, parts.leap),
          day: lunarDayLabel(parts.day),
        });
        sub.textContent = subText === 'solar'
          ? `${String(date.getMonth() + 1).padStart(2, '0')}/${String(date.getDate()).padStart(2, '0')}`
          : '';
        return;
      }
    }
    main.textContent = variant === 'raw' ? input.value : dateText;
    sub.textContent = '';
    if (!dateText) {
      main.setAttribute('data-placeholder', '');
      main.textContent = placeholder || t('dateField.placeholder');
    } else {
      main.removeAttribute('data-placeholder');
    }
    if (emptyClass) main.classList.toggle(emptyClass, !dateText);
  }

  function setValue(next) {
    input.value = next || '';
    render();
  }

  function emitChange() {
    if (dispatchChange) {
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return;
    }
    if (typeof onChange === 'function') onChange(input.value);
  }

  // 外部直接改真值（旧测试、数据导出）也要重绘并通知调用方一次。
  input.addEventListener('change', () => {
    render();
    if (typeof onChange === 'function') onChange(input.value);
  });

  btn.addEventListener('click', () => {
    const weeks = typeof weekStartsOn === 'function' ? weekStartsOn() : weekStartsOn;
    openDatePopover({
      anchor: btn,
      value: input.value,
      lunar: isLunar(),
      showModeToggle: false,
      weekStartsOn: weeks,
      actions: allowClear
        ? {
            onClear: () => {
              if (!input.value) return;
              input.value = '';
              render();
              emitChange();
            },
          }
        : undefined,
      onPick: (next) => {
        if (next === input.value) return;
        input.value = next;
        render();
        emitChange();
      },
    });
  });

  function setDisabled(disabled) {
    btn.disabled = Boolean(disabled);
    input.disabled = Boolean(disabled);
  }

  if (withIcon) {
    btn.append(
      el('span', { class: 'search__date-icon', 'aria-hidden': 'true', html: icon('calendar', { size: 'sm' }) }),
    );
  }

  if (value) input.value = value;
  render();

  return {
    node: el('div', { class: cls.node }, [btn, input]),
    input,
    sync: render,
    setValue,
    setDisabled,
    icon: el('span', { class: 'date-field__icon', 'aria-hidden': 'true', html: icon('calendar') }),
  };
}
