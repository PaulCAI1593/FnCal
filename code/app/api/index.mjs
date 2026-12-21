// REST facade (M3.2): health/version + account session endpoints.
// M3.5 grows this into the REST + KV facade the web client needs.
//
// Routes:
//   GET  /api/health           public
//   GET  /api/version          public
//   POST /api/auth/login       { username, password }  -> session + CSRF cookies
//   POST /api/auth/logout      clears cookies
//   POST /api/auth/logout-all  revokes every session of this account (0.1.2)
//   GET  /api/auth/me          current user
//   POST /api/auth/password    { oldPassword, newPassword } + X-CSRF-Token
//
// `mustChangePassword` rides along in login/session/me responses: the web client
// shows a blocking change-password screen until it is cleared. Since 0.2.8 the
// REST business endpoints are also gated: a cookie session with the flag set gets
// 403 `password_change_required` (auth endpoints stay reachable so the user can
// actually change the password). The DAV entry point (`dav/handler.mjs`) blocks
// the flag too — for Basic and cookie sessions alike — because the reset password
// 1234567890 is a public constant: clients get 403 until the password is changed
// in the web UI.

import { currentContext } from '../lib/request-context.mjs';
import { NOT_FOUND_BODY } from '../lib/ai-grants.mjs';
import { checkForUpdate } from '../lib/update-check.mjs';

const MAX_BODY_BYTES = 64 * 1024;

function sendJson(res, status, body, extraHeaders = {}) {
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': payload.length,
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(payload);
}

function setCookies(res, cookies) {
  if (Array.isArray(cookies) && cookies.length) res.setHeader('Set-Cookie', cookies);
}

function safeDecode(value) {
  try {
    return decodeURIComponent(String(value || ''));
  } catch {
    return String(value || '');
  }
}

/** 0.6.1：登录设备/接入接口的错误映射（会话、CSRF、限流、404）。 */
function authFailure(res, result) {
  const reason = (result && result.reason) || 'unauthorized';
  const status = (result && result.status) || 401;
  const headers = {};
  if (result && result.retryAfterSec) headers['Retry-After'] = String(result.retryAfterSec);
  if (reason === 'csrf_failed') {
    return sendJson(res, 403, { ok: false, code: 'csrf', message: 'CSRF 校验失败，请刷新后重试' }, headers);
  }
  if (reason === 'session_required') {
    return sendJson(res, 403, { ok: false, code: 'session_required', message: '该操作需要登录会话' }, headers);
  }
  if (reason === 'rate_limited') {
    return sendJson(res, 429, { ok: false, code: 'rate_limited', message: '操作过于频繁，请稍后再试' }, headers);
  }
  if (reason === 'not_found') {
    return sendJson(res, 404, { ok: false, code: 'not_found', message: '记录不存在或已被撤销' }, headers);
  }
  if (reason === 'invalid') {
    return sendJson(res, 400, { ok: false, code: 'invalid', field: result.field || null, message: '参数不合法' }, headers);
  }
  if (reason === 'session_revoked') {
    return sendJson(res, 401, { ok: false, code: 'session_revoked', message: '登录状态已失效，请重新登录' }, headers);
  }
  return sendJson(res, status, { ok: false, code: 'unauthorized', error: reason, message: '请先登录' }, headers);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({});
      try {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error('invalid json'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

export function createApiHandler({ version, auth, kv, admin, data, calendars, shares = null, attachments = null, instance = null, backup = null, uploadLinks = null, folders = null, tags = null, annual = null, ai = null, aiRest = null, widgetRest = null, restoreLock = null, health = null, reconcileStatus = null, reconcileDiagnostics = null, reconcileFixDavAccess = null, audit = null, securityApi = null, httpsStatus = null }) {
  async function handleAuth(req, res, pathnameIn) {
    const remoteAddress = (req.socket && req.socket.remoteAddress) || null;
    // M2 §6.2 paths are `/api/v1/auth/*`; the M3.2 implementation used
    // `/api/auth/*`. Both are served, so old scripts and the shipped frontend
    // (api-client.js uses `/api/v1/*`) work against one backend.
    const pathname = pathnameIn.replace(/^\/api\/v1\/auth\//, '/api/auth/');

    if (pathname === '/api/auth/login') {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, err.status || 400, { ok: false, error: err.message });
      }
      const result = await auth.login({ req, username: body.username, password: body.password });
      if (!result.ok) {
        const headers = {};
        if (result.retryAfterSec) headers['Retry-After'] = String(result.retryAfterSec);
        const code = result.reason === 'invalid_credentials' ? 'bad_credentials' : result.reason;
        const message = code === 'bad_credentials'
          ? '用户名或密码错误'
          : (code === 'rate_limited' ? '尝试次数过多，请稍后再试' : '登录失败');
        // `rate_limited` keeps its status; bad credentials are 401.
        const status = result.status || 401;
        return sendJson(res, status, { ok: false, code, error: result.reason, message, retryAfter: result.retryAfterSec || null }, headers);
      }
      setCookies(res, result.cookies);
      // 0.2.13：开了两步验证或需要强制改密时不下发正式会话，前端据此进入对应步骤。
      return sendJson(res, 200, {
        ok: true,
        user: result.user,
        uid: result.user.id,
        role: result.user.role,
        mustChangePassword: Boolean(result.mustChangePassword),
        totpRequired: Boolean(result.totpRequired),
        challenge: result.challenge || '',
        mfaPending: Boolean(result.mfaPending),
        csrf: result.csrfToken,
        csrfToken: result.csrfToken,
      });
    }

    // 0.2.13 两步验证的第二步：凭挑战令牌或受限会话提交 6 位验证码 / 一次性恢复码。
    if (pathname === '/api/auth/totp') {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, err.status || 400, { ok: false, error: err.message });
      }
      if (typeof auth.verifyTotpStep !== 'function') {
        return sendJson(res, 501, { ok: false, code: 'totp_unavailable', message: '当前版本不支持两步验证' });
      }
      const result = await auth.verifyTotpStep({
        req,
        code: body.code,
        recoveryCode: body.recoveryCode,
        challenge: body.challenge,
      });
      if (!result.ok) {
        const reasons = {
          challenge_expired: { status: 401, message: '登录验证已过期，请重新输入密码' },
          invalid_code: { status: 401, message: '验证码不正确或已使用，请重新输入' },
          rate_limited: { status: 429, message: '尝试次数过多，请稍后再试' },
          totp_disabled: { status: 400, message: '该账号未开启两步验证，请重新登录' },
        };
        const mapped = reasons[result.reason] || { status: result.status || 400, message: '验证失败' };
        const headers = {};
        if (result.retryAfterSec) headers['Retry-After'] = String(result.retryAfterSec);
        return sendJson(res, mapped.status, {
          ok: false,
          code: result.reason,
          error: result.reason,
          message: mapped.message,
          retryAfter: result.retryAfterSec || null,
        }, headers);
      }
      setCookies(res, result.cookies);
      return sendJson(res, 200, {
        ok: true,
        user: result.user,
        uid: result.user.id,
        role: result.user.role,
        mustChangePassword: Boolean(result.mustChangePassword),
        mfaPending: Boolean(result.mfaPending),
        csrf: result.csrfToken,
        csrfToken: result.csrfToken,
      });
    }

    // Contract endpoint for the browser client: `{uid, username, role, csrf}`.
    if (pathname === '/api/auth/session') {
      if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      const result = await auth.me({ req });
      if (!result.ok) return sendJson(res, 401, { ok: false, code: 'unauthorized', error: result.reason });
      // 0.8.31：会话接口顺带修好 `caldav_csrf`（旧一代 cookie 会让写请求一直 403）。
      const cookies = [result.refreshCookie, result.csrfCookie].filter(Boolean);
      if (cookies.length) setCookies(res, cookies);
      const user = result.user;
      return sendJson(res, 200, {
        ok: true,
        uid: user.id,
        username: user.username,
        displayName: user.displayName,
        role: user.role,
        disabled: user.disabled,
        mustChangePassword: Boolean(user.mustChangePassword),
        mfaPending: Boolean(result.mfaPending),
        totpRequired: Boolean(result.totpRequired),
        csrf: result.csrfToken || '',
        user,
        via: result.via,
      });
    }

    if (pathname === '/api/auth/logout') {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      const result = await auth.logout({ req });
      setCookies(res, result.cookies);
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/api/auth/logout-all') {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      const result = await auth.logoutAll({ req });
      if (!result.ok) {
        if (result.reason === 'csrf_failed') {
          return sendJson(res, 403, { ok: false, code: 'csrf', message: 'CSRF 校验失败，请刷新后重试' });
        }
        if (result.reason === 'session_required') {
          return sendJson(res, 403, { ok: false, code: 'session_required', message: '退出全部设备需要登录会话' });
        }
        return sendJson(res, result.status || 401, { ok: false, code: 'unauthorized', message: '请先登录' });
      }
      setCookies(res, result.cookies);
      return sendJson(res, 200, { ok: true });
    }

    // 0.6.1（M5 §S2）：「我的安全」→ 登录设备与接入。
    // 两个前缀都可达（`/api/auth/*` 与 `/api/v1/auth/*`，上面已归一）。
    if (pathname === '/api/auth/sessions') {
      if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      const result = await auth.listSessions({ req });
      if (!result.ok) return authFailure(res, result);
      return sendJson(res, 200, { ok: true, sessions: result.sessions });
    }

    if (pathname.startsWith('/api/auth/sessions/')) {
      if (req.method !== 'DELETE') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      const id = safeDecode(pathname.slice('/api/auth/sessions/'.length));
      const result = await auth.revokeSession({ req, id });
      if (!result.ok) return authFailure(res, result);
      if (result.cookies) setCookies(res, result.cookies);
      return sendJson(res, 200, { ok: true, current: Boolean(result.current) });
    }

    if (pathname === '/api/auth/connections') {
      if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      const result = await auth.listConnections({ req });
      if (!result.ok) return authFailure(res, result);
      return sendJson(res, 200, { ok: true, connections: result.connections });
    }

    if (pathname.startsWith('/api/auth/connections/')) {
      if (req.method !== 'DELETE') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      const id = safeDecode(pathname.slice('/api/auth/connections/'.length));
      const result = await auth.revokeConnection({ req, id });
      if (!result.ok) return authFailure(res, result);
      return sendJson(res, 200, { ok: true, kind: result.kind });
    }

    if (pathname === '/api/auth/me') {
      if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      const result = await auth.me({ req });
      if (!result.ok) {
        // 0.6.1：设备被撤销后，旧 cookie 立刻失效并给出可识别的 code。
        if (result.reason === 'session_revoked') {
          return sendJson(res, 401, { ok: false, code: 'session_revoked', error: 'session_revoked', message: '登录状态已失效，请重新登录' });
        }
        return sendJson(res, 401, { ok: false, error: result.reason });
      }
      if (result.refreshCookie) setCookies(res, [result.refreshCookie]);
      return sendJson(res, 200, {
        ok: true,
        user: result.user,
        mustChangePassword: Boolean(result.user && result.user.mustChangePassword),
        mfaPending: Boolean(result.mfaPending),
        totpRequired: Boolean(result.totpRequired),
        via: result.via,
      });
    }

    if (pathname === '/api/auth/password') {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, err.status || 400, { ok: false, error: err.message });
      }
      const result = await auth.changePassword({
        req,
        oldPassword: body.oldPassword,
        newPassword: body.newPassword,
      });
      if (!result.ok) {
        // CSRF failures are always 403 + Chinese message (M2 §6); a bad old
        // password stays 401, weak input 400.
        if (result.reason === 'csrf_failed') {
          return sendJson(res, 403, { ok: false, code: 'csrf', message: 'CSRF 校验失败，请刷新后重试' });
        }
        if (result.reason === 'session_required') {
          return sendJson(res, 403, { ok: false, code: 'session_required', message: '改密需要在浏览器登录会话中进行' });
        }
        if (result.reason === 'invalid_credentials') {
          return sendJson(res, 401, { ok: false, code: 'invalid_credentials', error: result.reason, message: '当前密码不正确' });
        }
        if (result.reason === 'weak_password') {
          return sendJson(res, 400, {
            ok: false,
            code: 'weak_password',
            error: result.reason,
            message: result.message || '新密码至少 8 位',
          });
        }
        if (result.reason === 'default_password_forbidden') {
          return sendJson(res, 400, {
            ok: false,
            code: 'default_password_forbidden',
            error: result.reason,
            message: '新密码不能使用默认密码 1234567890，请另设密码',
          });
        }
        return sendJson(res, result.status || 400, { ok: false, error: result.reason, message: '改密失败' });
      }
      setCookies(res, result.cookies);
      return sendJson(res, 200, {
        ok: true,
        user: result.user,
        uid: result.user.id,
        role: result.user.role,
        mustChangePassword: Boolean(result.mustChangePassword),
        totpRequired: Boolean(result.totpRequired),
        challenge: result.challenge || '',
        mfaPending: Boolean(result.mfaPending),
        csrf: result.csrfToken,
        csrfToken: result.csrfToken,
      });
    }

    // 0.2.13 自助安全：自己的两步验证 / CalDAV 专用密码（登录用户均可）。
    if (securityApi && (pathname.startsWith('/api/auth/totp/') || pathname.startsWith('/api/auth/app-passwords'))) {
      const handled = await securityApi.handleSelf(req, res, new URL(req.url || '/', 'http://localhost'), pathname);
      if (handled) return undefined;
    }

    return sendJson(res, 404, { ok: false, error: 'not_found', path: pathname, remoteAddress });
  }

  // 0.9.6 S2-c：恢复期写锁的放行名单。
  // 备份接口自身必须放行 —— 恢复请求、状态轮询、取消都是恢复期间的正常写入口；
  // 认证接口放行，否则恢复中连登录/退出都做不了，界面无法正常收尾。
  function restoreGateExempt(pathname) {
    return pathname.startsWith('/api/v1/backup')
      || pathname.startsWith('/api/backup')
      || pathname.startsWith('/api/v1/auth/')
      || pathname.startsWith('/api/auth/');
  }

  return async function handleApi(req, res) {
    const url = new URL(req.url || '/', 'http://localhost');
    const pathname = url.pathname;

    // 0.9.6 S2-c：同一用户正在恢复时，写入一律 503；读不受影响。
    // 放在路由之前、读 body 之前：上传类请求不会先把几 MB 收进来再拒。
    if (restoreLock
      && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)
      && !restoreGateExempt(pathname)) {
      const identity = await auth.authenticate(req);
      const locked = identity && identity.ok && identity.account
        ? restoreLock.blocked(identity.account.id)
        : null;
      if (locked) {
        return sendJson(res, 503, {
          ok: false,
          code: 'restore_in_progress',
          message: '正在恢复备份，请稍后再试',
        }, { 'Retry-After': '5' });
      }
    }

    // 0.6.12 C：首屏只读合并。一次返回版本与健康两个公开信息，网页页脚少一次往返。
    //
    // 安全边界（写在这里给后来人看）：这里是**白名单**，恰好三个顶层字段，
    // 只有版本号与可用性。任何凭据、会话、AI 配置、日历/事件数据都不许加进来；
    // 要加字段必须同时过 `code/app/test/bootstrap.test.mjs` 的白名单断言。
    // `Cache-Control: no-store` 由 sendJson 统一设置；未登录可读（同 /api/health）。
    if (req.method === 'GET' && pathname === '/api/bootstrap') {
      return sendJson(res, 200, {
        version,
        // 目前服务端与包版本同源；字段分开保留，方便以后单独给出服务端构建号。
        serverVersion: version,
        health: {
          ok: true,
          uptime: Math.round(process.uptime()),
          time: new Date().toISOString(),
        },
      });
    }
    if (req.method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, {
        ok: true,
        version,
        uptime: Math.round(process.uptime()),
        time: new Date().toISOString(),
        // 0.2.0: migration state; 0.1.9: effective port / entry template for the
        // "desktop card has no port" diagnostics.
        ...(typeof health === 'function' ? health() : {}),
      });
    }
    if (req.method === 'GET' && pathname === '/api/version') {
      return sendJson(res, 200, {
        version,
        ...(typeof httpsStatus === 'function' ? { https: httpsStatus() } : {}),
      });
    }
    if (pathname.startsWith('/api/auth/') || pathname.startsWith('/api/v1/auth/')) {
      return handleAuth(req, res, pathname);
    }

    // 0.3.0 P2：AI 侧 Bearer REST（/api/ai/v1/*）。与用户侧 /api/v1/ai/* 是两套：
    // 这里只认 `Authorization: Bearer`，绝不回落到 cookie 会话，因此放在改密闸门之前。
    // 未装配（降级启动）时也回 404 同字节——不向外证明这个实例有 AI 功能。
    if (pathname === '/api/ai' || pathname.startsWith('/api/ai/')) {
      if (!aiRest) return sendJson(res, 404, { ...NOT_FOUND_BODY });
      return aiRest.handle(req, res, url, {
        remoteAddress: (req.socket && req.socket.remoteAddress) || null,
      });
    }

    // 0.6.2（M5 §F）：桌面卡片只读摘要（/api/widget/v1/*）现在认会话 Cookie，
    // 与网页同一套登录态；只读 GET、不要 CSRF。未装配时按「不存在」处理。
    if (pathname === '/api/widget' || pathname.startsWith('/api/widget/')) {
      if (!widgetRest) return sendJson(res, 404, { ok: false, code: 'not_found' });
      return widgetRest.handleRead(req, res, url);
    }

    // 0.8.0（用户）：头像菜单「年度总结」的只读聚合。鉴权（会话 Cookie）在模块内做，
    // 只回月份/日历/分类计数，不含任何事件标题或正文；`calendars` 为空即空结果。
    if (annual && (pathname === '/api/annual-summary' || pathname === '/api/v1/annual-summary')) {
      return annual.handle(req, res, url);
    }

    // 0.2.8：被要求改密的账号，改密前只放行认证类接口（上面已处理）与身份读取
    // （GET /api/v1/me，前端用它刷新会话）；其余业务 API 一律 403 + 中文。
    const identityRead = pathname === '/api/v1/me' || pathname === '/api/me';
    const gated = pathname.startsWith('/api/v1/kv')
      || pathname.startsWith('/api/v1/calendars')
      || pathname.startsWith('/api/v1/shares')
      || pathname === '/api/v1/share-transfers'
      || pathname.startsWith('/api/v1/share-transfers/')
      || pathname === '/api/v1/notifications'
      || pathname.startsWith('/api/v1/notifications/')
      || pathname.startsWith('/api/v1/shared-events/')
      || pathname === '/api/v1/users'
      || pathname.startsWith('/api/v1/attachments')
      || pathname.startsWith('/api/v1/tags')
      || pathname.startsWith('/api/v1/tag-groups')
      || pathname.startsWith('/api/v1/ai')
      || pathname === '/api/v1/import'
      || pathname === '/api/v1/export'
      || pathname.startsWith('/api/v1/admin/users')
      || (identityRead && req.method !== 'GET');
    if (gated && (await rejectIfPasswordChangeRequired(req, res))) return;

    // 0.3.0：AI 用户侧（设置 / 凭据 / 提案）。鉴权与会话/CSRF 判定在 api/ai.mjs 内，
    // 与用户侧其它接口同一口径；未装配时按未实现处理（老数据/降级启动）。
    if (pathname === '/api/v1/ai' || pathname.startsWith('/api/v1/ai/')) {
      if (!ai) return sendJson(res, 501, { ok: false, code: 'ai_unavailable', message: 'AI 功能未启用' });
      return ai.handle(req, res, url);
    }

    // 0.4.14（用户 2026-11-04 需求）：头像菜单「检查更新」。只读、仅登录会话；
    // 结果由 lib/update-check.mjs 代请求（前端 CSP connect-src 'self'）。
    // 0.6.8（用户 2026-11-08）：「gitee、github 就两个源」——Gitee API 与 GitHub API 并行查，
    // 取版本号最大的那个源；返回 `sources[]` 供前端按「哪个源真有这一版」生成下载入口。
    // 不再有 `?source=` 参数与代理前缀。失败也回 200 + ok:false + code，不透传原始响应体。
    if (pathname === '/api/v1/update/check') {
      if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      const identity = await auth.authenticate(req);
      if (!identity.ok || !identity.account) {
        return sendJson(res, 401, { ok: false, code: 'unauthorized', message: '请先登录' });
      }
      try {
        return sendJson(res, 200, await checkForUpdate({ current: version }));
      } catch (err) {
        return sendJson(res, 200, {
          ok: false,
          current: version,
          latest: null,
          updateAvailable: false,
          url: null,
          gitee: null,
          sources: [],
          publishedAt: null,
          checkedAt: new Date().toISOString(),
          via: 'gitee',
          code: 'bad_response',
        });
      }
    }

    // 0.2.9：设置 → CalDAV 账户页的同步自检状态（最近一次启动自愈结果 + 当前缺失）。
    if (pathname === '/api/v1/caldav/status') {
      if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      const identity = await auth.authenticate(req);
      if (!identity.ok || !identity.account) {
        return sendJson(res, 401, { ok: false, code: 'unauthorized', message: '请先登录' });
      }
      if (!reconcileStatus) return sendJson(res, 200, { ok: true, status: null });
      try {
        const status = await reconcileStatus(identity.account.id);
        return sendJson(res, 200, { ok: true, status: status || null });
      } catch (err) {
        return sendJson(res, 200, { ok: true, status: null, error: String((err && err.message) || err) });
      }
    }

    // 0.2.10（阻断）：诊断包导出（管理员；只含结构信息，不含事件标题/内容）。
    if (pathname === '/api/v1/caldav/diagnostics') {
      if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      const identity = await auth.authenticate(req);
      if (!identity.ok || !identity.account) {
        return sendJson(res, 401, { ok: false, code: 'unauthorized', message: '请先登录' });
      }
      if (identity.account.role !== 'admin') {
        return sendJson(res, 403, { ok: false, code: 'forbidden', message: '只有管理员可以导出诊断包' });
      }
      if (!reconcileDiagnostics) return sendJson(res, 200, { ok: true, diagnostic: null });
      try {
        return sendJson(res, 200, { ok: true, diagnostic: await reconcileDiagnostics() });
      } catch (err) {
        return sendJson(res, 500, { ok: false, code: 'diagnostics_failed', message: String((err && err.message) || err) });
      }
    }

    // 0.2.10（1-17）：用户点「修复为可读写」——只 PATCH 自己的默认日历 davAccess。
    if (pathname === '/api/v1/caldav/dav-access-fix') {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      const identity = await auth.authenticate(req);
      if (!identity.ok || !identity.account) {
        return sendJson(res, 401, { ok: false, code: 'unauthorized', message: '请先登录' });
      }
      if (identity.via !== 'session') {
        return sendJson(res, 403, { ok: false, code: 'session_required', message: '请使用网页登录后操作' });
      }
      if (!auth.validateCsrf(req, identity.account)) {
        return sendJson(res, 403, { ok: false, code: 'csrf', message: 'CSRF 校验失败，请刷新后重试' });
      }
      if (!reconcileFixDavAccess) {
        return sendJson(res, 200, { ok: true, fixed: [], status: null });
      }
      try {
        const before = reconcileStatus ? await reconcileStatus(identity.account.id) : null;
        const fixed = await reconcileFixDavAccess(identity.account.id);
        if (fixed.length && audit) {
          audit.calendarDavAccessFixed({
            actor: identity.account.username,
            id: identity.account.id,
            username: identity.account.username,
            calendarIds: fixed.map((item) => item.calendarId),
            from: fixed.map((item) => item.from).join(','),
            remoteAddress: (req.socket && req.socket.remoteAddress) || null,
          });
        }
        const after = reconcileStatus ? await reconcileStatus(identity.account.id) : null;
        return sendJson(res, 200, { ok: true, fixed, before, status: after });
      } catch (err) {
        return sendJson(res, 500, {
          ok: false,
          code: 'dav_access_fix_failed',
          message: `修复失败：${String((err && err.message) || err)}`,
        });
      }
    }

    if (pathname === '/api/v1/me' || pathname === '/api/me') {
      return handleMe(req, res);
    }
    if (pathname === '/api/v1/kv' || pathname.startsWith('/api/v1/kv/')) {
      return handleKv(req, res, url);
    }
    // 1.0.0 P1：日历共享（用户列表 / 邀请 / 权限），必须在日历路由之前分流，
    // 否则 `/calendars/<id>/shares` 会被 `:calendarId` 当成日历自身的子路径。
    if (shares && (
      pathname === '/api/v1/users'
      || pathname === '/api/v1/shares'
      || pathname.startsWith('/api/v1/shares/')
      || pathname === '/api/v1/share-transfers'
      || pathname.startsWith('/api/v1/share-transfers/')
      || pathname === '/api/v1/notifications'
      || pathname.startsWith('/api/v1/notifications/')
      || pathname.startsWith('/api/v1/shared-events/')
      || /^\/api\/v1\/calendars\/[^/]+\/shares(\/|$)/.test(pathname)
      || /^\/api\/v1\/calendars\/[^/]+\/share-transfer\/?$/.test(pathname)
      || /^\/api\/v1\/calendars\/[^/]+\/events\/[^/]+\/share-transfer\/?$/.test(pathname)
    )) {
      if (pathname === '/api/v1/users' && req.method !== 'GET') {
        return sendJson(res, 405, { ok: false, code: 'method_not_allowed' });
      }
      return handleShares(req, res, url);
    }
    if (pathname === '/api/v1/calendars' || pathname.startsWith('/api/v1/calendars/')
) {
      // 0.9.0：附件挂在日历事件下面（`/calendars/<id>/events/<uid>/attachments`），
      // 必须在日历路由之前分流，否则 `:calendarId` 会把 `attachments` 当子路径。
      if (attachments && pathname.includes('/events/')) {
        return handleAttachments(req, res, url);
      }
      return handleCalendars(req, res, url);
    }
    if (pathname === '/api/v1/upload-links' || pathname.startsWith('/api/v1/upload-links/')) {
      return handleUploadLinks(req, res, url);
    }
    if (pathname === '/api/v1/attachments' || pathname.startsWith('/api/v1/attachments/')) {
      return handleAttachments(req, res, url);
    }
    // 0.9.1（B 项）：NAS 文件夹只读浏览（会话；测试接口带 CSRF）。
    if (folders && (pathname === '/api/v1/folders' || pathname.startsWith('/api/v1/folders/'))) {
      return handleFolders(req, res, url);
    }
    // 0.9.1（F.4B）：附件限额是实例级设置，GET 任何会话、PUT 仅管理员（由子路由判）。
    if (instance && (pathname === '/api/v1/instance' || pathname.startsWith('/api/v1/instance/'))) {
      return instance.handle(req, res, url);
    }

    // 0.9.2：按用户的备份与恢复。
    if (backup && pathname.startsWith('/api/v1/backup')) {
      return backup.handle(req, res, url);
    }
    // 0.7.0：标签注册表（会话读写；写需 CSRF）。0.7.1 加分组与批量排序。
    if (pathname === '/api/v1/tags' || pathname.startsWith('/api/v1/tags/')) {
      return handleTags(req, res, url);
    }
    if (pathname === '/api/v1/tag-groups' || pathname.startsWith('/api/v1/tag-groups/')) {
      return handleTags(req, res, url);
    }
    if (pathname === '/api/v1/import' || pathname === '/api/v1/export') {
      return handleData(req, res, url, pathname === '/api/v1/import' ? 'import' : 'export');
    }
    if (pathname === '/api/v1/admin/users' || pathname.startsWith('/api/v1/admin/users/')) {
      if (!admin) return sendJson(res, 501, { ok: false, code: 'not_implemented' });
      return admin.handle(req, res, url);
    }
    // 0.2.13 安全设置（管理员区，自带管理员鉴权 + CSRF）。
    if (securityApi && pathname.startsWith('/api/v1/admin/security')) {
      if (await securityApi.handleAdmin(req, res, url)) return undefined;
      return sendJson(res, 404, { ok: false, code: 'not_found', message: '接口不存在' });
    }

    return sendJson(res, 404, { ok: false, error: 'not_found', path: pathname });
  };

  /**
   * 0.2.8「首次登录强制改密」的服务端闸门：cookie 会话带了 mustChangePassword
   * 就拒绝业务 API（403 + 中文）。只在认证成功且确为会话时拦截；未登录交给下游
   * 返回 401，Basic/DAV 不在这里（客户端无法展示改密页）。
   * @returns {Promise<boolean>} true = 已经回了 403，调用方直接 return。
   */
  async function rejectIfPasswordChangeRequired(req, res) {
    // 受限会话（mfa:1）也要能被识别出来：0.2.13 起「必须改密」会下发 10 分钟
    // 受限会话，默认鉴权会拒绝它，这里显式放行才能返回 403 而不是 401。
    const identity = await auth.authenticate(req, { allowMfaPending: true });
    if (!identity || !identity.ok || identity.via !== 'session' || !identity.account) return false;
    if (identity.account.mustChangePassword) {
      sendJson(res, 403, {
        ok: false,
        code: 'password_change_required',
        message: '当前为临时密码，请先修改密码后再使用',
      });
      return true;
    }
    if (identity.mfaPending) {
      sendJson(res, 403, {
        ok: false,
        code: 'mfa_required',
        message: '请先完成两步验证后再使用',
      });
      return true;
    }
    return false;
  }

  async function handleMe(req, res) {
    if (req.method === 'PATCH') {
      // 0.2.x 需求 16：本人可改「显示名」，登录用户名/CalDAV principal 不变。
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, err.status || 400, { ok: false, error: err.message });
      }
      const result = await auth.updateProfile({ req, displayName: body.displayName });
      if (!result.ok) {
        if (result.reason === 'csrf_failed') {
          return sendJson(res, 403, { ok: false, code: 'csrf', message: 'CSRF 校验失败，请刷新后重试' });
        }
        if (result.reason === 'session_required') {
          return sendJson(res, 403, { ok: false, code: 'session_required', message: '修改显示名需要登录会话' });
        }
        if (result.reason === 'display_name_too_long') {
          return sendJson(res, 400, { ok: false, code: 'invalid_display_name', message: '显示名最多 100 个字符' });
        }
        return sendJson(res, result.status || 401, { ok: false, code: 'unauthorized', message: '请先登录' });
      }
      return sendJson(res, 200, { ok: true, user: result.user });
    }
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
    const result = await auth.me({ req });
    if (!result.ok) return sendJson(res, 401, { ok: false, code: 'unauthorized', error: result.reason });
    if (result.refreshCookie) setCookies(res, [result.refreshCookie]);
    const user = result.user;
    return sendJson(res, 200, {
      ok: true,
      uid: user.id,
      username: user.username,
      displayName: user.displayName,
      role: user.role,
      mustChangePassword: Boolean(user.mustChangePassword),
      user,
      via: result.via,
      csrf: result.csrfToken || '',
    });
  }

  /** Shared auth context for the REST data endpoints (session-bound, CSRF on writes). */
  async function handleData(req, res, url, action) {
    if (!data) return sendJson(res, 501, { ok: false, code: 'not_implemented' });
    const identity = await auth.authenticate(req);
    if (!identity.ok) return sendJson(res, 401, { ok: false, code: 'unauthorized' });
    if (identity.via !== 'session') {
      return sendJson(res, 403, { ok: false, code: 'session_required', message: '导入导出需要登录会话' });
    }
    const isWrite = action === 'import';
    if (isWrite && !['POST', 'PUT'].includes(req.method)) {
      return sendJson(res, 405, { ok: false, code: 'method_not_allowed' });
    }
    if (!isWrite && req.method !== 'GET') {
      return sendJson(res, 405, { ok: false, code: 'method_not_allowed' });
    }
    const csrfOk = auth.validateCsrf(req, identity.account);
    if (isWrite && !csrfOk) {
      return sendJson(res, 403, { ok: false, code: 'csrf', message: 'CSRF 校验失败，请刷新后重试' });
    }
    const context = currentContext();
    if (context) context.userId = identity.account ? identity.account.id : null;
    return action === 'import'
      ? data.handleImport(req, res, url, { authenticated: true, csrfOk })
      : data.handleExport(req, res, url, { authenticated: true, csrfOk });
  }

  async function handleKv(req, res, url) {
    if (!kv) return sendJson(res, 501, { ok: false, code: 'not_implemented' });
    const identity = await auth.authenticate(req);
    if (!identity.ok) return sendJson(res, 401, { ok: false, code: 'unauthorized' });
    const isWrite = ['POST', 'PUT', 'DELETE', 'PATCH'].includes(req.method);
    if (isWrite && identity.via !== 'session') {
      return sendJson(res, 401, { ok: false, code: 'session_required', message: '写操作需要登录会话' });
    }
    const context = currentContext();
    if (context) {
      context.userId = identity.account ? identity.account.id : null;
      context.username = identity.account ? identity.account.username : '';
      context.displayName = identity.account
        ? (identity.account.displayName || identity.account.username)
        : '';
      // 0.9.26 R38：文件夹访问权限按角色收窄，会话通道要带上角色。
      context.role = identity.account ? identity.account.role : undefined;
    }
    const csrfOk = identity.via === 'session' && identity.account
      ? auth.validateCsrf(req, identity.account)
      : false;
    return kv.handle(req, res, url, { authenticated: true, csrfOk });
  }

  /** 0.7.0 标签注册表：读要会话，写要会话 + CSRF。 */
  async function handleTags(req, res, url) {
    if (!tags) return sendJson(res, 501, { ok: false, code: 'not_implemented' });
    const identity = await auth.authenticate(req);
    if (!identity.ok || !identity.account) {
      return sendJson(res, 401, { ok: false, code: 'unauthorized', message: '请先登录' });
    }
    const isWrite = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method);
    if (isWrite && identity.via !== 'session') {
      return sendJson(res, 401, { ok: false, code: 'session_required', message: '写操作需要登录会话' });
    }
    const context = currentContext();
    if (context) {
      context.userId = identity.account.id;
      context.username = identity.account.username;
      context.displayName = identity.account.displayName || identity.account.username;
    }
    const csrfOk = identity.via === 'session' ? auth.validateCsrf(req, identity.account) : false;
    if (isWrite && !csrfOk) {
      return sendJson(res, 403, { ok: false, code: 'csrf', message: 'CSRF 校验失败，请刷新后重试' });
    }
    return tags.handle(req, res, url);
  }

  /** 1.0.0 P1：日历共享。会话读、会话 + CSRF 写（与日历 REST 同一口径）。 */
  async function handleShares(req, res, url) {
    if (!shares) return sendJson(res, 501, { ok: false, code: 'not_implemented' });
    const identity = await auth.authenticate(req);
    if (!identity.ok || !identity.account) {
      return sendJson(res, 401, { ok: false, code: 'unauthorized', message: '请先登录' });
    }
    const isWrite = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method);
    if (isWrite && identity.via !== 'session') {
      return sendJson(res, 401, { ok: false, code: 'session_required', message: '写操作需要登录会话' });
    }
    const context = currentContext();
    if (context) {
      context.userId = identity.account.id;
      context.username = identity.account.username;
      context.displayName = identity.account.displayName || identity.account.username;
    }
    const csrfOk = identity.via === 'session' ? auth.validateCsrf(req, identity.account) : false;
    if (isWrite && !csrfOk) {
      return sendJson(res, 403, { ok: false, code: 'csrf', message: 'CSRF 校验失败，请刷新后重试' });
    }
    // 1.0.0 P1 审查 H1：shares.handle 内部已兜底并记 shares_handler_failed；
    // 这里再拦一次，保证任何漏网异常也回 500 JSON 而不是让连接悬空。
    try {
      return await shares.handle(req, res, url, { authenticated: true, csrfOk });
    } catch (err) {
      if (res.headersSent || res.writableEnded) return undefined;
      return sendJson(res, 500, { ok: false, code: 'internal_error', message: '服务器内部错误' });
    }
  }

  /** Calendar collection REST (0.2.0): session for reads, session+CSRF for writes. */
  async function handleCalendars(req, res, url) {    if (!calendars) return sendJson(res, 501, { ok: false, code: 'not_implemented' });
    const identity = await auth.authenticate(req);
    if (!identity.ok) return sendJson(res, 401, { ok: false, code: 'unauthorized', message: '请先登录' });
    const isWrite = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method);
    if (isWrite && identity.via !== 'session') {
      return sendJson(res, 401, { ok: false, code: 'session_required', message: '写操作需要登录会话' });
    }
    const context = currentContext();
    if (context) context.userId = identity.account ? identity.account.id : null;
    const csrfOk = identity.via === 'session' && identity.account
      ? auth.validateCsrf(req, identity.account)
      : false;
    if (isWrite && !csrfOk) {
      return sendJson(res, 403, { ok: false, code: 'csrf', message: 'CSRF 校验失败，请刷新后重试' });
    }
    req.__caldavUsername = identity.account ? identity.account.username : '';
    return calendars.handle(req, res, url, { authenticated: true, csrfOk, ...identity });
  }

  /** Event attachments (0.9.0): session only, session+CSRF for writes. */
  // 0.9.1（任务书 §三·五 C.3）：附件上传链接的字节入口。
  // 这条路由**不看会话**：身份来自链接令牌绑定的 userId（与审批页同一口径，
  // `/u/a/<token>` 只凭令牌 + PIN）。CSRF 用链接作用域令牌，模块内比对。
  async function handleUploadLinks(req, res, url) {
    if (!uploadLinks) return sendJson(res, 501, { ok: false, code: 'not_implemented' });
    return uploadLinks.handle(req, res, url);
  }

  /** NAS 文件夹只读浏览（0.9.1 B 项）：会话鉴权；写测试带 CSRF。 */
  async function handleFolders(req, res, url) {
    if (!folders) return sendJson(res, 501, { ok: false, code: 'not_implemented' });
    const identity = await auth.authenticate(req);
    if (!identity.ok || !identity.account) {
      return sendJson(res, 401, { ok: false, code: 'unauthorized', message: '请先登录' });
    }
    if (identity.via !== 'session') {
      return sendJson(res, 403, { ok: false, code: 'session_required', message: '文件夹浏览只能在日历界面使用' });
    }
    const csrfOk = auth.validateCsrf(req, identity.account);
    const context = currentContext();
    if (context) {
      context.userId = identity.account.id;
      context.role = identity.account.role;
    }
    req.__caldavUsername = identity.account.username || '';
    // csrfOk 是 folders.handle 的第 5 个位置参数，不能塞进 identity 对象。
    return folders.handle(req, res, url, { ...identity, authenticated: true }, csrfOk);
  }

  async function handleAttachments(req, res, url) {
    if (!attachments) return sendJson(res, 501, { ok: false, code: 'not_implemented' });
    // 0.9.0：Bearer 就是 AI 通道（MCP / AI REST 用同一类凭据）。会话鉴权不认它，
    // 但这里直接按「附件只能在日历界面操作」回 403，与回收站同一口径，
    // 不让 AI 侧把 401 误读成「需要重试/换令牌」。
    const authHeader = String((req.headers && req.headers.authorization) || '').toLowerCase();
    if (authHeader.startsWith('bearer ')) {
      return sendJson(res, 403, { ok: false, code: 'session_required', message: '附件只能在日历界面操作' });
    }
    const identity = await auth.authenticate(req);
    if (!identity.ok || !identity.account) {
      return sendJson(res, 401, { ok: false, code: 'unauthorized', message: '请先登录' });
    }
    // 附件是日历界面功能（与回收站同一口径）：AI 凭据（Bearer）一律 403，
    // 附件字节永远不进 AI 的可读面。
    if (identity.via !== 'session') {
      return sendJson(res, 403, { ok: false, code: 'session_required', message: '附件只能在日历界面操作' });
    }
    const isWrite = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method);
    if (isWrite && !auth.validateCsrf(req, identity.account)) {
      return sendJson(res, 403, { ok: false, code: 'csrf', message: 'CSRF 校验失败，请刷新后重试' });
    }
    const context = currentContext();
    if (context) {
      context.userId = identity.account.id;
      context.role = identity.account.role;
    }
    req.__caldavUsername = identity.account.username || '';
    return attachments.handle(req, res, url, { ...identity, authenticated: true });
  }
}
