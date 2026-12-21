/**
 * 1.0.0 P1（日历共享，前端接线）：字段透传 / 只读守卫 / REST 路径 / 邀请状态源。
 *
 * 后端契约见 `code/app/api/shares.mjs`（W15 已交付）。这里只锁前端这一层：
 *   1. `normalizeCalendar` 必须把 shared / sharedBy / role / ownerId 透传下来，
 *      未知 role 一律按 read（fail-closed，不能默认成可写）；
 *   2. `isCalendarWritable` 对只读共享日历为 false，`saveEvent` 必须抛
 *      `calendar_read_only` 且不落任何写请求（编辑器入口之外的第二道闸）；
 *   3. 共享 REST 包装打到约定的 URL 与动词（GET /api/v1/users、
 *      /api/v1/shares/invites/<id>/accept、/api/v1/calendars/<id>/shares[/<uid>]）；
 *   4. 邀请状态源：失败按 0 条（fail-closed），接受后计数归零。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const { createStore, DEFAULT_SETTINGS } = await import('../src/js/store.js');
const { createApp } = await import('../src/js/app.js');
const { createRestKv } = await import('../src/js/kv-rest.js');
const { openShareDialog } = await import('../src/js/share-dialog.js');
const badge = await import('../src/js/share-badge.js');

const flush = async () => {
  for (let i = 0; i < 3; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

function makeCalendars() {
  return [
    {
      id: 'default', displayName: '我的日历', type: 'vevent', color: '#2f5e9e', order: 0, protected: true,
    },
    {
      id: 'tasks', displayName: '任务', type: 'vtodo', color: '#8a94a6', order: 1, protected: true,
    },
    {
      id: 'shared-ro',
      displayName: '产品周会',
      type: 'vevent',
      color: '#088657',
      order: 2,
      shared: true,
      sharedBy: '张三',
      role: 'read',
      ownerId: 'u-a',
    },
    {
      id: 'shared-rw',
      displayName: '团队排期',
      type: 'vevent',
      color: '#a15c00',
      order: 3,
      shared: true,
      sharedBy: '李四',
      role: 'write',
      ownerId: 'u-b',
    },
    {
      id: 'shared-weird',
      displayName: '未知档',
      type: 'vevent',
      color: '#555555',
      order: 4,
      shared: true,
      sharedBy: '王五',
      role: 'admin',
      ownerId: 'u-c',
    },
  ];
}

function makeBackend() {
  const writes = [];
  return {
    writes,
    listCalendars: async () => makeCalendars().map((cal) => ({ ...cal })),
    set: async (key, value) => {
      writes.push({ key, value });
    },
    del: async (key) => {
      writes.push({ key, deleted: true });
    },
    list: async () => [],
    get: async () => null,
  };
}

describe('1.0.0 P1 共享日历前端接线', () => {
  let store;

  beforeEach(async () => {
    store = createStore(makeBackend());
    await store.refreshCalendars();
  });

  it('M100-UI-1 日历字段透传：shared / sharedBy / role / ownerId', () => {
    const read = store.getCalendar('shared-ro');
    expect(read.shared).toBe(true);
    expect(read.sharedBy).toBe('张三');
    expect(read.role).toBe('read');
    expect(read.ownerId).toBe('u-a');

    const own = store.getCalendar('default');
    expect(own.shared).toBe(false);
    expect(own.role).toBe('owner');
  });

  it('M100-UI-2 未知 role 按只读（fail-closed），不能当成可写', () => {
    const weird = store.getCalendar('shared-weird');
    expect(weird.shared).toBe(true);
    expect(weird.role).toBe('read');
    expect(store.isCalendarWritable('shared-weird')).toBe(false);
  });

  it('M100-UI-3 isCalendarWritable：自己的 / 读写的可写，只读共享不可写', () => {
    expect(store.isCalendarWritable('default')).toBe(true);
    expect(store.isCalendarWritable('shared-rw')).toBe(true);
    expect(store.isCalendarWritable('shared-ro')).toBe(false);
  });

  it('M100-UI-4 saveEvent 写入只读共享日历：抛 calendar_read_only，且不发写请求', async () => {    const backend = makeBackend();
    const local = createStore(backend);
    await local.refreshCalendars();
    await expect(local.saveEvent({
      title: '不该写进去',
      start: Date.UTC(2026, 11, 8, 1),
      end: Date.UTC(2026, 11, 8, 2),
      calendarId: 'shared-ro',
    })).rejects.toMatchObject({ code: 'calendar_read_only', status: 403 });
    expect(backend.writes).toEqual([]);
  });

  it('M100-UI-5 共享 REST 包装打到约定 URL 与动词', async () => {
    const calls = [];
    const request = async (path, options = {}) => {
      calls.push({ path, method: options.method || 'GET', body: options.body });
      if (path === '/api/v1/users') return { ok: true, users: [{ id: 'u-a', displayName: '张三' }] };
      if (path === '/api/v1/shares/invites') return { ok: true, invites: [], count: 0 };
      if (path === '/api/v1/calendars/c1/shares') {
        return {
          ok: true,
          shares: [],
          pending: [{ inviteId: 'inv_1', toUserId: 'u-c', displayName: '小 C', role: 'read', createdAt: '' }],
        };
      }
      return { ok: true };
    };
    const api = createRestKv({ request });

    await api.listUsers();
    await api.listShareInvites();
    await api.acceptShareInvite('i 1');
    await api.rejectShareInvite('i-2');
    const calendarShares = await api.listCalendarShares('c1');
    await api.addCalendarShare('c1', { toUserId: 'u-b', role: 'write' });
    await api.updateCalendarShare('c1', 'u-b', 'read');
    await api.removeCalendarShare('c1', 'u-b');
    await api.revokeShareInvite('inv_1');

    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'GET /api/v1/users',
      'GET /api/v1/shares/invites',
      'POST /api/v1/shares/invites/i%201/accept',
      'POST /api/v1/shares/invites/i-2/reject',
      'GET /api/v1/calendars/c1/shares',
      'POST /api/v1/calendars/c1/shares',
      'PATCH /api/v1/calendars/c1/shares/u-b',
      'DELETE /api/v1/calendars/c1/shares/u-b',
      'DELETE /api/v1/shares/invites/inv_1',
    ]);
    expect(calls[5].body).toEqual({ toUserId: 'u-b', role: 'write' });
    expect(calls[6].body).toEqual({ role: 'read' });
    // 1.0.0 P1 补口：pending 随成员接口一起返回，撤销用真实 inviteId。
    expect(calendarShares.pending).toHaveLength(1);
    expect(calendarShares.pending[0].inviteId).toBe('inv_1');
  });
  it('M100-UI-8 行菜单「共享」已启用；只读共享不再显示改色/删除入口', async () => {
    const fs = await import('node:fs');
    const nodePath = await import('node:path');
    // 不用 import.meta.url：vite 的 asset 插件会去 realpath，沙箱里 spawn EPERM。
    const appSource = fs.readFileSync(nodePath.join(process.cwd(), 'src/js/app.js'), 'utf8');
    expect(appSource).toContain("label: t('calendar.share'), action: () => actions.calendarShare(cal)");
    expect(appSource).not.toContain("label: t('calendar.share'), action: null, disabled: true");
    // 1.0.19 B5/G14：共享日历成员不显示「共享」，改为「退出共享」；颜色属本地偏好，
    // 只读成员也可改，因此不再按 role === 'read' 隐藏改色；删除/清空仍只给发起人。
    expect(appSource).toContain("cal.shared === true && cal.role !== 'owner'");
    expect(appSource).toContain("label: t('share.dialog.leave')");
  });
});

describe('1.0.0 P1 共享信息在日历设置弹窗（W20 用户改口径）', () => {
  afterEach(() => document.body.replaceChildren());

  it('M100-UI-10 共享日历：弹窗显示「发起人 / 我的权限」，只读档无保存按钮', async () => {
    const { openCalendarSettings } = await import('../src/js/calendar-dialog.js');
    openCalendarSettings({
      calendar: {
        id: 'shared-ro',
        displayName: '项目排期',
        type: 'vevent',
        color: '#2f5e9e',
        shared: true,
        sharedBy: '管理员',
        role: 'read',
      },
      onSave: () => {},
    });
    const rows = [...document.querySelectorAll('.cal-share-info__row')];
    expect(rows.length).toBe(2);
    expect(rows[0].textContent).toContain('发起人');
    expect(rows[0].textContent).toContain('管理员');
    expect(rows[1].textContent).toContain('我的权限');
    expect(rows[1].textContent).toContain('只读');
    // 只读档不渲染保存按钮（后端会 403，界面先关掉入口）。
    expect(document.querySelector('.cal-dialog button[type="submit"]')).toBeNull();
  });

  it('M100-UI-11 读写共享：我的权限显示「读写」；侧栏源码不再渲染共享小字', async () => {
    const fs = await import('node:fs');
    const nodePath = await import('node:path');
    const source = fs.readFileSync(nodePath.join(process.cwd(), 'src/js/sidebar.js'), 'utf8');
    expect(source).not.toContain('cal-row__shared');
    expect(source).not.toContain("t('share.row.");

    const { openCalendarSettings } = await import('../src/js/calendar-dialog.js');
    openCalendarSettings({
      calendar: {
        id: 'shared-rw',
        displayName: '项目排期',
        type: 'vevent',
        color: '#2f5e9e',
        shared: true,
        sharedBy: '管理员',
        role: 'write',
      },
      onSave: () => {},
    });
    const values = [...document.querySelectorAll('.cal-share-info__value')].map((n) => n.textContent);
    expect(values[0]).toBe('管理员');
    expect(values[1]).toBe('读写');
  });

  it('M100-UI-12 自己的日历：没有共享信息区', async () => {
    const { openCalendarSettings } = await import('../src/js/calendar-dialog.js');
    openCalendarSettings({
      calendar: { id: 'default', displayName: '我的日历', type: 'vevent', color: '#2f5e9e', protected: true },
      onSave: () => {},
    });
    expect(document.querySelector('.cal-share-info')).toBeNull();
  });
});

describe('1.0.0 P1 共享弹窗「待接受」行', () => {
  afterEach(() => document.body.replaceChildren());

  it('M100-UI-9 发起人打开弹窗：渲染服务端 pending，撤销后行消失', async () => {
    const store = {
      listCalendarShares: vi.fn(async () => ({
        shares: [{ uid: 'u-b', role: 'read', displayName: '小 B' }],
        pending: [{
          inviteId: 'inv_1', toUserId: 'u-c', role: 'write', displayName: '小 C', createdAt: '2026-12-05T00:00:00.000Z',
        }],
      })),
      listShareUsers: vi.fn(async () => [{ id: 'u-c', displayName: '小 C' }]),
      revokeShareInvite: vi.fn(async () => ({ ok: true, revoked: true })),
      addCalendarShare: vi.fn(),
      updateCalendarShare: vi.fn(),
      removeCalendarShare: vi.fn(),
    };
    const close = openShareDialog({ calendar: { id: 'c1', displayName: '团队日历' }, store });
    await flush();

    const rows = document.querySelectorAll('.share-row');
    expect(rows.length).toBe(2);
    const pendingRow = document.querySelector('.share-row--pending');
    expect(pendingRow).toBeTruthy();
    expect(pendingRow.textContent).toContain('小 C');
    expect(pendingRow.textContent).toContain('待接受');

    pendingRow.querySelector('.share-row__remove').click();
    await flush();
    // 1.0.19 C3：撤销邀请要二次确认。
    const confirm = document.querySelector('.settings-confirm');
    expect(confirm).toBeTruthy();
    confirm.querySelector('.btn--danger').click();
    await flush();
    expect(store.revokeShareInvite).toHaveBeenCalledWith('inv_1');
    expect(document.querySelectorAll('.share-row--pending').length).toBe(0);
    expect(document.querySelectorAll('.share-row').length).toBe(1);
    close();
  });
});

describe('1.0.0 P1 共享邀请状态源', () => {
  afterEach(() => {
    badge.stopShareBadge();
    badge.__resetShareBadgeForTest();
  });

  it('M100-UI-6 拉取成功计数；失败按 0 条（fail-closed）', async () => {
    badge.__resetShareBadgeForTest();
    const source = {
      listShareInvites: vi.fn(async () => ({
        invites: [{ id: 'i1', calendarName: '产品周会', fromName: '张三' }],
        count: 1,
      })),
    };
    badge.startShareBadge(source);
    await badge.refreshShareBadge();
    expect(badge.getShareBadgeState().count).toBe(1);

    source.listShareInvites.mockRejectedValueOnce(new Error('network'));
    await badge.refreshShareBadge();
    expect(badge.getShareBadgeState()).toMatchObject({ count: 0, invites: [], loaded: true });
  });

  it('M100-UI-7 接受邀请走 store 并刷新计数', async () => {
    badge.__resetShareBadgeForTest();
    let pending = true;
    const source = {
      listShareInvites: vi.fn(async () => ({ invites: pending ? [{ id: 'i1' }] : [], count: pending ? 1 : 0 })),
      acceptShareInvite: vi.fn(async () => {
        pending = false;
        return { ok: true, accepted: true };
      }),
    };
    badge.startShareBadge(source);
    await badge.refreshShareBadge();
    expect(badge.getShareBadgeState().count).toBe(1);

    await badge.acceptShareInvite('i1');
    expect(source.acceptShareInvite).toHaveBeenCalledWith('i1');
    expect(badge.getShareBadgeState().count).toBe(0);
  });
});

describe('1.0.0 P1 审查修复（H3 / M6）', () => {
  afterEach(() => document.body.replaceChildren());

  it('M100-UI-13 H3 单日历模式：只读共享日历 saveEvent 仍抛 calendar_read_only，不写 legacy 键', async () => {
    // 单日历模式（后端没有 listCalendars）原本整段 guard 被 multiCalendar 短路；
    // 这里用 updateCalendar 让 store 认识一个只读共享日历，再走 saveEvent 兜底。
    const backend = {
      writes: [],
      set: async (key, value) => { backend.writes.push({ key, value }); },
      del: async (key) => { backend.writes.push({ key, deleted: true }); },
      list: async () => [],
      get: async () => null,
      updateCalendar: async (id, patch) => ({
        ok: true,
        calendar: { id, displayName: '共享只读', type: 'vevent', color: '#2f5e9e', shared: true, role: 'read', sharedBy: '张三', ...patch },
      }),
    };
    const single = createStore(backend);
    await single.refreshCalendars();
    await single.updateCalendar('shared-ro', {});
    expect(single.isCalendarWritable('shared-ro')).toBe(false);
    await expect(single.saveEvent({
      title: '不该写进去',
      start: Date.UTC(2026, 11, 9, 1),
      end: Date.UTC(2026, 11, 9, 2),
      calendarId: 'shared-ro',
    })).rejects.toMatchObject({ code: 'calendar_read_only', status: 403 });
    expect(backend.writes).toEqual([]);
  });

  it('M100-UI-14 M6 共享日历（读写档）不显示「共享」按钮，自己的日历显示', async () => {
    const { openCalendarSettings } = await import('../src/js/calendar-dialog.js');
    openCalendarSettings({
      calendar: { id: 'shared-rw', displayName: '团队排期', type: 'vevent', color: '#2f5e9e', shared: true, sharedBy: '管理员', role: 'write' },
      onShare: () => {},
      onSave: () => {},
    });
    expect(document.querySelector('.cal-share')).toBeNull();
    document.body.replaceChildren();

    openCalendarSettings({
      calendar: { id: 'default', displayName: '我的日历', type: 'vevent', color: '#2f5e9e', protected: true },
      onShare: () => {},
      onSave: () => {},
    });
    expect(document.querySelector('.cal-share')).not.toBeNull();
  });
});

describe('1.0.0 P1 回到前台重拉日历与共享状态（必修 3）', () => {
  let app;
  let store;

  /**
   * 模拟后端改权限：降权在下一次 refreshCalendars 返回时才落到 store，
   * 这样「回到前台之前」store 里仍是旧值，才能测出刷新前后的差异。
   */
  function makeLiveStore() {
    let calendars = [
      { id: 'default', displayName: '我的日历', type: 'vevent', color: '#2f5e9e', role: 'owner' },
      {
        id: 'shared-rw', displayName: '团队排期', type: 'vevent', color: '#a15c00',
        shared: true, sharedBy: '管理员', role: 'write', ownerId: 'u-a',
      },
    ];
    let downgradePending = false;
    const settings = { ...DEFAULT_SETTINGS, defaultView: 'month' };
    const listeners = new Set();
    const emit = () => { for (const fn of [...listeners]) fn(); };
    const api = {
      refreshes: 0,
      applyDowngrade() {
        downgradePending = true;
      },
      getSettings: () => ({ ...settings }),
      subscribe: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
      getCalendars: () => calendars.map((cal) => ({ ...cal })),
      getCalendar: (id) => calendars.find((cal) => cal.id === id) || null,
      isCalendarWritable: (id) => {
        const cal = calendars.find((item) => item.id === id);
        if (!cal) return false;
        return !(cal.shared === true && cal.role !== 'write');
      },
      isCalendarVisible: (id) => {
        const cal = calendars.find((item) => item.id === id);
        return Boolean(cal) && cal.hidden !== true;
      },
      refreshCalendars: async () => {
        api.refreshes += 1;
        if (downgradePending) {
          downgradePending = false;
          calendars = calendars.map((cal) => (cal.id === 'shared-rw' ? { ...cal, role: 'read' } : cal));
        }
        emit();
        return { ok: true };
      },
      getAllEvents: () => [],
      getEventsInRange: () => [],
      getAllTasks: () => [],
      getTasksInRange: () => [],
      getEvent: () => null,
      getTask: () => null,
      saveSettings: async (patch) => Object.assign(settings, patch),
      saveEvent: async (event) => event,
      deleteEvent: async () => {},
      saveTask: async (task) => task,
      deleteTask: async () => {},
      toggleTask: async () => {},
    };
    return api;
  }

  beforeEach(() => {
    window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
    store = makeLiveStore();
    const root = document.createElement('div');
    root.className = 'app-root';
    document.body.append(root);
    app = createApp(root, { store, user: { username: 'x' } });
  });

  afterEach(() => {
    if (app) app.destroy();
    app = null;
    delete document.documentElement.dataset.theme;
    document.querySelectorAll('.toast, .ctx-menu, .app-root, .modal-scrim').forEach((node) => node.remove());
    document.body.replaceChildren();
  });

  it('M100-UI-15 切回窗口重拉：降权后 role 跟到 read，日历不可写', async () => {
    expect(store.getCalendar('shared-rw').role).toBe('write');
    expect(store.isCalendarWritable('shared-rw')).toBe(true);
    const before = store.refreshes;

    store.applyDowngrade();
    window.dispatchEvent(new Event('focus'));
    await flush();

    expect(store.refreshes).toBe(before + 1);
    expect(store.getCalendar('shared-rw').role).toBe('read');
    expect(store.isCalendarWritable('shared-rw')).toBe(false);
  });

  it('M100-UI-16 编辑窗开着时被降权：回到前台关窗并提示只读', async () => {
    app.restoreDraft({
      mode: 'event',
      values: {
        title: '改时间', calendarId: 'shared-rw', startDate: '2026-12-08', endDate: '2026-12-08',
        startTime: '09:00', endTime: '10:00',
      },
    });
    expect(document.querySelector('.modal-scrim')).not.toBeNull();

    store.applyDowngrade();
    window.dispatchEvent(new Event('focus'));
    await flush();

    expect(document.querySelector('.modal-scrim')).toBeNull();
    const toastText = Array.from(document.querySelectorAll('.toast')).map((node) => node.textContent).join(' ');
    expect(toastText).toContain('只读');
  });
});
