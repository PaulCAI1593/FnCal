// 1.0.22（E4）：服务端色值的唯一权威表。
//
// 与网页 `web/src/js/colors.js` 的 EVENT_COLORS 一一对应（键名与 hex 必须一致）；
// `ical.mjs`（事件/任务手动色）、`ai-service.mjs`（MCP colors 筛选）、
// `api/calendars.mjs`（日历 REST color）都从这里取，不再各自维护一份。
//
// 两种口径，别混用：
//   normalColorValue(raw)      记录里的手动色（X-FNCAL-COLOR / MCP color 写入）：
//                              键名小写原样、HEX 转大写、非法空串。**键名不转 hex**——
//                              网页调色板按 `dataset.color === key` 比对选中态。
//   normalizeCalendarColor(raw) 日历 REST color：键名转对应 hex 落盘，HEX 原样返回，非法空串。
export const EVENT_COLOR_PALETTE = Object.freeze({
  blue: '#3171e0',
  indigo: '#5b5ef4',
  violet: '#9355dc',
  pink: '#d52f85',
  red: '#d73b3c',
  orange: '#f59e0b',
  green: '#088657',
  teal: '#078477',
  graphite: '#6b7280',
});

export const EVENT_COLOR_KEYS = Object.freeze(Object.keys(EVENT_COLOR_PALETTE));

/** 供 `Set.has` 风格调用方（ical.mjs）使用。 */
export const COLOR_PALETTE_KEYS = new Set(EVENT_COLOR_KEYS);

/** `#RRGGBB` 或带透明度的 `#RRGGBBAA`。 */
export const COLOR_HEX_RE = /^#(?:[0-9a-f]{6}|[0-9a-f]{8})$/i;

/** 日历 color 非法时的统一提示（message 写明接受形式）。 */
export const CALENDAR_COLOR_HINT = `颜色格式应为 #RRGGBB / #RRGGBBAA，或调色板键：${EVENT_COLOR_KEYS.join(' / ')}`;

/** 记录级颜色：键名小写原样，HEX 大写，其它空串。 */
export function normalColorValue(raw) {
  if (typeof raw !== 'string') return '';
  const value = raw.trim();
  if (COLOR_HEX_RE.test(value)) return value.toUpperCase();
  const key = value.toLowerCase();
  return COLOR_PALETTE_KEYS.has(key) ? key : '';
}

/** 日历 REST color：键名归一化为 hex；HEX 原样；非法空串。 */
export function normalizeCalendarColor(raw) {
  if (typeof raw !== 'string') return '';
  const value = raw.trim();
  if (COLOR_HEX_RE.test(value)) return value;
  const key = value.toLowerCase();
  return EVENT_COLOR_PALETTE[key] || '';
}

/** 任意颜色值（hex 或键名）→ 调色板键；匹配不上（自定义色/带透明度/空）返回 ''。 */
export function colorKeyOfHex(value) {
  const raw = String(value === undefined || value === null ? '' : value).trim().toLowerCase();
  if (!raw) return '';
  for (const key of EVENT_COLOR_KEYS) {
    if (EVENT_COLOR_PALETTE[key] === raw) return key;
  }
  return '';
}
