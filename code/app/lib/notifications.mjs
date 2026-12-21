/**
 * 1.0.19 阶段 4（G10/G11/G7）：最小通知存储。
 *
 * 存储：`<root>/.notifications/<userId>.json`，每用户一个 JSON 数组，最新在前。
 * 一条记录：
 *   {
 *     id: 'ntf-<16hex>', type, at: ISO, read: false,
 *     actorId, actorName?, toUserId?, role?,
 *     calendarId?, calendarName?, objectUid?, objectTitle?, transferId?
 *   }
 *
 * 设计口径（规则表 §4.2 / §5 / §11 G10、G11）：
 * - 只存发起人/操作者名称、对象名称（日历名/日程标题）与类型，不存日程内容、
 *   描述、地点、时间。
 * - 通知文本由前端按 `type` 与这些字段生成（i18n），存储层不拼展示文案。
 * - 每用户最多保留 200 条；读/写按用户串行。
 * - 写盘用临时文件 + rename；失败只记日志，不让通知失败阻断主操作。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const LIMIT = 200;
const TYPES = new Set([
  'invite_accepted',
  'invite_rejected',
  'invite_revoked',
  'member_left',
  'share_removed',
  'role_changed',
  'calendar_deleted',
  'event_deleted',
  'member_account_deleted',
  'share_owner_account_deleted',
  'transfer_accepted',
  'transfer_declined',
  'transfer_withdrawn',
]);
const TEXT_FIELDS = ['actorId', 'actorName', 'toUserId', 'role', 'calendarId', 'calendarName', 'objectUid', 'objectTitle', 'transferId'];

function assertId(kind, value) {
  const text = String(value ?? '');
  if (!ID_RE.test(text) || text === '.' || text === '..' || text.includes('/') || text.includes('\\')) {
    const err = new Error(`invalid ${kind}`);
    err.code = 'INVALID_ID';
    throw err;
  }
  return text;
}

function cleanText(value, max = 200) {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
  return text || undefined;
}

export function createNotifications({ root, logger = null }) {
  const rootDir = path.join(path.resolve(root), '.notifications');
  const queues = new Map();

  function logEvent(event, detail = {}) {
    if (logger && typeof logger.event === 'function') logger.event(event, detail);
  }

  const fileOf = (userId) => path.join(rootDir, `${assertId('userId', userId)}.json`);

  function enqueue(userId, task) {
    const prev = queues.get(userId) || Promise.resolve();
    const next = prev.then(task, task);
    queues.set(userId, next.catch(() => {}));
    return next;
  }

  async function readAll(userId) {
    try {
      const raw = await fs.readFile(fileOf(userId), 'utf8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter((item) => item && typeof item === 'object' && item.type) : [];
    } catch {
      return [];
    }
  }

  async function writeAll(userId, list) {
    await fs.mkdir(rootDir, { recursive: true });
    const file = fileOf(userId);
    const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(list));
    try {
      await fs.rename(tmp, file);
    } catch (err) {
      await fs.unlink(tmp).catch(() => {});
      throw err;
    }
  }

  function normalize(entry) {
    if (!entry || !TYPES.has(entry.type)) return null;
    const record = {
      id: `ntf-${randomUUID().replace(/-/g, '').slice(0, 16)}`,
      type: entry.type,
      at: new Date().toISOString(),
      read: false,
    };
    for (const field of TEXT_FIELDS) {
      const value = cleanText(entry[field], field === 'calendarName' || field === 'objectTitle' ? 200 : 128);
      if (value !== undefined) record[field] = value;
    }
    return record;
  }

  /** 给某个用户追加一条通知；失败不抛出（主操作不应被通知拖垮）。 */
  async function push(userId, entry) {
    let target;
    try {
      target = assertId('userId', userId);
    } catch {
      return null;
    }
    const record = normalize(entry);
    if (!record) return null;
    try {
      return await enqueue(target, async () => {
        const list = await readAll(target);
        list.unshift(record);
        if (list.length > LIMIT) list.length = LIMIT;
        await writeAll(target, list);
        logEvent('notification-pushed', { userId: target, type: record.type });
        return record;
      });
    } catch (err) {
      logEvent('notification-write-failed', { userId: target, type: record.type, error: String((err && err.message) || err) });
      return null;
    }
  }

  async function pushMany(entries) {
    const out = [];
    for (const item of entries || []) {
      if (!item || !item.userId) continue;
      out.push(await push(item.userId, item.entry || item));
    }
    return out;
  }

  async function list(userId) {
    const target = assertId('userId', userId);
    await (queues.get(target) || Promise.resolve()).catch(() => {});
    return readAll(target);
  }

  async function markRead(userId, { ids = null, all = false } = {}) {
    const target = assertId('userId', userId);
    return enqueue(target, async () => {
      const list = await readAll(target);
      const wanted = Array.isArray(ids) ? new Set(ids.map(String)) : null;
      let updated = 0;
      for (const item of list) {
        if (item.read === true) continue;
        if (all === true || (wanted && wanted.has(String(item.id)))) {
          item.read = true;
          updated += 1;
        }
      }
      if (updated) await writeAll(target, list);
      return { updated, unread: list.filter((item) => item.read !== true).length };
    });
  }

  return { push, pushMany, list, markRead, LIMIT, TYPES };
}
