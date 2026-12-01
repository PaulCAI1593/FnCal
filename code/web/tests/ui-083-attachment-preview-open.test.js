/**
 * 0.9.12（P11）：编辑器附件列表的文件名可以点开预览层。
 *
 * 用户 2026-11-23 决定「加预览和下载」：文件名从纯文本改成按钮，
 * 点开与详情卡同一个预览层（openAttachmentViewer），图片 / PDF 直接看、有下载、ESC 可关。
 * 目录项仍进子目录；删除按钮、大小显示、只读浏览（linkedRead）分支不动。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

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
import { openAttachmentViewer } from '../src/js/attachment-viewer.js';

const START = new Date(2026, 10, 20, 9, 0, 0, 0).getTime();
const END = START + 60 * 60 * 1000;

const EVENT = {
  id: 'ev1',
  calendarId: 'cal1',
  title: '预览附件',
  start: START,
  end: END,
  color: 'blue',
  reminders: [],
};

function item(over = {}) {
  return {
    id: 'a1',
    name: 'notes.txt',
    mime: 'text/plain',
    bytes: 1024,
    sha256: 'f'.repeat(64),
    createdAt: '2026-11-19T12:00:00.000Z',
    ...over,
  };
}

function makeStore() {
  const settings = { ...DEFAULT_SETTINGS };
  return {
    getSettings: () => ({ ...settings }),
    getEvent: () => null,
    getTask: () => null,
    saveEvent: async (e) => e,
    saveTask: async (t) => t,
    deleteTask: async () => {},
    applyOutOfOffice: async () => ({ declined: [], undo() {} }),
    updateOccurrence: vi.fn(async () => ({})),
  };
}

const $ = (sel) => document.querySelector('.modal-scrim ' + sel);
const $$ = (sel) => Array.from(document.querySelectorAll('.modal-scrim ' + sel));
const flush = async () => {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

describe('0.9.12 P11：编辑器附件预览入口', () => {
  let modal;

  beforeEach(() => {
    vi.clearAllMocks();
    listAttachments.mockResolvedValue({ ok: true, items: [], totalBytes: 0 });
    modal = createEventModal({ store: makeStore() });
  });

  afterEach(() => {
    modal.close();
    document.body.innerHTML = '';
  });

  it('文件名的标签是按钮，不再是纯文本 span', async () => {
    listAttachments.mockResolvedValue({
      ok: true,
      items: [item(), item({ id: 'a2', name: 'report.pdf', mime: 'application/pdf', bytes: 2048 })],
      totalBytes: 3072,
    });
    modal.openEdit(EVENT);
    await flush();

    const opens = $$('.attach__open');
    expect(opens).toHaveLength(2);
    for (const node of opens) {
      expect(node.tagName).toBe('BUTTON');
      expect(node.getAttribute('type')).toBe('button');
      expect(node.classList.contains('attach__name')).toBe(true);
    }
    expect($$('.attach__name').filter((node) => node.tagName === 'SPAN')).toHaveLength(0);
  });

  it('点第二个文件：把过滤后的文件列表与正确下标交给预览层', async () => {
    listAttachments.mockResolvedValue({
      ok: true,
      items: [
        item(),
        item({ id: 'a2', name: 'report.pdf', mime: 'application/pdf', bytes: 2048 }),
        item({ id: 'a3', name: 'photo.png', mime: 'image/png', bytes: 4096 }),
      ],
      totalBytes: 7168,
    });
    modal.openEdit(EVENT);
    await flush();

    $$('.attach__open')[1].dispatchEvent(new Event('click', { bubbles: true }));
    expect(openAttachmentViewer).toHaveBeenCalledTimes(1);
    const arg = openAttachmentViewer.mock.calls[0][0];
    expect(arg.items.map((entry) => entry.id)).toEqual(['a1', 'a2', 'a3']);
    expect(arg.index).toBe(1);
  });

  // 0.9.15 任务 C（规格 1 §5；派单 part 44 #4714）：B 态改递归一次性列全树后，
  // 不再有目录行与「逐层进入」交互；旧断言（点 .attach__dir 进子目录）随口径作废，
  // 用例保留、只把断言换成「目录项不进列表」。
  it('目录项不再进列表（递归后无逐层浏览）；文件行仍可点开预览', async () => {
    listAttachments.mockResolvedValue({
      ok: true,
      items: [item({ id: 'd1', type: 'dir', rel: '2026/', name: '2026', mime: '' }), item()],
      totalBytes: 1024,
    });
    modal.openEdit(EVENT);
    await flush();

    expect($$('.attach__dir')).toHaveLength(0);
    expect($$('.attach__open')).toHaveLength(1);
    $$('.attach__open')[0].dispatchEvent(new Event('click', { bubbles: true }));
    const arg = openAttachmentViewer.mock.calls[0][0];
    expect(arg.items).toHaveLength(1);
    expect(arg.index).toBe(0);
  });

  // 0.9.15 任务 C（规格 1 §4 末条；派单 part 44 #4714）：只读分支的文件名改成可点开预览，
  // 只是不给删除按钮；旧断言「保持纯文本」被规格取代，用例保留、断言改到新口径。
  it('只读浏览分支：文件名可点开预览，但不给删除按钮', async () => {
    listAttachments.mockResolvedValue({
      ok: true,
      storage: 'linked',
      items: [item()],
      totalBytes: 1024,
    });
    modal.openEdit(EVENT);
    await flush();

    expect($$('.attach__open')).toHaveLength(1);
    expect($$('.attach__name')).toHaveLength(1);
    expect($$('.attach__name')[0].tagName).toBe('BUTTON');
    expect($$('.attach__remove')).toHaveLength(0);
    $$('.attach__open')[0].dispatchEvent(new Event('click', { bubbles: true }));
    const arg = openAttachmentViewer.mock.calls[0][0];
    expect(arg.items).toHaveLength(1);
    expect(arg.index).toBe(0);
  });
});
