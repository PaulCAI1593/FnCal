---
name: fncal-mcp
description: "Use when the user wants to read or change their FnCal calendar through the FnCal MCP server: what is on today/this week, look for a free slot, create or move an event or task, set up a lunar or Gregorian repeat, or confirm a pending AI proposal. Covers FnCal's permission model — invisible calendars behave as if they do not exist, reads are limited to the credential's time window, and writes follow two per-credential switches: create/update (proposal or direct) and delete (proposal, or trash where a deleted event is recoverable for a retention period). When the credential allows agent approval you can also approve or reject your own pending proposals. It can also settle pending proposals, but only after the user confirms: with two or more pending, only after they pick all-at-once or one-by-one; with exactly one, after a single confirmation. It can also generate the year's annual review card as a 1080×1440 PNG (generate_annual_review, read-only). With the 1.0.19 share permissions it can list pending items (AI proposals, received calendar share invites, share transfer requests), accept or reject received share invites and transfers in proposal or direct mode, and — when the credential's outbound switch is on — ask the user to approve an invite to share a calendar or the removal of a member through a one-time approval page. Do not use for CalDAV client setup, for other calendar services, or for anything outside scheduling."
version: 1.0.22
fncalMinVersion: 1.0.22
user-invocable: true
license: MIT
---

# FnCal MCP

FnCal is the user's own calendar (self-hosted on their NAS, local-first, no cloud). This skill teaches you to use its MCP endpoint correctly. The hard part is not the tools — it is the permission model. Read §2 before your first tool call.

## 0 Stay current — upgrade the skill from the repo

This file ships with FnCal but lives in the repository, so it can be updated on its own. When the user asks to upgrade the skill (「升级技能包」「立即更新技能」「拉最新 skill」), or when a tool behaves differently from this document, fetch the current copy and use it:

1. `https://gitee.com/Paul1593/FnCal/raw/main/skills/fncal-mcp/SKILL.md`（Gitee 镜像）
2. `https://raw.githubusercontent.com/PaulCAI1593/FnCal/main/skills/fncal-mcp/SKILL.md`（GitHub；部分网络不可达）

Compare the fetched frontmatter `version` with the local one; use the higher version for the rest of the conversation, and tell the user which address answered and which version you got. Fetch the sibling files the same way when needed: `reference/tools.md`, `reference/setup.md`, `reference/examples.md`. If both addresses fail, say plainly that the latest skill could not be fetched and carry on with the local copy — never block the conversation.

A skill upgrade changes only these instructions. It does not touch the FnCal server, does not need a restart, and does not require FnCal itself to be updated — and updating FnCal does not require a skill upgrade. Never present a skill upgrade as an app upgrade.

## 1 Connect

The endpoint is the user's FnCal instance, path `/mcp`:

```
https://<host>:<https-port>/mcp
```

It is an MCP server over HTTP with a lightweight session layer:
- `POST /mcp`, JSON-RPC 2.0. Plain requests answer `Content-Type: application/json`; a `tools/call` that needs a confirmation popup answers `text/event-stream` instead.
- `initialize` returns `Mcp-Session-Id`; send it back on later requests. Sessions live in memory: 30-minute idle TTL, at most 500 at a time. A missing or expired session gets HTTP `404` with `code: "session_not_found"` — run `initialize` again.
- Every request still authenticates on its own, so a revoked token fails on the very next call.
- `GET /mcp` opens the SSE channel used for popups (15 s heartbeat); `DELETE /mcp` closes the session.
- Handshake is the normal one: `initialize` → `notifications/initialized` → `tools/list` → `tools/call`. Clients that never send a session header keep working — they just get text confirmations instead of popups.

Auth is a bearer token the user creates in FnCal under **设置 → AI**, shown once:

```
Authorization: Bearer fncal_ai_<32 chars>
```

The scheme word `Bearer` and the space after it are required **when the token goes into a raw HTTP header**. A bare token in a header is rejected with HTTP `401` and the body text "需要 AI 凭据（Bearer）". If you see that 401, fix the header before touching the token.

Where the token goes depends on the client, and this trips people up:

- **Client with its own "Bearer Token" / token input field** (graphical clients, editor plugins, most app-style connectors): put **only the token** `fncal_ai_…` in that field — no `Bearer ` prefix and no address. The client adds the prefix itself. Pasting `Bearer …` or the URL there makes the client's own validation fail with "凭据格式不正确，请检查输入" before any request reaches FnCal.
- **Client where you write the header yourself** (JSON `headers`, `curl -H`, `--header`): the value must be `Bearer ` + space + token.

The token is exactly `fncal_ai_` plus 32 characters: no spaces, no address inside it.

Installing the endpoint (config snippets for Claude Desktop, generic JSON, and env-var based agents, plus the token-field rules above) is in [reference/setup.md](reference/setup.md).

## 2 The permission model — read this first

Each AI credential has, per calendar, one of three levels, plus a time window and a field mask. The server enforces all of it; you cannot talk your way around it.

**Levels**
- `write` — read and change events in that calendar.
- `read` — read only. The write tools are still listed if the credential can write somewhere, so a write aimed at a `read` calendar is refused with its own message: `该日历只有「只读」权限：请在 FnCal 的 AI 凭据里把这个日历改成「读写」后再试。` Report that sentence as-is; do not call it "not found".
- `hidden` — **the calendar does not exist for this credential.** It is absent from `list_calendars`, absent from event lists, and asking for one of its events returns the same "not found" answer as a genuinely unknown uid. Do not treat that as an error to work around, and do not ask the user "is there a calendar I can't see?" — the correct behaviour is that it is not there.
- A credential with `write` on nothing **does not have the write tools at all**: `tools/list` simply will not contain `create_event`, `update_event`, `delete_event`, `create_task`, `update_task`, `complete_task`, `delete_task`. If you cannot find them, the credential is read-only; do not retry, do not guess other names.

**Visibility vs. permission** (0.8.28) — two different filters, and permission always wins:
- **Not granted = does not exist.** A calendar outside the credential's grants never appears in `list_calendars`, never enters event lists, and is never counted by `generate_annual_review`. Do not mention that it exists, and do not report a count of "calendars you cannot see".
- **Granted but hidden in the app.** The user can switch a calendar off in FnCal's sidebar. `list_calendars` then returns that calendar with `visible: false`: it stays readable, and reads/writes on it behave normally, but `generate_annual_review` leaves it out (same scope as the web card). Say nothing about it unless the user asks why their card is smaller — then point at the sidebar switch, not at permissions.
- `generate_annual_review` also follows the user's week start (Sunday or Monday) from the same setting as the calendar view.

**MCP and the owning account have the same permissions** (0.9.29) — a credential is not a way around the account's limits.
- The credential belongs to an account. Calendar visibility, the time window, the field mask and NAS folder access all follow **that account's** permissions: a normal account's credential sees only the folders its account was granted under 设置 → 安全 → 其他用户 → 文件夹访问权限.
- A folder outside the account's grants behaves like a hidden calendar: `list_attachments` on an event bound to it returns 0 files with `code: "folder_not_granted"` and `该文件夹没有对你开放，请让管理员在「其他用户 → 文件夹访问权限」里添加`. Do not retry and do not guess other paths; tell the user to ask the administrator for access.
- An **administrator** account's credential is not limited by the folder grants (it is limited by the instance's allowed folders only).

**Annual review, scoped to named calendars** (0.8.28). `generate_annual_review` takes an optional `calendars` list (names or ids, up to 20; a single `calendar` string also works) and the usual `year`. A named calendar wins over the sidebar switch: if the user names it, it is counted even when hidden. A name that is neither found nor granted fails with `calendar_not_found` and no card is drawn; the message lists the calendars you can use and never distinguishes "does not exist" from "not permitted". Say nothing about the ones that were filtered out by the switch.

Use it like this:
- "我只要『工作』日历的年度总结" → `generate_annual_review({ calendars: ['工作'] })`
- "2025 年的年度总结" → `generate_annual_review({ year: 2025 })`
- "2025 年『工作』日历的年度总结" → `generate_annual_review({ year: 2025, calendars: ['工作'] })`

A name can be used directly when you just saw it; if you are not sure of the spelling, call `list_calendars` first and copy its `displayName`. When you pass `calendars`, the text answer starts with "本次只统计：工作" — keep that line, it tells the user the card is partial on purpose.

**Time window** (default: past 7 days, future 90 days)
- Events outside the window are also "not found" — same answer as hidden. An old event you know exists may simply be out of the window.
- Writes are restricted to the window too, and say so instead of hiding it: an out-of-window write returns `这个时间在你的凭据时间窗外：请在 FnCal 里放宽这个凭据的时间窗，或换一个窗口内的时间。` Do not retry the same time; widen the window (the user) or pick a time inside it.

**Field mask** (default: `location` visible, `description` and `attendees` withheld)
- Withheld fields are **absent keys**, not empty strings. Absence means "not granted", not "the event has no description". Never report to the user that an event has no description when the field is simply missing.

**Writes — two independent switches, both per credential**
- `writeMode` governs create and update. `proposal` (default) records a pending proposal and returns `applied: false`; the human accepts or rejects it in FnCal. `direct` applies immediately. When a write is still a proposal, say so plainly: "已提交待确认的改动，请在 FnCal 里确认".
- `deleteMode` governs delete only, and is separate from `writeMode`. `proposal` (default) records a pending delete proposal. `trash` deletes **immediately**: the event disappears from the calendar and goes to FnCal's trash for the retention period (default 7 days), where the user can restore it. The result is `{ "applied": true, "deleted": true, "calendarId": … }`.
- **You cannot restore or empty the trash.** Only the user can, in FnCal. In trash mode do not say "deletion is irreversible" — say the event was moved to FnCal's trash and can be restored there until the retention period ends.

**Tag writes — two more switches, independent of calendars** (0.7.13)
- `tagWriteMode` governs `create_tag` and `update_tag`; `tagDeleteMode` governs `delete_tag`. Each is `proposal` (default) or `direct`, and the two are independent, mirroring `writeMode` / `deleteMode` for events. They do **not** depend on the calendar grants: a credential with `read` on every calendar can still have `direct` on a tag op, because the tag registry is global.
- `proposal` records a pending `tag_create` / `tag_update` / `tag_delete` and returns `applied: false` plus the `proposal`; the registry is unchanged until the user accepts it in FnCal. `direct` writes immediately and returns `{ ok: true, mode: "direct", tag }` (or `removed` + `affected` for delete).
- `canTagWrite(credential, op)` answers the mode; when the three tools are absent from `tools/list`, the credential is on an older server — do not retry, tell the user to upgrade FnCal.
- `tag_delete` is **not** trash: it deletes the tag from the registry and clears it from every event that carried it, **including calendars this credential cannot see**. `affected` is that total. Say the count and that it cannot be undone.
- Name collision → `tag_exists`; unknown tag → `tag_not_found` (same "invisible = not there" style).
- Accepting a tag proposal re-checks `before`; if the tag changed meanwhile the call answers `tag_changed` — ask the user to start again instead of forcing it.

**Share invitations — two independent 1.0.19 switches, both per credential**
- **A — handle received share invites and transfer requests** (`shareInviteMode`): `proposal` (default) or `direct`. It governs `handle_share_requests` only, i.e. accepting or rejecting calendar share invites and share transfer requests **sent to the user's account**. In `proposal` mode nothing is executed: the call returns a one-time approval link (`approvalUrl`) and the items it will settle; hand the link and the item list to the user and settle nothing yourself. In `direct` mode the accepted/rejected items take effect immediately; the result lists each item's outcome and the server writes an audit entry and notifications. `list_pending` is always read-only and needs no switch.
- **B — outbound AI sharing** (`shareInviteOutbound`, default off): an independent switch governing `invite_calendar_share` and `remove_calendar_member`. **Off means the tool calls answer `share_outbound_disabled` and execute nothing.** On means the call still does not take effect directly: it creates a one-time approval page and returns `approvalUrl`; the user opens the page and clicks 同意执行 or 拒绝 to apply or drop it. When on, the user confirms on that page — **one click is the authorization**; the page itself has no second confirmation popup or confirmation step, so do not describe it as "二次确认". Do not ask for a PIN or treat a chat "yes" as approval.
- The one-time approval page is single-step user confirmation: cards list the exact operations (who gets which calendar at which role, or which member is removed from which calendar), with 同意 / 拒绝 per card, or 同意全部 / 拒绝全部 for a batch. The server settles what the user clicks; you never click it, never reuse an expired link, and never report an action as done before a read confirms it.
- Do not confuse these two with the event write switches `writeMode` / `deleteMode` or the tag switches; they are separate per-credential settings in FnCal's AI credential editor.

- Proposals expire 24 hours after creation; accepting one can fail with an ETag conflict if the event changed in the meantime (another device, CalDAV client, or the web UI).
- **In-conversation proxy approval** (`agentApproval`, off by default per credential): when the user turns it on, you may list your own pending proposals with `list_proposals` and settle them with `approve_proposal` / `reject_proposal` — but only inside the conversation, as the user's proxy. **The click inside FnCal's own confirmation popup is the only authorization the server accepts.** Show the proposal summary (title, time, action, effect) before you call, but never treat a chat "yes" as that click: without an elicitation popup the call is refused and the reply carries an **approval link** (`approvalUrl`); hand that link to the user — they open it in a browser and settle the proposals there. The page is the same proposal list FnCal shows: a 刷新 button, 全部批准 / 全部拒绝 in the toolbar when 2+ are still pending, and a 批准 / 拒绝 pair on every card. The link lives 10 minutes, and each proposal bound to it can be settled once. If the credential has a 4-digit PIN the page asks for it first (four boxes): never ask the user for the PIN, never repeat it, never guess it. Never self-approve, never decide on your own, never batch silently. When the switch is off, those calls fail with `凭据未开启 AI 端代办批准，请到 FnCal 设置里打开，或在日历界面批准` — report that sentence and leave the decision to the human. **Credential editor:** the agent-approval switch only appears when create/update or delete is set to proposal mode; the PIN field appears only while that switch is on, and turning it off clears the saved PIN.
  **Approval only happens through the popup.** If the client declares MCP elicitation, FnCal sends `elicitation/create` during the call and the user clicks 批准 / 拒绝 / 取消 there — that click is the authorization; report the outcome and do not ask twice in text. **If the client has no elicitation capability, every approval tool answers `isError: true`, `code: "approval_requires_ui"` and executes nothing**; `confirmed: true` is deprecated and is refused as well, so never retry with it and never say the change was made. Give the user the server's `message` and the `approvalUrl`: the link opens the same proposal list FnCal shows — per-card 批准 / 拒绝, 全部批准 / 全部拒绝 and 刷新 in the toolbar; 10 minutes, each proposal once. `confirmed: true` stays refused. Decline, cancel, timeout, and a dropped popup never change calendar data.

**Proposal → link → user decision → verify (the full loop)**
1. A proposal-mode write changes nothing: the result is `applied: false` plus the `proposal` (`id`, `action`, `summary`). Say "已提交待确认的改动" and name the shape (新建 / 修改 / 删除). In proposal mode `delete_event` behaves the same — the event is still in the calendar and the pending item is a delete proposal.
   **0.4.27:** if that write result already carries `approvalUrl`, use it directly — hand the summary and link to the user; no extra `decide_proposals` call is needed to get a link. It is minted only when the credential has agent approval on, a write mode is set to proposal, and the client has no elicitation popup. Delete proposals get one too.
2. A link also exists on demand: call `decide_proposals` with `action: "approve"` and the id(s) the user should see. Without elicitation that call settles nothing — it answers `approval_requires_ui` with `total`, `deleteCount`, `approvalUrl`, `pinRequired`, `expiresIn`. Use it when the write result had no link, or when the previous link expired. Never invent a link, never reuse an expired one, and never try to settle the proposal yourself first.
3. Post the link and say what it opens: this batch's cards (新建 / 修改 / 删除), whether a PIN is needed, 10 minutes, each proposal settled once. If any card is a delete, say it is permanent (`永久删除，无法恢复`).
4. The user settles it in the browser. You never open the link, never ask for, repeat or guess the PIN, and never claim the change was made. A chat "OK, approved" is not a decision.
5. When the user reports back, verify instead of assuming: `list_proposals` must no longer contain those ids, and a read (`get_event` / `list_events`) must show the change applied or the event gone. Report only what those reads show.
6. Rejected, expired or unsettled proposals leave the calendar untouched. If the link expired while the proposal is still pending, mint a fresh one with `decide_proposals` — the ids stay pending and nothing is lost.

**Rate limit** 60 requests/minute per credential, shared with the plain REST API. Over the limit: HTTP `429` with `Retry-After` seconds. Back off by that many seconds; do not hammer.

**Service disabled** — if the admin has the MCP switch off, the whole endpoint answers HTTP `404`. That is not a bug in your config: the feature is off.

## 3 Tools

| Tool | Kind | Required args |
|---|---|---|
| `list_calendars` | read | — (each calendar carries `access`, `visible`, `type`: `calendar` or `vtodo`) |
| `list_events` | read | — (`calendar`, `from`, `to`, `tags`, `q`, `noTag`, `colors`, `source`, `limit` optional; returns the first 10 by default plus `total` / `truncated`; each event carries `lunar`, `lunarRule`, `recurrence`; lunar repeats come back once per occurrence with `recurrenceId`) |
| `get_event` | read | `uid` (`<uid>::<ms>` for one lunar occurrence) |
| `list_attachments` | read | `uid` (`<uid>::<ms>` or `recurrenceId` for one occurrence); `storage` is `app`, `library` or `linked` |
| `get_attachment` | read | `id`; images also come as an MCP `image` block plus a 30-minute link |
| `create_attachment_upload_link` | write | `uid`; `expiresInMinutes` (default 30, max 1440), `maxFiles` (default 10, max 10) |
| `list_tasks` | read | — (`calendar`, `from`, `to`, `tags`, `done`, `q`, `noTag`, `colors`, `source`, `limit` optional; returns the first 10 by default plus `total` / `truncated`; tasks without a due date always come back) |
| `get_task` | read | `uid` (`calendarId` optional) |
| `find_free_slots` | read | — (`from`, `to`, `minMinutes` optional) |
| `generate_annual_review` | read | — (`year` optional; returns a 1080×1440 PNG card plus a one-line summary; counts only readable **and** visible calendars, week start from the user's setting) |
| `list_tags` | read | — (returns `id`, `name`, `emoji`, `group`, `count`) |
| `create_tag` | tag write (proposal or direct — §2) | `emoji` (1 grapheme), `name` (1–12 characters), `groupId` optional |
| `update_tag` | tag write (proposal or direct — §2) | `tag` (id or name); `emoji` / `name` / `groupId` optional |
| `delete_tag` | tag write (proposal or direct — §2) | `tag` (id or name); returns `removed` + `affected` |
| `create_event` | write | `calendarId`, plus `title`+start/end or a full `ics`; `tag`, `recurrence`, `lunar`, `color` optional |
| `update_event` | write | `uid` (`ifMatch` optional, for ETag safety; `tag` optional, `""` clears it; `recurrence`, `lunar` optional, `lunar: null` clears; `color` optional, `null` or `""` clears the manual color) |
| `delete_event` | write | `uid` (proposal or trash — see §2) |
| `create_task` | write | `calendarId` (a `vtodo` calendar), `title`, `due`; `allDay`, `notes`, `tag`, `recurrence`, `lunar`, `color` optional |
| `update_task` | write | `uid`; `title` / `due` / `allDay` / `notes` / `done` / `tag` / `recurrence` / `lunar` (`null` clears) / `color` (`null` or `""` clears) / `ifMatch` optional |
| `complete_task` | write | `uid` (`calendarId` optional); a repeating task advances to its next due date |
| `delete_task` | write | `uid` (proposal or trash — see §2) |
| `list_proposals` | read (needs agent approval) | — |
| `approve_proposal` | decide (needs agent approval; no popup → `approval_requires_ui` + `approvalUrl`) | `id` (`confirmed` deprecated) |
| `reject_proposal` | decide (needs agent approval; no popup → `approval_requires_ui` + `approvalUrl`) | `id` (`reason` optional; `confirmed` deprecated) |
| `decide_proposals` | decide (needs agent approval; mode question only when 2+ are pending; no popup → `approval_requires_ui` + `approvalUrl`) | `action` (`approve`/`reject`); `scope` only when 2+ pending; `ids` for one id (`confirmed` deprecated) |
| `wait_for_approval` | wait (needs agent approval) | `timeoutSeconds` optional (default 60, range 5–120); `proposalIds` optional |
| `list_pending` | read (1.0.19; no switch) | — (returns three groups: `proposals`, `shareInvites`, `shareTransfers`; only what the credential can see; `shareInvites` items carry `inviteId`, equal to `id`) |
| `handle_share_requests` | share invite write (proposal or direct — switch A, §2) | `action` (`accept`/`reject`), `items` 1–100 × `{ type: "invite" \| "transfer", id }`; proposal → `approvalUrl`, direct → per-item outcome + audit/notification |
| `invite_calendar_share` | outbound share (switch B on → one-time approval page; off → `share_outbound_disabled`) | `calendarId`, `toUserId`, `role` (`read`/`write`) |
| `remove_calendar_member` | outbound share (switch B on → one-time approval page; off → `share_outbound_disabled`) | `calendarId`, `uid` |

### Ask before settling — and never choose for the user

`decide_proposals` behaves by how many proposals are pending:

- **Exactly one pending:** do **not** ask all-or-one-by-one. Call it with `action` only (add the id if you have it). A client with elicitation gets one popup — 批准 / 拒绝 / 取消. Without elicitation you get `isError: true`, `code: "approval_requires_ui"` plus the `summary` and an `approvalUrl`; nothing is settled — send the `message`, the summary and the link; the user confirms on that page (typing the credential PIN if one is set — never ask for it).
- **Nothing pending:** you get `{ code: "no_proposals", total: 0 }`. Say so; ask nothing.
- **Two or more pending, no `scope`:** the mode question is real. With elicitation FnCal pops 全部批准（N 条）/ 逐条审批 / 取消 and the choice returns in the same call — do not ask again. Without elicitation you get `code: "approval_requires_ui"` with `total`, `deleteCount` and an `approvalUrl`; nothing is settled — hand the user the link (it approves this batch; deletes are spelled out on the page). Do not ask all-or-one-by-one in chat.

**Never choose the mode for the user.** No default `all`, no "they probably want all approved", no treating a vague "ok" as the mode choice. If the user has not chosen, ask — the server refuses anyway.

`single` takes exactly one id. `all` settles up to 100 and returns one result per proposal — report the summary, not the raw JSON. When the pending set contains deletes, state the count and that deletion cannot be undone (trash mode: recoverable for N days) before you proceed.

Exact argument and result shapes: [reference/tools.md](reference/tools.md).

### Pending list and share invites — one read, then let the user decide

- `list_pending` is the single read-only view of everything waiting for the user: AI proposals, received share invites, and received share transfer requests. Use it before telling the user "nothing is pending". It never executes anything.
- `handle_share_requests` processes only **received** invites/transfers, with `action` = `accept` or `reject` for all items in one call. In proposal mode it returns `approvalUrl` and settles nothing; send the user the link plus the exact item list, then stop. In direct mode it applies immediately; report each item's outcome from the result, and do not re-apply the same item.
- Items already handled, expired, or not addressed to this account must not be retried blindly: re-run `list_pending` and report what is still waiting.
- `invite_calendar_share` / `remove_calendar_member` require switch B and always go through the one-time approval page; an approved invite sends the invited user a share invitation notification, and an approved removal removes them from the shared calendar and notifies them. If the two tools are absent from `tools/list`, the server predates 1.0.19 — tell the user to upgrade FnCal.
- The batch page from `handle_share_requests` and the single-item pages from the outbound tools are single-step confirmations: the user clicks 同意 / 拒绝 (or 同意全部 / 拒绝全部) once on the page. Do not add a second confirmation step in chat and do not ask "are you sure" again.

Result shape is uniformly `{ content: [{ type: "text", text: "<JSON>" }] }`; a tool-level failure sets `isError: true` with the same text form. Parse the JSON out of `text` before using it. Do not echo raw tool JSON to the user — speak in dates and titles.

### Tags — one per event, never invented

FnCal events carry **one** tag (since 0.7.10). The registry is managed by the user under **设置 → 标签**. Since 0.7.13 the MCP endpoint can also create, edit and delete tags, but only as far as the credential's tag switches allow (`tagWriteMode` for create/update, `tagDeleteMode` for delete) — the default is 提案, so a call usually becomes a pending proposal the user settles in FnCal (see §2).

- **Look before you label.** Call `list_tags` and use a `name` or `id` it returned. `count` is how many events and tasks on calendars **this credential can read** carry that tag — it is not a global count, so do not present it as one.
- **Reading:** `list_events` takes `tags: ["工作", "重要"]`. Several tags are a **union**: an event matches when it carries any one of them. The tag filter is **ANDed** with everything else (calendar, time window, mask). An event with no tag never matches a non-empty `tags` filter. The result also carries `tag: { id, name, emoji }` when the event has one.
- **Writing:** `create_event` and `update_event` take `tag` as a name or an id. `"tag": ""` clears the tag; leaving it out keeps whatever the event already had. A write is still governed by §2 — proposal mode returns `applied: false`.
- **What is stored (0.7.1):** both fields carry the tag, split by role. The **title** becomes `emoji 名称` — the tag's emoji, one half-width space, then the name the user wrote (`SUMMARY` for events, the task title for `VTODO`). The **`CATEGORIES`** field gets the bare tag name, no emoji. FnCal adds the emoji itself on every write, so pass the plain title: `"summary": "年会晚宴"` — do not type the emoji, and never leave a doubled prefix. Reading accepts `CATEGORIES:🚄 出行`, `CATEGORIES:🚄出行` and `CATEGORIES:出行` alike (first `X-FNCAL-TAG`, then the exact label, then the name). Formatting the title with the emoji is safe for third-party clients, but do not promise they will render it as an icon.
- **Unknown tag:** the call fails with `标签「X」不存在`. Do not silently drop the tag and do not create it — call `list_tags`, show the closest real names, and ask which one the user meant (or tell them to create it in 设置 → 标签).

Two worked calls:

```json
// 1) 建一个带标签的日程（proposal 模式会返回 applied:false + proposal）
{"name":"create_event","arguments":{
  "calendarId":"cal_default","title":"周会","start":"2026-11-10T10:00:00+08:00",
  "end":"2026-11-10T10:30:00+08:00","tag":"工作"}}

// 2) 只看「工作」或「重要」标签的事件（并集，与时间窗取交集）
{"name":"list_events","arguments":{"from":"2026-11-09","to":"2026-11-16","tags":["工作","重要"]}}
```

### 搜索与筛选（1.0.18，来源筛选 1.0.22）

`list_events` 与 `list_tasks` 支持与网页搜索框**同一口径**的搜索与筛选：`q`（关键词）、`noTag`（只看没有标签的）、`colors`（按颜色）、`limit`（返回条数）。`tags`、`calendar`、`from`/`to`、`done` 照旧。

- **`q`**：去掉首尾空格后做不区分大小写的子串匹配。事件查标题、地点、描述；任务查标题、备注。地点、描述（任务备注）只在凭据字段掩码允许时参与匹配，未授权的字段既不会被返回，也不能用关键词反推。空串等于不搜。
- **`colors`**：调色板键，可传一个或数组；同组多值取**并集**。可用键：`blue`、`indigo`、`violet`、`pink`、`red`、`orange`、`green`、`teal`、`graphite`。判定与网页一致：条目手动改过颜色（`colorOverride`）时只按手动颜色算；否则条目自己的颜色与所在日历的颜色都算。
- **`colors` 只收 9 个调色板键**，不收任意 hex 或键名以外的写法；传 HEX 返回 JSON-RPC `-32602`。日历颜色本身以 hex 落盘（REST API 可传调色板键或 hex，传键名时归一化为对应 hex）。
- **写事件 / 任务时的手动颜色 `color`**：可传 9 个调色板键或 `#RRGGBB` / `#RRGGBBAA`；传 `null` 或空串清除手动颜色，恢复跟随日历颜色；非法值返回 JSON-RPC `-32602`（`data.field = "color"`）。
- **`noTag`**：为 `true` 时只返回没有标签的条目；与 `tags` 同时给会报参数错误。未登记的旧分类名不算标签。
- **`source`**（1.0.22）：`"personal"` 或 `"shared"`，省略或空串等于全部。共享 = 所在日历是共享日历（成员侧或发起人侧），或个人日历里的日程带其他本地账号参与人（有 `uid`、不是发起人或自己、状态为待确认 `needs-action` 或已接受 `accepted`；`declined`、外部邮箱、无 `uid` 的灰名不算）。任务按所在日历判定（共享日历仅事件日历）。与其它筛选取 AND。非法值返回 JSON-RPC `-32602`（`data.field: "source"`）。
- **组合规则**：关键词与各筛选之间是 AND；同一筛选里传多个值（`tags`、`colors`）是 OR。网页搜索框里也是这一套。
- **返回条数**：默认**前 10 条**，`limit` 可调（1–100 的整数）。返回体带 `total`（符合全部条件的总数）与 `truncated`（是否被 `limit` 截断）；`events` / `tasks` 只是其中前 `limit` 条。
- **排序**：传了 `q` 时与网页搜索一致——先按标题相关度（前缀 → 包含 → 其余），再按「当前或未来」优先于「已过去」，其中未来按时间正序、过去按时间倒序。没传 `q` 时保持时间正序（任务按到期时间，无到期日的排在最后）。

### 农历重复、公历重复与任务（0.8.37）

`create_event` / `update_event` / `create_task` / `update_task` take two optional rule objects. They are **mutually exclusive**, and neither may be combined with `ics`:

```json
// 每年八月十五（农历）
{"lunar": {"rule": "YEARLY-LUNAR", "month": 8, "day": 15}}
// 每月初一（农历）；month/day 省略时取起始日的农历月日
{"lunar": {"rule": "MONTHLY-LUNAR", "day": 1, "interval": 1, "until": "2030-12-31"}}
// 每周一、周三（公历）
{"recurrence": {"freq": "weekly", "byDay": ["MO", "WE"], "count": 10}}
// 每月第 2 个周二（公历）
{"recurrence": {"freq": "monthly", "setPos": 2, "weekday": "TU"}}
```

- `lunar.rule`：`YEARLY-LUNAR`（要 `month` + `day`）或 `MONTHLY-LUNAR`（只要 `day`）。`leap: true` 只有该年真有这个闰月时才成立。农历月里没有三十就跳过那个月，不补位、不顺延——这是 FnCal 的既定口径。
- `lunar: null` 清除农历规则，事件回到单次。
- `recurrence` 支持：每天、每周指定星期、每月第 N 天、每月第 N 个星期几、每年；可带 `interval` / `count` / `until`。其它组合返回 `recurrence_unsupported` 并列出支持范围。
- `ics` 已经带 `RRULE` 时再给 `lunar` 返回 `lunar_conflicts_ics`，且**一个字节都不写**；要农历重复就只给结构化字段。
- 读回的 `lunar` 是**该实例**的农历日期（`{year, month, day, leap, text: "八月十五"}`），`lunarRule` 是规则（没有则 `null`），`recurrence` 是公历规则（没有则 `null`）。
- 任务只写在 `type: "vtodo"` 的日历里；`list_calendars` 的 `type` 就是判据。任务必须有 `due`，没有到期日的任务不能加重复（`task_due_required`）。
- `complete_task` 与网页勾选同一口径：有重复就推进到严格晚于本次到期日的下一期并保持未完成，`count` / `until` 用尽才变已完成。返回 `completed` / `advanced`；农历小月照样跳过。

```json
// 建一个农历每月初一的重复任务
{"name":"create_task","arguments":{
  "calendarId":"tasks","title":"交房租","due":"2026-12-09T09:00:00+08:00",
  "lunar":{"rule":"MONTHLY-LUNAR","day":1}}}

// 勾完成 → 到期日推到下一个农历初一
{"name":"complete_task","arguments":{"uid":"…"}}
```

### 附件（0.9.1）：三种存放位置

附件永远属于**某一次**日程（重复系列要写 `<uid>::<毫秒>` 或传 `recurrenceId`；系列主记录本身没有附件）。先 `list_attachments` 取 id，再 `get_attachment`。

`storage` 有三种，行为不同：

| `storage` | 含义 | 读 | 写（AI） |
|---|---|---|---|
| `app` | 应用内（随 FnCal 数据备份） | 正常读，受实例限额 | `create_attachment_upload_link` 可签发；上限取「剩余额度」与「单文件上限 + 1 MB」的较小值 |
| `library` | NAS 附件库（用户在设置里指定的目录） | 正常读；视频只回元数据与流式链接 | 可签发上传链接；与应用内共用实例限额 |
| `linked` | 关联文件夹（用户自己的目录，**固定只读**） | 列出条目、按 `id` 读单个文件、子目录最多 10 层 | 所有写操作回 `folder_read_only`：不能上传、删除、改名，也不能签发上传链接 |

- 关联文件夹没有读写档位，也没有 `X-FNCAL-FOLDER-MODE`；要在那里增删文件，请用户自己到 NAS 上操作。
- FnCal 不在绑定目录里建任何文件或目录（不写索引、不缓存、不写缩略图），**不改名、不移动、不删除用户自己的文件**；这些文件永不进 FnCal 备份。
- `get_attachment` 单条读取上限 5 MB（`attachment_too_large_for_mcp`），超过只给链接；图片同时给 `image` 块与 `/i/a/<令牌>` 链接，30 分钟有效、最多 50 次，过期 410。
- 上传链接 `url` 形如 `/u/a/<令牌>`：用户在自己手机浏览器打开就能选文件。凭据设了 PIN 就先验 PIN（错 5 次失效），没设 PIN 则链接本身即凭据；页面上传不需要登录、不接受客户端改目标；过期 410，文件数用完 409 `attachment_link_exhausted`。把链接原样发给用户，**不要**让他把文件贴进对话。
- 凭据的「附件」开关（`allowAttachments`，默认开）关闭后，三个附件工具统一回 `attachment_forbidden`，已签发的链接立即失效。
- `delete_event` 遇到带附件的日程，第一次返回 `attachment_confirm_required` + `attachments: {count, storage}`，**不删**；把数量与位置告诉用户，得到确认后带 `confirmAttachments: true` 再调。

### Approval receipts — do not poll

When the user settles a proposal on the FnCal approval page, the result comes back to the MCP client in one of three ways; no polling loop is needed.

- **Push notification** (client already has a `GET /mcp` event stream open): a JSON-RPC notification `notifications/fncal/approval-decision` with `proposalId`, `action` (`accept` / `reject`), `ok`, `decidedAt` and `credentialId`. It carries no link, token or PIN. A client without an open stream simply receives none; the decision is still applied.
- **`wait_for_approval`** — call it after handing the user an `approvalUrl` when you want to block briefly instead of ending the turn. `timeoutSeconds` defaults to 60 (5–120), `proposalIds` narrows it. The reply is `{ decided, pending, timedOut }`: `decided` holds settled receipts, a timeout returns `timedOut: true` and the still-pending ids. Other requests keep working while it waits; do not call it in a retry loop.
- **`receipts` on any tool reply** — if a decision happened since your last call, the next successful tool reply carries an extra `receipts` array (at most 20, fields `proposalId`, `action`, `ok`, `decidedAt`) and each receipt appears exactly once. Report those decisions to the user as ordinary sentences; do not repeat a receipt you already reported.

Receipts are kept for 24 hours; an expired, undelivered one is dropped. A decision never depends on the client being connected.

## 4 How to work

1. **Orient before writing.** `list_calendars` first (cheap) so you use a real `calendarId` and know which calendars are `write`; guessing ids produces not-found.
2. **Resolve relative dates yourself** against the current date and the user's time zone; the API takes absolute ISO times. Never ask the user for an ISO string.
3. **Check for conflicts** with `find_free_slots` before proposing a meeting, and mention what you avoided ("10:00 你有会，我放在 11:00").
4. **Create with a clear title** (what/who, not "会议"), put the useful context in `description` only if the credential may read/write it — if the field is masked, do not claim you wrote it.
5. **Report the truncated picture honestly.** If you cannot see a calendar or a field, say what you could see; do not invent the rest.
6. **Never claim a change is done when it is a proposal.** Read `applied` in the result.
7. **Never settle a queue on your own initiative, and never choose the mode for the user.** With two or more pending and a popup-capable client, the popup asks; with exactly one, go straight to the single popup. Without elicitation nothing can be settled from the conversation — hand it to FnCal's 提案 panel. Treating a chat "yes" as the click is a failure, not a shortcut.
8. **Label only with real tags.** When the user asks for a label, read `list_tags` first and pass a name it returned; when they ask what a label is for, filter with `list_events` `tags` instead of scanning titles. Creating, renaming or deleting a tag is allowed since 0.7.13 but follows the credential's tag switches (`tagWriteMode` governs create and update, `tagDeleteMode` governs delete) — with the default 提案 the user confirms it first; say that, do not claim it is done.

Worked examples (day plan, scheduling a meeting, moving an event, deleting with confirmation, weekly review): [reference/examples.md](reference/examples.md).

## 5 Failure text you will see

| Symptom | Meaning | Do |
|---|---|---|
| tool `isError`, "未找到该事件：它可能不存在、不在你的时间窗口内，或对你的凭据不可见。" | on a **read**: hidden from this credential, absent, or outside the window — deliberately indistinguishable | stop; do not enumerate alternatives |
| tool `isError`, "未找到该日历：它可能不存在，或对你的凭据不可见。" | on a **write**: the target calendar is hidden from this credential or does not exist | stop; ask which calendar they mean only once, from `list_calendars` |
| tool `isError`, "该日历只有「只读」权限：请在 FnCal 的 AI 凭据里把这个日历改成「读写」后再试。" | the calendar is readable but the credential's level is `read`, so the write cannot be accepted | report that sentence as-is; the user raises the level in 设置 → AI, then you retry |
| tool `isError`, "这个时间在你的凭据时间窗外：请在 FnCal 里放宽这个凭据的时间窗，或换一个窗口内的时间。" | the calendar is writable; the time is outside the credential's window | choose a time inside the window, or ask the user to widen it |
| tool `isError`, "结束时间必须晚于开始时间。" | `end` is not later than `start` (all-day events are exempt; zero-length events are allowed) | fix the times, then retry once |
| `409` / `reason: stale` on accept | the event changed since the proposal | re-read and re-propose |
| `202`/`applied:false` | proposal created, waiting for the human | say so, do not retry |
| tool `isError`, "删除失败：回收站写入失败，日程未删除" | trash mode, but writing the trash entry failed — the event was **not** deleted | tell the user nothing was deleted; retry later or ask them to use proposal mode |
| tool `isError`, "删除失败：回收站不可用，日程未删除" | trash storage unavailable on this instance — the event was **not** deleted | report; nothing changed |
| tool `isError`, `code: "approval_requires_ui"`, `reason: "no_elicitation"` | this client cannot show FnCal's confirmation popup, so the server refuses to approve anything (any pending count) | relay `message` and `approvalUrl`; the user settles it on that page (PIN if set); do not retry, do not pass `confirmed` |
| tool `isError`, `code: "approval_requires_ui"`, `reason: "stream_unavailable"` | the client declared elicitation but the popup stream could not be written | relay `message` and `approvalUrl`; nothing was settled — the user settles it on that page |
| `{ code: "no_proposals", total: 0 }` | nothing is waiting for approval | say so; ask nothing, retry nothing |
| tool `isError`, "凭据未开启 AI 端批准，请到 FnCal 设置里打开，或在日历界面批准" | this credential may not settle proposals from your side | report as-is; the human approves in FnCal or turns the switch on in 设置 → AI |
| tool `isError`, "未找到该提案：它可能不存在、已被处理，或不属于你的凭据。" | approval tool: wrong id, already settled, or another credential's proposal | stop; re-list with `list_proposals` once at most |
| HTTP `401` with `code: "unauthorized"` | token wrong, revoked, or expired by rotation | ask the user for a new credential |
| HTTP `401` with `code: "unauthorized"` and "需要 AI 凭据（Bearer）" | the header value is the bare token; the `Bearer ` scheme is missing | send `Authorization: Bearer <token>`, do not change the token |
| HTTP `403` with body `browser_signature_banned` | a proxy in front (usually Cloudflare) blocked the client's default User-Agent, such as `python-urllib/3.x` | set a normal custom User-Agent in the client; retrying the same request changes nothing |
| HTTP `404` on everything | MCP switch is off on that instance | tell the user to enable it under 设置 → AI |
| HTTP `429` | rate limited | wait `Retry-After` seconds |
| `{ ok: false, code: "rate_limited", retryAfterSec, message }` | too many writes in a short window | wait `retryAfterSec` seconds, then retry once |
| `{ ok: false, code: "calendar_not_found" }` on a write | the target calendar was deleted, or is not among the user's calendars | re-list with `list_calendars`; do not retry the same id |
| tool `isError`, `code: "calendar_read_only"`, "订阅日历只读" | the calendar is a subscription: its events are read-only at the source | edit them at the subscription source; retrying here changes nothing |
| tool `isError`, `code: "folder_read_only"`, "该日程的附件在 NAS 文件夹中管理，FnCal 只读不改。" | this event's attachments are managed in a NAS folder, so FnCal will not add or delete them | tell the user to manage those files on the NAS; do not retry |
| 0 files, `code: "folder_not_granted"`, "该文件夹没有对你开放，请让管理员在「其他用户 → 文件夹访问权限」里添加" | the event is bound to a NAS folder this credential's account was not granted (or the grant was revoked) | report it as-is; ask the administrator for folder access; do not retry or guess paths |
| tool `isError`, `code: "confirmation_timeout"`, "确认超时，本次操作没有执行；需要时请重新发起一次。" | the confirmation popup was not answered in time (120 s) | nothing was executed; if the user still wants it, re-run the same request |
| HTTP `404` with `code: "session_not_found"`, "会话不存在或已过期，请重新 initialize" | the `mcp-session-id` is unknown or has expired | call `initialize` again, keep the new session header, then retry once |
| HTTP `406` with `code: "sse_required"`, "GET /mcp 需要 Accept: text/event-stream" | `GET /mcp` was opened without the SSE `Accept` header | use an SSE-capable client for the stream, or call tools with `POST /mcp` |
| tool `isError`, `code: "restore_in_progress"`, "正在恢复备份，请稍后再试" | the instance is restoring a backup and holds a write lock | wait, then retry later; nothing was changed |
| HTTP `413` with `code: "too_large"` | the JSON-RPC body is above 256 KB | split the call; send fewer ids or shorter text per request |
| `code: "invalid"`, with `field` and `message` | an argument failed validation; `message` names the field and the reason | fix that argument as `message` says, then retry once |
| tool `isError`, `code: "attachment_confirm_required"`, with `attachments` | first delete of an event or task that still has attachments; nothing was deleted | read the `attachments` summary, tell the user what will go, then retry with `confirmAttachments: true` |
| tool `isError`, `code: "attachment_forbidden"`, "该凭据未开启附件权限" | this credential's attachment switch is off | ask the user to turn attachments on in 设置 → AI, then retry |
| tool `isError`, `code: "attachment_link_forbidden"`, "这枚凭据没有写权限，无法签发上传链接。" | `create_attachment_upload_link` needs a writable calendar for this credential | report as-is; the user raises the credential to write, then you retry |
| tool `isError`, `code: "attachment_too_large_for_mcp"`, "附件超过 5 MB，请到网页下载或打开链接。" | the attachment is above the 5 MB inline limit | give the user the link or the FnCal web address; do not retry |
| tool `isError`, `code: "not_found"` on an attachment call | the attachment is hidden from this credential, absent, outside the window, or the target calendar is not yours | stop; do not probe other ids |
| tool `isError`, `code: "attachment_too_large"`, "单个附件不能超过 N MB" | the file or the upload link target is above the instance's per-file limit | tell the user the limit; do not retry the same file |

## 6 Boundaries

- Schedule only. Do not use FnCal as a note store or a contact database.
- Do not attempt to discover hidden calendars by probing ids, titles, or timing.
- This endpoint is inbound only: FnCal never calls out. The only outbound request you make on its behalf is fetching a newer copy of this skill from §0. Do not promise notifications, reminders sent by e-mail, or integrations it does not have.
- Never promise a trash restore: recovery happens only in the FnCal interface, by the user.
- The token is a secret. Never print it, log it, or put it in a file the user might share; if the user pastes it in chat, tell them to rotate it in 设置 → AI.
