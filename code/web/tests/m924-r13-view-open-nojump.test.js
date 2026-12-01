/**
 * 0.9.29 R41：有附件时详情卡打开也不跳
 * 依据：`product/0.9.29-批次口径.md` §R41（用户在 0.9.24 R13 真机复验「有附件的情况下
 * 详情卡还是会跳一下」）
 *
 * 0.9.24 R13 只锚定顶边：卡片先按「无附件」的高度画出来，附件行异步插入后向下生长——
 * 这次长高就是用户说的那一下跳动。
 * R41 改成**挂载前先取附件列表**：卡片第一次绘制就带附件行（和 id 行），高度一次到位；
 * 顶边锚点仍然只算一次，插入后不再重算。
 * 0.9.30 R54（用户 2026-11-26）：放弃「等列表到手再挂载」，改成立即挂载 + 固定槽位——
 * 附件区先占「一行预览」（64px）的高度，列表回到后填 0/1/2 行，只有下边缘可动。
 * 所以 R41 里「没回来先不挂载」「250ms 兜底」「空列表整块消失」的断言已按 R42 改写。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

vi.mock('../src/js/api-client.js', () => ({
  listAttachments: vi.fn(async () => ({ ok: true, items: [], totalBytes: 0 })),
  uploadAttachment: vi.fn(async () => ({ ok: true })),
  deleteAttachment: vi.fn(async () => ({ ok: true })),
  getInstanceAttachmentSettings: vi.fn(async () => ({ ok: true, values: {} })),
  attachmentUrl: (id) => `/api/v1/attachments/${id}`,
}));
vi.mock('../src/js/attachment-viewer.js', () => ({ openAttachmentViewer: vi.fn() }));
vi.mock('../src/js/proposals-panel.js', () => ({ confirmAction: vi.fn() }));
vi.mock('../src/js/toast.js', () => ({ toast: vi.fn() }));

import { createEventModal } from '../src/js/modal.js';
import { DEFAULT_SETTINGS } from '../src/js/store.js';
import { listAttachments } from '../src/js/api-client.js';
import { flushView } from './view-flush.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const modalSrc = readFileSync(path.join(HERE, '..', 'src/js/modal.js'), 'utf8');

const START = new Date(2026, 11, 24, 9, 0, 0, 0).getTime();
const BASE = {
  id: 'ev1',
  calendarId: 'cal1',
  title: '打开不跳',
  start: START,
  end: START + 60 * 60 * 1000,
  color: 'blue',
  reminders: [],
};
const SINGLE = BASE;
const RICH = {
  ...BASE,
  location: '会议室 A',
  meeting: { url: 'https://meet.example.com/abc' },
};

function makeStore() {
  const settings = { ...DEFAULT_SETTINGS };
  const calendars = [{ id: 'cal1', displayName: '我的日历', type: 'vevent', color: '#3272d9' }];
  return {
    getSettings: () => ({ ...settings }),
    getCalendars: () => calendars.map((c) => ({ ...c })),
    getCalendar: (id) => calendars.find((c) => c.id === id) || null,
    isCalendarVisible: () => true,
    getEvent: () => null,
    getTask: () => null,
  };
}

const images = (n) => Array.from({ length: n }, (_, i) => ({
  id: `img${i}`,
  name: `p${i}.png`,
  mime: 'image/png',
  bytes: 1024,
}));

let modal = null;

const scrim = () => document.querySelector('.modal-scrim');
const card = () => scrim().firstElementChild;
const anchorValue = () => card().style.getPropertyValue('--modal-anchor-top');
const attachRow = () => document.querySelector('.view__attach')?.closest('.view__row') || null;

/** 记 `--modal-anchor-top` 的写入：每轮 anchorTop 先写 '0px'。 */
function watchAnchor() {
  const writes = [];
  const style = card().style;
  const orig = style.setProperty.bind(style);
  style.setProperty = (name, value, prio) => {
    if (name === '--modal-anchor-top') writes.push(value);
    return orig(name, value, prio);
  };
  return { writes, recount: () => writes.filter((v) => v === '0px').length };
}

beforeEach(() => {
  vi.clearAllMocks();
  document.body.replaceChildren();
  listAttachments.mockResolvedValue({ ok: true, items: [], totalBytes: 0 });
  modal = createEventModal({ store: makeStore() });
});

afterEach(() => {
  if (modal) modal.close();
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe('0.9.30 R54：固定槽位，打开即最终高度（列表晚到也不跳）', () => {
  it('R41-1 列表没回来之前卡片已挂载，槽位在、不跳动（R42 改成立即挂载 + 固定槽位）', () => {
    let resolve;
    listAttachments.mockImplementation(() => new Promise((res) => { resolve = res; }));
    modal.openView(SINGLE);

    // 0.9.31 R64（20:52 更正）：卡片同步挂载，附件区先按「一行预览」占位以便量锚点，缩略图等列表。
    expect(scrim()).toBeTruthy();
    expect(document.querySelector('.view__attach')).toBeTruthy();
    expect(document.querySelector('.view__attach').closest('[hidden]')).toBeNull();
    expect(document.querySelectorAll('.view__attach-thumb')).toHaveLength(0);

    resolve({ ok: true, items: images(2), totalBytes: 2048 });
  });

  it('R41-2 有附件：挂载那一刻附件行与 id 行已经在卡片里', async () => {
    listAttachments.mockResolvedValue({ ok: true, items: images(3), totalBytes: 3072 });
    modal.openView(SINGLE);
    await flushView();

    // 卡片已经在，附件行已经是内容的一部分（不是挂载后再插）。
    expect(scrim()).toBeTruthy();
    expect(attachRow()).toBeTruthy();
    expect(document.querySelectorAll('.view__attach-thumb')).toHaveLength(3);
    // id 行同一次绘制完成，且 head 带 --with-id。
    const head = document.querySelector('.modal-scrim .modal__head');
    expect(head.classList.contains('modal__head--with-id')).toBe(true);
    expect(head.querySelector('.view__storage-id').textContent).toBe('id：ev1');
  });

  it('R41-3 有附件：锚点只在挂载时算一次，之后不再重算', async () => {
    listAttachments.mockResolvedValue({ ok: true, items: images(6), totalBytes: 6144 });
    modal.openView(SINGLE);
    await flushView();

    // 挂载时算过一次（写了一次 '0px'），之后没有第二次。
    const w = watchAnchor();
    await flushView();
    expect(w.recount()).toBe(0);
    expect(anchorValue()).toMatch(/^\d+(\.\d+)?px$/);
  });

  it('R41-4 空列表：附件区 hidden 不占高，没有缩略图也没有 id 行', async () => {
    modal.openView(SINGLE);
    await flushView();

    expect(scrim()).toBeTruthy();
    // 0.9.31 R64（用户 2026-11-26 20:12「空的就不显示」）：0 条时整行 hidden，不留白。
    expect(document.querySelector('.view__attach')).toBeTruthy();
    expect(document.querySelector('.view__attach').closest('[hidden]')).toBeTruthy();
    expect(document.querySelectorAll('.view__attach-thumb')).toHaveLength(0);
    // 0.9.31 R64：id 占位在挂载时就建好，但空列表下保持隐藏、不显示文字。
    expect(document.querySelector('.view__storage-id').hidden).toBe(true);
    expect(document.querySelector('.modal__head').classList.contains('modal__head--with-id')).toBe(false);
  });

  it('R41-5 有附件：附件行在地点之后、会议链接之前', async () => {
    listAttachments.mockResolvedValue({ ok: true, items: images(1), totalBytes: 1024 });
    modal.openView(RICH);
    await flushView();

    const rows = Array.from(document.querySelector('.view__body').children);
    const attachIdx = rows.findIndex((n) => n.querySelector('.view__attach'));
    const locIdx = rows.findIndex((n) => n.textContent.includes('会议室 A'));
    const meetIdx = rows.findIndex((n) => n.querySelector('.view__join'));
    expect(attachIdx).toBeGreaterThan(locIdx);
    expect(attachIdx).toBeLessThan(meetIdx);
    expect(attachIdx).toBe(locIdx + 1);
  });

  it('R41-6 关闭后列表才返回：不挂载、不抛错', async () => {
    let resolve;
    listAttachments.mockImplementation(() => new Promise((res) => { resolve = res; }));
    modal.openView(SINGLE);
    modal.close();
    resolve({ ok: true, items: images(2), totalBytes: 2048 });
    await flushView();

    expect(document.querySelector('.modal-scrim')).toBeNull();
  });

  it('R41-7 列表晚到也没关系：先点的卡片不会盖掉后点的', async () => {
    let resolveA;
    listAttachments.mockImplementationOnce(() => new Promise((res) => { resolveA = res; }));
    listAttachments.mockResolvedValueOnce({ ok: true, items: [], totalBytes: 0 });
    modal.openView({ ...SINGLE, id: 'evA', title: '先点' });
    modal.openView({ ...SINGLE, id: 'evB', title: '后点' });
    await flushView();
    expect(document.querySelector('.view__title').textContent).toContain('后点');

    resolveA({ ok: true, items: images(2), totalBytes: 2048 });
    await flushView();
    expect(document.querySelector('.view__title').textContent).toContain('后点');
    // 前一张卡片已被换掉：它的列表晚到也不会往后点这张卡里填缩略图。
    expect(document.querySelectorAll('.view__attach-thumb')).toHaveLength(0);
  });

  it('R41-8 列表晚到：先按槽位挂载，回来只填槽位，锚点不重算', async () => {
    let resolve;
    listAttachments.mockImplementation(() => new Promise((res) => { resolve = res; }));
    modal.openView(SINGLE);
    await flushView();

    expect(scrim()).toBeTruthy();
    expect(document.querySelector('.view__attach--slot')).toBeTruthy();
    const before = anchorValue();
    const w = watchAnchor();

    resolve({ ok: true, items: images(2), totalBytes: 2048 });
    await flushView();

    expect(document.querySelectorAll('.view__attach-thumb')).toHaveLength(2);
    expect(w.recount()).toBe(0);
    expect(anchorValue()).toBe(before);
  });

  it('R41-9 12 张：仍是 10 格 +「+3」', async () => {
    listAttachments.mockResolvedValue({ ok: true, items: images(12), totalBytes: 12288 });
    modal.openView(RICH);
    await flushView();

    expect(document.querySelectorAll('.view__attach')).toHaveLength(1);
    expect(document.querySelectorAll('.view__attach-thumb')).toHaveLength(10);
    expect(document.querySelector('.view__attach-thumb--more').textContent).toBe('+3');
  });

  it('R41-10 源码：R42 固定槽位（无 250ms 兜底、无 fillViewAttachments）', () => {
    const from = modalSrc.indexOf('function loadViewAttachments(');
    const to = modalSrc.indexOf('const VIEW_THUMB_CELLS', from);
    expect(from).toBeGreaterThan(0);
    expect(to).toBeGreaterThan(from);
    const block = modalSrc.slice(from, to);
    const code = block.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    // R42 起没有兜底计时器，也不再有「先画矮卡、回来补行」的旧路径。
    expect(code).not.toContain('VIEW_ATTACH_WAIT_MS');
    expect(code).not.toContain('fillViewAttachments');
    // 槽位与填充都还在。
    expect(code).toContain('beginViewAttachments');
    expect(code).toContain('hydrateViewAttachments');
    expect(code).toContain('view__attach--slot');
  });
});
