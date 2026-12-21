# FnCal MCP tool contracts

Transport: `POST /mcp`, JSON-RPC 2.0, stateless, `Authorization: Bearer fncal_ai_…`.
Every result comes back as `{ "content": [{ "type": "text", "text": "<JSON string>" }] }`. Parse `text` as JSON. Tool-level failure adds `"isError": true` and the same text shape.

All times are ISO 8601 strings. Send offsets (`2026-10-29T14:00:00+08:00`) or UTC; do not send a bare local wall time.

## list_calendars

No arguments.

```json
{ "calendars": [ { "id": "my-calendar", "name": "我的日历", "color": "#4f7cff", "access": "write", "type": "calendar" } ] }
```

- Only calendars at `read` or `write` appear. `hidden` calendars are absent entirely — no placeholder, no count.
- `access` is `"read"` or `"write"`. Use it to decide whether a write tool call is even worth attempting.
- `type` is `"calendar"` (events) or `"vtodo"` (tasks, 0.8.37). The task tools only write into a `vtodo` calendar.
- `color` is always a hex value (`#RRGGBB` / `#RRGGBBAA`). Calendar color is stored as hex: the REST API accepts the 9 palette keys or hex and normalizes a key name to its hex value; `colors` filters use palette keys only.

## list_tags

No arguments.

```json
{ "tags": [ { "id": "tag_1a2b3c4d", "name": "出行", "emoji": "🚄", "group": "旅行", "count": 12 } ] }
```

- `count` is how many events and tasks use the tag, limited to calendars this credential can read. A tag used only in calendars this credential cannot see reports `0`.
- `group` is the group name the user filed the tag under (`未分组` when it has none). Groups are managed in FnCal only.
- One tag per event. `emoji` may be an empty string for a tag created while importing a calendar whose CATEGORIES had no matching tag.
- `id` and `name` are interchangeable wherever a tool takes `tag` or `tags`.
- **What FnCal writes:** the tag's emoji goes into the **title** as `emoji 名称` (one half-width space, e.g. `🚄 出行`); `CATEGORIES` gets the bare tag name (`出行`), never the emoji. FnCal prepends the emoji itself — send a plain title and do not double it. Reading accepts `CATEGORIES:🚄 出行`, `🚄出行` and `出行`.

## create_tag

| arg | type | notes |
|---|---|---|
| `name` | string | required, 1–12 characters (the registry's limit; code points, whitespace collapsed) |
| `emoji` | string | one grapheme; optional on create, FnCal does not invent one |
| `groupId` | string | optional; omitted = the default group |

Governed by `tagWriteMode` — the same switch as `update_tag` (`proposal` by default, `direct` optional), independent of the calendar grants.

```json
// direct
{ "ok": true, "mode": "direct", "tag": { "id": "tag_1a2b3c4d", "name": "旅行", "emoji": "🧳", "group": "未分组" } }
// proposal — the registry is unchanged
{ "ok": true, "applied": false, "mode": "proposal",
  "proposal": { "id": "p_…", "action": "tag_create", "summary": "新建标签 🧳 旅行" } }
```

## update_tag

| arg | type | notes |
|---|---|---|
| `tag` | string | required; id or name |
| `emoji` | string | optional |
| `name` | string | optional, 1–12 characters |
| `groupId` | string | optional |

Governed by `tagWriteMode`, the same switch as `create_tag`. Result mirrors `create_tag`, with `tag` holding the updated tag. The proposal carries `tagId`, `before` and `after`; accepting it fails with `tag_changed` when the tag changed in the meantime.

## delete_tag

| arg | type | notes |
|---|---|---|
| `tag` | string | required; id or name |

Governed by `tagDeleteMode`. Deleting removes the tag from the registry **and clears it from every event and task that carried it, including calendars this credential cannot see** — the registry is global.

```json
{ "ok": true, "mode": "direct", "removed": { "id": "tag_1a2b3c4d", "name": "旅行" }, "affected": 12 }
```

- `affected` is the number of events and tasks whose tag was cleared.
- The proposal carries `tagId`, `before` and `affected`; the count the user sees is that number.
- `tag_exists` (name collision on create/update) → 409; `tag_not_found` (unknown tag or group) → 404. Tags are global, so neither answer depends on which calendars the credential can read.

## list_events

| arg | type | notes |
|---|---|---|
| `from` | string | ISO 8601, inclusive; omitted = start of the credential's window |
| `to` | string | ISO 8601, exclusive; omitted = end of the window |
| `calendar` | string | calendar id; omitted = all readable calendars |
| `tags` | string or string[] | optional; a tag name or id; several values mean **union** (match any), combined with the other filters as AND |
| `q` | string | optional; case-insensitive substring keyword, trimmed. Matches the event title, location and description; location/description take part only when the credential's field mask grants them. Empty = no keyword |
| `noTag` | bool | optional; `true` = only events with no tag. Cannot be combined with `tags` |
| `colors` | string or string[] | optional; palette keys `blue`, `indigo`, `violet`, `pink`, `red`, `orange`, `green`, `teal`, `graphite`; several values mean **union**. A manual color (`colorOverride`) wins; otherwise the event's own color and the calendar color both count |
| `source` | string | optional (1.0.22); `personal` or `shared`; omitted or empty = all. Shared = a shared calendar (member or owner side), or a personal-calendar event with another local-account participant (has `uid`, not organizer/self, status `needs-action` or `accepted`; `declined`, external email, and `uid`-less names do not count). ANDed with other filters. Invalid value → JSON-RPC `-32602` (`data.field: "source"`) |
| `limit` | integer | optional; 1–100, default 10. The result is cut to this many rows after ordering |

```json
{ "from": "…", "to": "…", "total": 12, "truncated": true,
  "events": [ { "uid": "…", "calendarId": "…", "title": "…", "start": "…", "end": "…",
                "allDay": false, "allDayDate": null, "allDayEndDate": null,
                "status": "confirmed", "recurring": false, "busy": true,
                "location": "…",
                "lunar": { "year": 2026, "month": 8, "day": 15, "leap": false, "text": "八月十五" },
                "lunarRule": null,
                "recurrence": null,
                "tag": { "id": "tag_1a2b3c4d", "name": "出行", "emoji": "🚄" } } ] }
```

- The returned range is the **intersection** of your `from`/`to` and the credential's window. Do not assume you got what you asked for; use the returned `from`/`to`.
- Recurring events are expanded to the occurrences inside the range, so a weekly event that started last year still appears.
- `location`, `description`, `attendees` appear **only** if the credential's field mask allows them. A missing key means "not granted".
- A calendar id that is hidden or unknown → not-found (not an empty list).
- `tag` is `null` when the event has none; it is not filtered by the field mask.
- **Search and filters (1.0.18):** `list_events` mirrors the web search box. `q` is trimmed and case-insensitive; it matches title, location and description (location/description only when the mask grants them, so a keyword can never reveal a masked field). `tags` and `colors` are unions within one argument; `q`, `noTag`, `calendar`, `from`/`to` and `tags` are ANDed. `tags` with `noTag`, an unknown `colors` key, or `limit` outside 1–100 → JSON-RPC `-32602` (`invalid`).
- **Top 10 by default:** the response carries `total` (all matching rows before the cut) and `truncated` (`total > events.length`). With `q`, rows are ordered like the web search: title prefix → title contains → other match; "now or future" (end > now) before past; future ascending by start, past descending. Without `q`, events are ordered by start ascending. Raise `limit` or narrow the range when `truncated` is true.
- **Lunar repeats (0.8.40):** a lunar series (yearly / monthly) is returned **per occurrence** inside the range — one row per date, not just the master. Each row carries `recurring: true` and `recurrenceId` (a number: the millisecond start of that occurrence's rule slot, which stays the same even after a single occurrence is moved). `lunar` is that occurrence's own lunar date.
- `lunar` (0.8.37) is the **instance's** lunar date, `{year, month, day, leap, text}`; `lunarRule` is the rule (`{rule, month, day, leap, interval, until}`) or `null`; `recurrence` is the Gregorian rule (`{freq, interval, byDay, monthlyMode, setPos, count, until}`) or `null`. None of the three is filtered by the field mask.

## get_event

| arg | type | notes |
|---|---|---|
| `uid` | string | **required**; `<uid>::<ms>` fetches one lunar occurrence (`ms` = the `recurrenceId` from `list_events`) |
| `calendarId` | string | optional; disambiguates when the same uid exists in several calendars |

```json
{ "event": { "uid": "…", "calendarId": "…", "title": "…", "start": "…", "end": "…", "location": "…" } }
```

Same not-found answer for: hidden calendar, outside the window, no such uid, another user's calendar, and a `<uid>::<ms>` whose millisecond value is not one of that series' rule slots. The text is identical on purpose — never infer which case you hit.

## find_free_slots

| arg | type | notes |
|---|---|---|
| `from` | string | ISO 8601; omitted = now |
| `to` | string | ISO 8601; omitted = next 7 days |
| `minMinutes` | number | minimum slot length, default 30 (5–1440) |

```json
{ "from": "…", "to": "…", "minMinutes": 30,
  "slots": [ { "start": "…", "end": "…" } ] }
```

- Free time only, computed across every readable+visible calendar. No titles, no calendar ids of busy blocks — that is deliberate.
- At most 200 slots are returned; if you got 200, narrow the range instead of assuming that is all.

## generate_annual_review

| arg | type | notes |
|---|---|---|
| `year` | number | year to summarise, e.g. `2026` (1970–2100); omitted = the current year |

The reply has **two content parts**: one text summary, then the card image.

```json
{ "content": [
  { "type": "text",
    "text": "2026 年度总结：共 128 条日程、5 个日历、9 个分类，最忙的是 6 月（17 条）\n保存方式：把上面这张图片存到本地即可（网页版也可在「头像菜单 → 年度总结」里保存）。" },
  { "type": "image", "data": "<base64 PNG>", "mimeType": "image/png" } ] }
```

- Read-only: it writes nothing, creates no proposal, and needs only `read` on the calendars it counts.
- Counts only calendars this credential can see — invisible calendars contribute nothing, not even to the totals or the number of calendars.
- The range is the credential's time window intersected with `year`. When the window clips the year, the text says so (「统计范围已收在你的凭据时间窗内，年份之外的日程不会计入。」). A year entirely outside the window returns the empty card, not an error.
- Empty data still renders a card: empty state, `今年还没有日程，明年继续记录`, ring centre `0`, no month-emoji row. Do not report that as a failure.
- The card is a 1080×1440 PNG built from the same layout and the same numbers as the web card (`GET /api/annual-summary`), so the image matches what the user sees in FnCal.
- If the server cannot render PNG (no vendored canvas, no card fonts, or a title contains a glyph the fonts lack), the reply degrades: the text part gains a leading sentence naming the cause and the second part is the **SVG markup** instead of an image. Save it as `.svg` and open or convert it; nothing is dropped silently.
- Show the image to the user and keep the summary sentence. Do not restate every number in prose.

## create_event

| arg | type | notes |
|---|---|---|
| `calendarId` | string | **required**, must be `access: "write"` |
| `title` | string | required unless `ics` is given |
| `start` | string | ISO 8601 |
| `end` | string | optional, defaults to start + 1 h |
| `allDay` | bool | all-day event |
| `location` | string | optional |
| `description` | string | optional |
| `ics` | string | full iCalendar text, alternative to the structured fields |
| `uid` | string | optional, auto-generated; must equal the `UID:` inside `ics` if both are given |
| `note` | string | short explanation shown to the human on the proposal |
| `tag` | string | optional; tag name or id, must already exist; one tag per event |
| `color` | string\|null | optional; manual color: 9 palette keys (`blue` `indigo` `violet` `pink` `red` `orange` `green` `teal` `graphite`) or `#RRGGBB` / `#RRGGBBAA`; `null` or `""` clears it; invalid → `-32602` (`data.field = "color"`) |
| `recurrence` | object | optional (0.8.37); Gregorian rule — see below |
| `lunar` | object | optional (0.8.37); lunar rule — see below; `null` clears it |

```json
// direct mode
{ "applied": true, "etag": "…", "calendarId": "…", "event": { … } }
// proposal mode (default)
{ "applied": false, "proposal": { "id": "…", "action": "create", "status": "pending", … }, "note": "…" }
```

- Outside the credential's window → not-found. All-day events get a 24 h tolerance at the window edge.
- In proposal mode nothing is written until the human accepts. If the client has no elicitation popup and the credential has agent approval on, the same result also carries `approvalUrl` / `pinRequired` / `expiresIn` (0.4.27): hand the link to the user directly, no extra `decide_proposals` call is needed.
- Writing (create or update): a `read`-level target says so explicitly (`该日历只有「只读」权限…`); a time outside the window says so explicitly (`这个时间在你的凭据时间窗外…`); `end` earlier than `start` → `结束时间必须晚于开始时间。` Only a hidden or absent calendar uses the calendar not-found text.

## update_event

| arg | type | notes |
|---|---|---|
| `uid` | string | **required** |
| `calendarId` | string | optional |
| `title` `start` `end` `allDay` `location` `description` | | only the fields you pass change |
| `ifMatch` | string | ETag you last saw; mismatch → conflict instead of overwriting |
| `tag` | string | tag name or id; an empty string clears the tag; omitted leaves it unchanged |
| `color` | string\|null | manual color: palette key or hex; `null` or `""` clears the manual color and returns to the calendar color; omitted leaves it unchanged |
| `recurrence` | object | optional; Gregorian rule, replaces the current one |
| `lunar` | object | optional; lunar rule, replaces the current one; `null` clears it |
| `note` | string | proposal explanation |

Same result shape as `create_event`, including `approvalUrl` in proposal mode for clients without elicitation. Changing the UID is rejected (`400` class) — cancel and create instead.

Pass `ifMatch` whenever you read the event first; it turns a silent overwrite into a `409 stale` you can recover from.

### Rules: `recurrence` and `lunar` (0.8.37)

Both are optional; they are mutually exclusive and neither may be combined with `ics`.

```json
{"recurrence": {"freq": "weekly", "byDay": ["MO", "WE"], "interval": 2, "count": 10}}
{"recurrence": {"freq": "monthly", "monthDay": 15}}
{"recurrence": {"freq": "monthly", "setPos": 2, "weekday": "TU"}}
{"lunar": {"rule": "YEARLY-LUNAR", "month": 8, "day": 15}}
{"lunar": {"rule": "MONTHLY-LUNAR", "day": 1, "interval": 1, "until": "2030-12-31"}}
```

| field | type | notes |
|---|---|---|
| `freq` | string | `daily` / `weekly` / `monthly` / `yearly` |
| `interval` | number | 1–99; default 1 |
| `byDay` | string[] | weekly only; `SU MO TU WE TH FR SA` |
| `monthDay` | number | monthly only; 1–31 (with `setPos` → 二选一) |
| `setPos` | number | monthly only; 1–5 or -1 (last) |
| `weekday` | string | monthly only; with `setPos` |
| `count` | number | 1–999 |
| `until` | string | ISO instant or `YYYY-MM-DD` |
| `rule` | string | lunar only; `YEARLY-LUNAR` needs `month` + `day`, `MONTHLY-LUNAR` needs `day` (missing month/day = the start date's lunar month/day) |
| `leap` | bool | lunar only; only valid when that year really has that leap month |

- 农历小月没有三十就跳过那一个月（不补位、不顺延）。
- Errors (structured, `isError: true`, `code` on the payload): `lunar_conflicts_ics` (ics + lunar; nothing written), `recurrence_unsupported` (unsupported combination, lists what is supported), `task_due_required` (task repeat without a due date), `invalid` (lunar + recurrence together).
- Read back: `lunar` is the instance's lunar date; `lunarRule` is the rule or `null`; `recurrence` is the Gregorian rule or `null`.

## list_tasks

| arg | type | notes |
|---|---|---|
| `from` / `to` | string | ISO 8601; filter by due date (intersected with the credential window) |
| `calendar` | string | optional vtodo calendar id |
| `tags` | string or string[] | union, same as `list_events` |
| `q` | string | optional; case-insensitive substring over title and notes (notes only when the field mask grants it), same as `list_events` |
| `noTag` | bool | optional; only tasks with no tag; cannot be combined with `tags` |
| `colors` | string or string[] | optional; palette keys, union, same as `list_events` |
| `source` | string | optional (1.0.22); `personal` or `shared`; same semantics as `list_events`. Tasks are classified by their calendar (shared calendars are event calendars only). Invalid value → JSON-RPC `-32602` (`data.field: "source"`) |
| `limit` | integer | optional; 1–100, default 10 |
| `done` | bool | optional; filter by completion |

```json
{ "from": "…", "to": "…", "generatedAt": "…", "total": 8, "truncated": false,
  "tasks": [ { "uid": "…", "calendarId": "…", "title": "…", "due": "…", "allDay": false,
               "done": false, "status": "NEEDS-ACTION", "recurring": true,
               "lunar": { "year": 2026, "month": 10, "day": 1, "leap": false, "text": "十月初一" },
               "lunarRule": { "rule": "MONTHLY-LUNAR", "day": 1, "leap": false, "interval": 1, "until": null },
               "recurrence": null } ] }
```

- A task with **no** due date is always returned, whatever `from`/`to` say.
- `generatedAt` (0.8.37) stamps the rolling lunar window; do not cache the list for long when lunar rules are involved.
- **Search, filters and the 10-row cut (1.0.18):** same semantics as `list_events`. `q` matches title and notes (notes only when the mask grants them); `tags` / `colors` are unions; `noTag` excludes tagged tasks; different arguments are ANDed. The result carries `total` and `truncated`, and returns at most `limit` rows (default 10, range 1–100).
- With `q`, ordering matches the web search: title prefix → title contains → other match; "now or future" before past (a task's time is its due date); upcoming ascending, past descending. Without `q`, tasks stay ordered by due date ascending with no-due tasks last.

## get_task

| arg | type | notes |
|---|---|---|
| `uid` | string | **required** |
| `calendarId` | string | optional |

```json
{ "calendarId": "tasks", "etag": "…", "task": { … } }
```

Same not-found text for hidden/unknown/out-of-window — never infer which case you hit.

## create_task

| arg | type | notes |
|---|---|---|
| `calendarId` | string | **required**, a `vtodo` calendar with `write` |
| `title` | string | **required** |
| `due` | string | **required** ISO 8601 |
| `allDay` | bool | all-day task |
| `notes` | string | optional; hidden when the credential's field mask hides `description` |
| `tag` / `uid` / `note` | string | as on `create_event` |
| `recurrence` / `lunar` | object | optional; same rules as events |
| `color` | string\|null | optional; manual color (palette key or hex) or `null` / `""` for none |

Same result shape as `create_event` (`applied`, `etag`, `task`, or `applied:false` + `proposal`).

## update_task

`uid` required; `title` / `due` / `allDay` / `notes` / `done` / `tag` / `recurrence` / `lunar` (`null` clears) / `color` (palette key, hex, or `null` / `""` clears the manual color) / `ifMatch` optional. Only the fields you pass change.

## complete_task

`uid` required, `calendarId` optional. Same rule as ticking it in the web UI: a repeating task advances to the next due date strictly after the current one and stays unfinished; when `count` / `until` runs out it becomes completed. The reply carries `completed` (true when it finished for good) and `advanced` (true when it moved). A task without a due date → `task_due_required`.

## delete_task

`uid` required. Proposal mode returns `applied:false` + `proposal`; direct mode moves it to the trash (recoverable), same as `delete_event`.

## delete_event

| arg | type | notes |
|---|---|---|
| `uid` | string | **required** |
| `calendarId` | string | optional |
| `note` | string | why you are deleting |

Result depends on the credential's **delete mode** (separate from `writeMode`):

```json
// deleteMode: proposal (default)
{ "applied": false, "proposal": { "id": "…", "action": "delete", "status": "pending", … } }

// deleteMode: trash — applied immediately
{ "applied": true, "deleted": true, "calendarId": "…" }
```

- **proposal** (default): nothing is deleted until the human accepts; tell them a confirmation is waiting in FnCal. The proposal result itself carries `approvalUrl` when the credential has agent approval on and the client has no elicitation popup (0.4.27) — hand that link to the user; no extra call is needed. To mint a fresh link for a pending delete (for example after the old one expired), call `decide_proposals` with the proposal's id and `action: "approve"`: without elicitation it returns `approval_requires_ui` plus `approvalUrl` and settles nothing. The delete keeps waiting until the user settles it on that page or in FnCal.
- **trash**: the event is deleted at once and stored in FnCal's trash for the retention period (default 7 days). The user can restore it **only** in the FnCal interface; you have no restore or empty tool. Say "已移到 FnCal 回收站，可在保留期内恢复", not "无法撤销".
- Either way a failed trash write leaves the event in place: `删除失败：回收站写入失败，日程未删除` / `删除失败：回收站不可用，日程未删除`.

## list_attachments

Args:

| arg | type | notes |
|---|---|---|
| `uid` | string | required; an event UID. A repeated series must name one occurrence: `<uid>::<milliseconds>` |
| `recurrenceId` | number | optional; the occurrence's original slot in milliseconds (`recurrenceId` from `list_events`) |
| `calendarId` | string | optional; disambiguates a UID reused in two calendars |

```json
{ "storage": "library", "managedBy": "nas", "readOnly": false,
  "relDir": "2026-11-20/my-calendar", "total": 2, "totalBytes": 3145728,
  "kinds": { "image": 1, "video": 1 },
  "limits": { "maxFileBytes": 20971520, "maxEventBytes": 41943040, "freeReserveBytes": 104857600, "used": 3145728 },
  "items": [ { "id": "lib_9f3c…", "name": "photo.jpg", "mime": "image/jpeg", "bytes": 1048576 } ] }
```

- `storage` is `app` (应用内), `library` (NAS 附件库) or `linked` (关联文件夹).
- `app` and `library` share the instance limits (default 40 MB per event, 20 MB per file); `limits` reports the live values and `used`.
- `linked` is fixed read-only: it returns `readOnly: true`, `total` and `kinds`, and **no file name list**. Use `get_attachment` for a specific id only if the user gave it.
- A series master record has no attachments; ask for one occurrence.
- Invisible event, outside the credential time window, or no attachment: the same single "not found" result.

## get_attachment

Args: `id` (required), `uid`, `recurrenceId`, `calendarId` (optional checks).

- Images: an MCP `image` content block plus a share link in the text block. Text always carries `url` and `expiresAt`.
- PDF / text ≤ 256 KB: `dataBase64` plus the link. Larger: link only.
- One attachment over 5 MB: `attachment_too_large_for_mcp` (only the link is usable for larger files).
- Video in `library`: metadata and a streaming link only.
- `linked`: metadata and link only; bytes are not read (folder is read-only).
- The link token is 32 bytes, single-use credentials never appear in it, lives 30 minutes and allows at most 50 hits; expired or exhausted: HTTP 410.

## create_attachment_upload_link

Args: `uid` (required), `recurrenceId`, `calendarId`, `expiresInMinutes` (default 30, max 1440), `maxFiles` (default 10, max 10).

```json
{ "url": "https://cal.example.com/u/a/<token>", "expiresAt": "2026-11-20T03:10:00.000Z", "maxFiles": 10, "maxBytes": 20972544 }
```

- The user opens `url` in any phone browser; no FnCal login needed. A credential PIN, when set, is asked once before the upload page.
- `maxBytes` = min(remaining quota for this occurrence, single-file limit + 1 MB). `app` and `library` share the instance limits.
- Requires a credential with write access and the credential switch 「附件」 on.
- `linked` folders are fixed read-only: always `folder_read_only`.
- This tool issues a link only; it never uploads bytes.

## list_proposals

No arguments. Requires the credential to have **agent approval** enabled; otherwise the call fails with `凭据未开启 AI 端批准，请到 FnCal 设置里打开，或在日历界面批准`.

```json
{ "proposals": [ { "id": "…", "action": "create|update|delete", "calendarId": "…", "status": "pending",
                  "createdAt": "…", "expiresAt": "…", "title": "…", "start": "…", "end": "…",
                  "allDay": false, "location": "…" } ] }
```

- Only **your own credential's** pending proposals, only calendars it can still read. No iCalendar text is returned.
- An empty list means nothing is waiting; do not go looking in other calendars.

## approve_proposal / reject_proposal

| arg | type | notes |
|---|---|---|
| `id` | string | **required**, from `list_proposals` |
| `confirmed` | boolean | **deprecated**: the server only accepts the popup click; passing `true` is refused with `approval_requires_ui` |
| `reason` | string | `reject_proposal` only, optional, ≤200 chars |

```json
// approve_proposal
{ "approved": true, "proposal": { … } }
// reject_proposal
{ "rejected": true, "proposal": { … } }
```

- Same in-conversation proxy gate as `list_proposals`: **show the proposal summary and get the user's explicit approval or rejection before calling; one proposal at a time.**
- **Approval is only possible through FnCal's popup.** With MCP elicitation the call answers as `text/event-stream` and emits `elicitation/create`; the user clicks approve / reject / cancel — `{approved:true}` / `{declined:true}` / `{cancelled:true}`, timeout gives `{code:"confirmation_timeout"}`. Decline, cancel and timeout never change data.
- **No elicitation capability → `isError: true`, `code: "approval_requires_ui"`, zero execution.** A chat "yes" is not authorization, and `confirmed` is deprecated and refused. Relay the `message`, the `summary` and the `approvalUrl`; the user settles them on that page — per-card 批准 / 拒绝, 全部批准 / 全部拒绝 when 2+ remain, 刷新; 10 minutes, each proposal once (PIN if the credential has one).
- A client that declares elicitation but whose popup stream cannot be written also gets `approval_requires_ui` (`reason: "stream_unavailable"`) plus `approvalUrl`. There is no text fallback: the link page is the only other path.
- Approval re-checks the calendar: if it is no longer visible or writable to this credential, the call is refused instead of applied.
- A settled, expired, or someone else's proposal → `未找到该提案：它可能不存在、已被处理，或不属于你的凭据。`
- Approving a `delete` proposal deletes the event (in trash mode it lands in the trash; in proposal mode it is a real deletion). Never approve a delete the user did not ask for.

## decide_proposals

The entry point for settling proposals. Mode-first only when 2+ are pending (0.4.20); with exactly one it is a single confirmation. `approve_proposal` / `reject_proposal` stay available for one-off decisions.

| arg | type | notes |
|---|---|---|
| `action` | string | **required**: `approve` or `reject` |
| `scope` | string | `all` or `single`. Omit it when exactly one is pending (single confirmation) or to get the mode question when 2+ are pending |
| `ids` | string[] | optional; with `all` it narrows the set, with `single` it must hold exactly one id |
| `confirmed` | boolean | **deprecated**: the server only accepts the popup click; passing `true` is refused with `approval_requires_ui` |
| `reason` | string | reject only, optional, ≤200 chars |

Call it with `action` first (no `scope`); what comes back depends on the client capability and the pending count:

1. **No elicitation capability (any pending count).** `isError: true`, `code: "approval_requires_ui"`, zero execution — `total`, `deleteCount` when it applies, `message`, `approvalUrl`, `pinRequired`, `expiresIn`, `ui: { panel: "proposals" }`. Relay the `message` and the link; the user settles the batch there (per-card, or 全部批准 / 全部拒绝, 刷新). Do not retry and do not pass `confirmed`. `pinRequired` is true only when the credential has agent approval on, at least one write mode set to proposal, and a PIN saved.
2. **Nothing pending.** `{ code: "no_proposals", action, total: 0 }`; nothing to ask, nothing settled.
3. **One pending, with elicitation.** No mode question: one `elicitation/create` popup — 批准 / 拒绝 / 取消 — then the call continues.
4. **Two or more pending, with elicitation.** One popup — 全部批准（N 条）/ 逐条审批 / 取消 — then the call continues. The `scope` you pass does not decide anything; the click does.

Never pick the mode yourself: no default `all`, no batch on a vague "ok".

```json
// no elicitation capability (any pending count)
{ "code": "approval_requires_ui", "tool": "decide_proposals", "reason": "no_elicitation",
  "total": 5, "deleteCount": 1,
  "message": "请在浏览器打开上面的链接确认；未确认前未执行。",
  "approvalUrl": "http://<host>/a/<token>", "pinRequired": false, "expiresIn": 600,
  "ui": { "panel": "proposals" } }
// nothing pending
{ "code": "no_proposals", "action": "approve", "total": 0 }
// result (after the user clicked in the popup)
{ "action": "approve", "mode": "all", "total": 5, "ok": 4, "failed": 1,
  "results": [ { "id": "…", "ok": true }, { "id": "…", "ok": false, "code": "expired", "message": "已过期" } ] }
```

- `all` settles at most 100 proposals in one call and keeps going when one fails; report the summary in words, with the Chinese failure reasons.
- `single` is the same gate as `approve_proposal` / `reject_proposal`: one id, calendar re-checked before applying.
- Delete proposals in an `all` set must be announced by count before proceeding: permanent deletion in proposal mode, recoverable for N days in trash mode.
- Cancel, decline, timeout and a dropped popup all leave data unchanged and write an audit entry. A refused approval writes `proposal-agent-approval-blocked` (`reason: "no_elicitation"` / `"stream_unavailable"`) and no decision audit.
- Never choose the mode for the user; with exactly one pending never ask for a mode either. Without elicitation, the conversation cannot settle anything at all.

## wait_for_approval

Waits for the user's decision on already-issued approval links. Requires agent approval on the credential. Call it after handing the user an `approvalUrl`; do not loop or poll with it.

| arg | type | notes |
|---|---|---|
| `timeoutSeconds` | integer | optional, default `60`, range `5`–`120`; outside the range is a JSON-RPC `-32602` |
| `proposalIds` | string[] | optional; only these proposals wake the wait. Omit to accept any proposal of this credential |

```json
{ "decided": [ { "proposalId": "…", "action": "accept", "ok": true, "decidedAt": "2026-11-06T03:20:00.000Z" } ],
  "pending": [ "…" ], "timedOut": false }
```

- Resolves as soon as one matching decision arrives; a timeout returns `{ "decided": [], "pending": [ … ], "timedOut": true }` with the ids still pending.
- A receipt returned by `wait_for_approval` is marked delivered: it will not appear again in `receipts`.
- Waiting is off the request path — other tool calls and HTTP requests keep working. Never call it repeatedly in a tight loop; one wait per link is enough.

## Approval receipts and push notifications

Every settlement on the FnCal approval page produces a hidden receipt retained for 24 hours (dropped with a log entry when it expires undelivered). Three ways to receive it:

1. **Push (open SSE stream).** While the client holds a `GET /mcp` event stream for this credential, the server writes a JSON-RPC notification:

   ```json
   { "jsonrpc": "2.0", "method": "notifications/fncal/approval-decision",
     "params": { "proposalId": "…", "action": "accept", "ok": true,
                 "decidedAt": "2026-11-06T03:20:00.000Z", "credentialId": "…" } }
   ```

   `action` is `accept` or `reject`; `ok` is false when that row failed to apply. The notification contains no approval link, token or PIN. With no open stream nothing is pushed — the page decision still succeeds and the server writes `mcp-approval-push-failed` in its log.

2. **`wait_for_approval`** — blocks (bounded) until a matching decision, see above.

3. **`receipts` piggyback.** Any successful tool reply carries `receipts` when undelivered receipts exist, at most 20 per reply, fields `proposalId`, `action`, `ok`, `decidedAt`; they are marked delivered and the field is absent when there is nothing to deliver. Treat a receipt as a report of what already happened — never as a reason to re-approve or re-submit.

## Subscription calendars (read-only)

A **subscription calendar** is one the user added from an external ICS URL. It is read-only in all three surfaces — the FnCal app, CalDAV clients, and AI/MCP share the same rule.

- The best access a credential can hold on a subscription calendar is `read`. An explicit `write` grant is **normalised to `read`**; a subscription calendar absent from the grant list defaults to `read` (a regular calendar absent from the list stays `hidden`); an explicit `hidden` is kept — the user's choice wins.
- When the user creates a new subscription, every non-revoked credential of that user is automatically set to `read` for that calendar.
- Read tools (`list_events`, `get_event`, `find_free_slots`, `list_tasks`, `get_task`) and `list_calendars` behave normally on subscription calendars.
- Every write tool — `create_event`, `update_event`, `delete_event`, `create_task`, `update_task`, `complete_task`, `delete_task` — and every proposal mode aimed at a subscription calendar fails with the error code `calendar_read_only`（403）. Nothing is written and **no proposal is generated**; say the calendar is read-only, do not retry it and do not try to work around it.
- There are **no** subscription-management tools. Creating a subscription, changing its URL or sync interval, syncing now, and deleting it are user actions in the FnCal app (REST: `POST /api/v1/calendars/test-subscription`, `POST /api/v1/calendars/<id>/sync`). Do not invent tool names for any of that.

## Task merge (CalDAV clients only — MCP ignores it)

The user can merge the task calendar into a single calendar for CalDAV clients. Entry: 设置 → CalDAV, above the「CalDAV 地址」field. Three controls: the switch, a task-calendar dropdown, and a merge-target dropdown; they save together with the page's「应用」button.

- **On:** a CalDAV client sees **one** merged calendar that declares both `VEVENT` and `VTODO`. Writes are routed back to the real storages: client-written events land in the event calendar, tasks land in the task calendar; deletions are routed back by the object's origin calendar.
- **Off:** only the mapping is cleared — no data is deleted.
- Subscription calendars are unaffected by the merge (still read-only, still listed separately).
- The app looks inconsistent on purpose: with the merge on, the task calendar still appears in the app's calendar list, the todo view and the sidebar; only the CalDAV permission column shows a greyed-out, non-selectable「已合并」with the note「已合并到『某某』，CalDAV 客户端只看到合并后的日历」.
- **MCP does not sense the merge.** Every tool's calendar arguments keep using the real calendar ids. The merged calendar exists for CalDAV clients only — the app views and AI tools are unchanged, and the MCP tool surface does not change either.

## Error classes

- Tool level (`isError: true`): not-found (hidden/absent), `read`-level write refusal, out-of-window write refusal, bad time range (`结束时间必须晚于开始时间。`), validation, conflict.
- Structured rule errors (0.8.37) carry a `code` on the payload: `lunar_conflicts_ics` (ics + lunar, nothing written), `recurrence_unsupported` (combination not supported; `message` lists what is), `task_due_required` (repeating task without a due date), `invalid` (lunar + recurrence together, or a bad field). Reads keep one identical not-found text for hidden/absent/out-of-window; **writes** separate the three causes so the human can act on the message.
- HTTP level (outside JSON-RPC): `401` bad/revoked/missing token, `404` MCP disabled or HTTPS required (also `code: "session_not_found"` for a missing or expired `Mcp-Session-Id`), `429` rate limited (+`Retry-After`), `413` body over 256 KB, `405` for methods other than `POST` / `GET` / `DELETE`.
- Proxy approval gate: `list_proposals` / `approve_proposal` / `reject_proposal` / `decide_proposals` answer `凭据未开启 AI 端代办批准，请到 FnCal 设置里打开，或在日历界面批准` (`isError`, code `agent_approval_disabled`) when the credential has the switch off. Even with the switch on, approval requires the FnCal popup click; without elicitation the tools answer `approval_requires_ui` and execute nothing.
- JSON-RPC errors: `-32700` bad JSON, `-32600` malformed request, `-32601` unknown method, `-32602` invalid params — including **calling a write tool the credential does not have**, which is indistinguishable from a typo on purpose.

## Pending list and share requests (1.0.19)

### list_pending

Read-only, no switch or approval needed. Returns `{ proposals, shareInvites, shareTransfers, counts }`. Only items visible to this credential are listed.

- `proposals`: pending AI proposals when the credential has `agentApproval` on; each row carries the proposal fields plus `summary` (server-built confirm text) and `confirmRequired: true`. Empty when agent approval is off.
- `shareInvites`: pending calendar share invitations addressed to this user — `{ id, inviteId, type: "invite", calendarId, calendarName, fromUserId, fromName, role, createdAt }`. `inviteId` equals `id` (1.0.21); send either as `id` to `handle_share_requests`. Items accepted or rejected already are excluded.
- `shareTransfers`: pending share transfer requests addressed to this user — `{ id, type: "transfer", kind, calendarId, uid, fromUserId, createdAt }`.
- Settle proposals with `approve_proposal` / `reject_proposal` / `decide_proposals`; settle invites and transfers with `handle_share_requests`.

### handle_share_requests

Args: `action` (`accept` | `reject`), `items`: 1–100 × `{ type: "invite" | "transfer", id }` (ids taken from `list_pending`). Duplicate ids are collapsed. Governed by switch A (`shareInviteMode`, default `proposal`).

- **proposal mode:** nothing is executed; answers `approval_requires_ui` with `reason: "share_proposal"`, `total`, `approvalUrl`, `message`. Give the user the link; on the one-time page each item is shown with its calendar / inviter and 同意 / 拒绝 (batch for many). One click applies or drops it — no extra Confirm popup. Do not claim it was applied before the user clicks.
- **direct mode:** applies immediately per item. Reply `{ mode: "direct", action, results: [{ id, type, ok, code?, message? }], ok, failed }`. The server writes an audit entry per item and the normal notifications (invite accepted / rejected, transfer accepted / rejected). Report each item's outcome; do not re-submit failed items without re-reading `list_pending`.
- Errors per item carry a `code` (for example already handled, expired, or not addressed to this account); one failing item does not stop the others.

### invite_calendar_share

Args: `calendarId`, `toUserId`, `role` (`read` default | `write`). Governed by switch B (`shareInviteOutbound`, default off) — off answers `isError` with `share_outbound_disabled`. On: generates a one-time approval page (`approval_requires_ui`, `reason: "share_outbound"`, `approvalUrl`, message 「已生成一次性确认页…」). The invite only exists after the user clicks 同意执行 on the page; an audit entry records the proposal. Never reuse the link.

### remove_calendar_member

Args: `calendarId`, `uid`. Same switch B and one-time page as `invite_calendar_share`; the page wording is 从日历 … 移除成员 …. On approval the member loses access, is notified, and their local shared view preferences are cleared by the server.
