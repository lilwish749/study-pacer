/* 工作台 · 学情反馈助手 —— 后台服务（1.4.0）
 * 1) Supabase 登录：账号会话只保存在扩展后台，内容脚本拿不到登录凭证。
 * 2) 飞书扫码授权：令牌由服务端（Supabase Edge Function）换取，扩展只拿只读令牌。
 * 3) 读取老师自己的多维表格：Base 链接与分表映射保存在本机。
 */
importScripts('supabase-config.js');

const FEISHU = 'https://open.feishu.cn/open-apis';
const F_NAME = '学生姓名';
const F_CLASS = '班级名称';
const F_SUBJECT = '科目';
const F_TEXT = '课堂表现记录（誊抄在学情报告）';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ==================== Supabase 登录 ==================== */
const SB = (self.JHPY_SUPABASE || {});
const SB_URL = String(SB.url || '').replace(/\/+$/, '');
const SB_KEY = String(SB.anonKey || '');
const SESSION_KEY = 'jhpySession';
const K_AUTH = 'jhpyFeishuAuth';
const K_BASE = 'jhpyBase';
const K_MIGRATED = 'jhpyMigrated140';
const FN_NAME = 'feishu-auth';

function sbReady() {
  return /^https?:\/\//.test(SB_URL) && !!SB_KEY;
}

async function sbRequest(path, opt) {
  if (!sbReady()) throw new Error('扩展尚未配置 Supabase，请先在 supabase-config.js 填写 Project URL 与 anon key。');
  const o = opt || {};
  const headers = Object.assign({ apikey: SB_KEY, 'Content-Type': 'application/json' }, o.headers || {});
  if (o.token) headers.Authorization = 'Bearer ' + o.token;
  const res = await fetch(SB_URL + path, { method: o.method || 'GET', headers: headers, body: o.body });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (e) { json = null; }
  return { status: res.status, json: json, text: text };
}

function sbErr(r, fallback) {
  const j = r && r.json;
  const msg = (j && (j.error_description || j.msg || j.message || (typeof j.error === 'string' ? j.error : ''))) || '';
  if (/email not confirmed/i.test(msg)) return '邮箱尚未确认，请先到邮箱点击确认链接（或在 Supabase 关闭邮箱确认）。';
  if (/invalid login credentials/i.test(msg)) return '邮箱或密码不正确。';
  if (/user already registered/i.test(msg)) return '该邮箱已注册，请直接登录。';
  if (/password should be at least/i.test(msg)) return '密码太短，至少 6 位。';
  if (/unable to validate email|invalid format/i.test(msg)) return '邮箱格式不正确。';
  if (/rate limit|too many requests/i.test(msg)) return '尝试太频繁，请稍后再试。';
  if (/relation .* does not exist|does not exist/i.test(msg)) return '数据库缺少数据表，请先执行建表 SQL。';
  if (r && (r.status === 401 || r.status === 403)) return '登录已失效，请重新登录。';
  return msg || fallback || ('请求失败（HTTP ' + (r ? r.status : '?') + '）');
}

function normSession(j) {
  if (!j || !j.access_token) return null;
  return {
    access_token: j.access_token,
    refresh_token: j.refresh_token || '',
    expires_at: Date.now() + (Number(j.expires_in) || 3600) * 1000,
    user: j.user ? { id: j.user.id, email: j.user.email || '' } : null,
  };
}

function storeGet(key) {
  return new Promise((res) => {
    try { chrome.storage.local.get([key], (o) => res((o && o[key]) || null)); }
    catch (e) { res(null); }
  });
}

function storeSet(obj) {
  return new Promise((res) => {
    try { chrome.storage.local.set(obj, () => res(true)); }
    catch (e) { res(false); }
  });
}

function storeRemove(key) {
  return new Promise((res) => {
    try { chrome.storage.local.remove([key], () => res(true)); }
    catch (e) { res(false); }
  });
}

async function readSession() { return storeGet(SESSION_KEY); }
async function writeSession(s) { return storeSet({ [SESSION_KEY]: s }); }
async function dropSession() { return storeRemove(SESSION_KEY); }

async function refreshStored(session) {
  if (!session || !session.refresh_token) return null;
  const r = await sbRequest('/auth/v1/token?grant_type=refresh_token', {
    method: 'POST',
    body: JSON.stringify({ refresh_token: session.refresh_token }),
  });
  if (r.status >= 400 || !r.json || !r.json.access_token) return null;
  const ns = normSession(r.json);
  if (!ns) return null;
  await writeSession(ns);
  return ns;
}

async function fetchUser(token) {
  const r = await sbRequest('/auth/v1/user', { token: token });
  if (r.status === 401 || r.status === 403) return { expired: true };
  if (r.status >= 400 || !r.json) return { error: sbErr(r, '无法校验登录状态') };
  return { user: r.json };
}

async function fetchAllowed(user, token) {
  const q = '/rest/v1/jhpy_users?select=is_allowed&user_id=eq.' + encodeURIComponent(user.id) + '&limit=1';
  const r = await sbRequest(q, { token: token });
  if (r.status >= 400) return { error: sbErr(r, '无法读取使用权限') };
  const rows = Array.isArray(r.json) ? r.json : [];
  return { allowed: !!(rows[0] && rows[0].is_allowed === true) };
}

/* 内部使用：返回登录态与令牌；不要把它直接回传内容脚本 */
async function resolveSession() {
  let s = await readSession();
  if (!s) return { ok: false, signedOut: true, error: '请先登录。' };
  if (!s.expires_at || s.expires_at - Date.now() < 60000) {
    s = await refreshStored(s);
    if (!s) { await dropSession(); return { ok: false, expired: true, error: '登录已过期，请重新登录。' }; }
  }
  let u = await fetchUser(s.access_token);
  if (u.expired) {
    const ns = await refreshStored(s);
    if (!ns) { await dropSession(); return { ok: false, expired: true, error: '登录已过期，请重新登录。' }; }
    s = ns;
    u = await fetchUser(s.access_token);
    if (u.expired) { await dropSession(); return { ok: false, expired: true, error: '登录已过期，请重新登录。' }; }
  }
  if (u.error) return { ok: false, error: u.error };
  const a = await fetchAllowed(u.user, s.access_token);
  if (a.error) return { ok: false, error: a.error };
  return { ok: true, allowed: a.allowed, token: s.access_token, user: { id: u.user.id, email: u.user.email || '' } };
}

async function checkStored() {
  const r = await resolveSession();
  if (!r.ok) return r;
  return { ok: true, allowed: r.allowed, user: r.user };
}

async function afterAuth() {
  const chk = await checkStored();
  if (chk.ok) return chk;
  throw new Error(chk.error || '无法校验使用权限');
}

async function signIn(email, password) {
  const r = await sbRequest('/auth/v1/token?grant_type=password', {
    method: 'POST',
    body: JSON.stringify({ email: email, password: password }),
  });
  if (r.status >= 400 || !r.json || !r.json.access_token) throw new Error(sbErr(r, '登录失败'));
  const s = normSession(r.json);
  if (!s) throw new Error('登录失败：未返回登录凭证。');
  await writeSession(s);
  return afterAuth();
}

async function signUp(email, password) {
  const r = await sbRequest('/auth/v1/signup', {
    method: 'POST',
    body: JSON.stringify({ email: email, password: password }),
  });
  if (r.status >= 400) throw new Error(sbErr(r, '注册失败'));
  const s = normSession(r.json);
  if (!s) return { ok: true, needConfirm: true };
  await writeSession(s);
  return afterAuth();
}

async function signOut() {
  const s = await readSession();
  await dropSession();
  if (s && s.access_token) {
    try { await sbRequest('/auth/v1/logout', { method: 'POST', token: s.access_token }); } catch (e) { /* 忽略 */ }
  }
  return { ok: true };
}

async function fetchRelease() {
  const q = '/rest/v1/jhpy_release?select=min_version,latest_version,update_url,notice&id=eq.1&limit=1';
  const r = await sbRequest(q);
  if (r.status >= 400) return { ok: false, error: sbErr(r, '无法检查版本') };
  const row = Array.isArray(r.json) ? r.json[0] : null;
  return { ok: true, release: row || null };
}

async function handleAuth(msg) {
  if (!sbReady()) return { ok: false, error: '扩展尚未配置 Supabase，请先在 supabase-config.js 填写 Project URL 与 anon key。' };
  if (msg.action === 'signin') return signIn(msg.email, msg.password);
  if (msg.action === 'signup') return signUp(msg.email, msg.password);
  if (msg.action === 'status') return checkStored();
  if (msg.action === 'logout') return signOut();
  if (msg.action === 'version') return fetchRelease();
  return { ok: false, error: '未知操作：' + msg.action };
}

/* ==================== 飞书扫码授权 ==================== */
function fnUrl() {
  return SB_URL + '/functions/v1/' + FN_NAME;
}

async function fnCall(action, payload) {
  const s = await resolveSession();
  if (!s.ok) {
    const e = new Error(s.error || '请先登录。');
    e.code = 'UNAUTHORIZED';
    throw e;
  }
  if (!s.allowed) {
    const e = new Error('当前账号没有使用权限，请联系管理员开通白名单。');
    e.code = 'NOT_ALLOWED';
    throw e;
  }
  const res = await fetch(fnUrl(), {
    method: 'POST',
    headers: { apikey: SB_KEY, 'Content-Type': 'application/json', Authorization: 'Bearer ' + s.token },
    body: JSON.stringify(Object.assign({ action: action }, payload || {})),
  });
  const text = await res.text();
  let j = null;
  try { j = text ? JSON.parse(text) : null; } catch (e) { j = null; }
  if (!j) {
    const e = new Error('服务端无响应（HTTP ' + res.status + '）');
    e.code = 'SERVER';
    throw e;
  }
  if (j.ok === false) {
    const e = new Error(j.error || '请求失败');
    e.code = j.code || 'SERVER';
    throw e;
  }
  return j;
}

async function readAuth() { return storeGet(K_AUTH); }
async function writeAuth(o) { return storeSet({ [K_AUTH]: o }); }
async function readBase() { return storeGet(K_BASE); }
async function writeBase(o) { return storeSet({ [K_BASE]: o }); }

async function feishuStatus() {
  const auth = await readAuth();
  const base = await readBase();
  const now = Date.now();
  const hasToken = !!(auth && auth.access_token);
  const authorized = !!(hasToken && (!auth.expires_at || auth.expires_at > now));
  const expired = !!(hasToken && auth.expires_at && auth.expires_at <= now);
  return {
    ok: true,
    authorized: authorized,
    expired: expired,
    status: auth ? (auth.status || '') : '',
    state: auth ? (auth.state || '') : '',
    authorize_url: auth ? (auth.authorize_url || '') : '',
    expires_at: auth ? (auth.expires_at || 0) : 0,
    base: base ? {
      appToken: base.appToken || '',
      url: base.url || '',
      found: (base.tables || []).length,
      missing: base.missing || [],
    } : null,
  };
}

async function feishuStart() {
  const r = await fnCall('start');
  await writeAuth({
    state: r.state,
    status: 'pending',
    authorize_url: r.authorize_url || '',
    startedAt: Date.now(),
  });
  return { ok: true, state: r.state, authorize_url: r.authorize_url, expires_in: r.expires_in || 600 };
}

async function feishuPoll(state) {
  const st = String(state || '');
  if (!st) return { ok: false, error: '缺少授权状态，请重新生成二维码。' };
  const s = await resolveSession();
  if (!s.ok) return { ok: false, error: s.error || '请先登录。' };
  const q = '/rest/v1/jhpy_feishu_auth?select=status,access_token,expires_at,scope,error&state=eq.' +
    encodeURIComponent(st) + '&limit=1';
  const r = await sbRequest(q, { token: s.token });
  if (r.status >= 400) return { ok: false, error: sbErr(r, '无法查询授权状态') };
  const row = Array.isArray(r.json) ? r.json[0] : null;
  if (!row) return { ok: true, status: 'pending' };
  if (row.status === 'ready' && row.access_token) {
    const prev = (await readAuth()) || {};
    await writeAuth({
      state: st,
      status: 'ready',
      access_token: row.access_token,
      expires_at: Date.parse(row.expires_at) || (Date.now() + 7000 * 1000),
      scope: row.scope || '',
      authorize_url: prev.authorize_url || '',
      startedAt: prev.startedAt || Date.now(),
    });
    return { ok: true, status: 'ready', expires_at: row.expires_at };
  }
  if (row.status === 'error') return { ok: true, status: 'error', error: row.error || '授权失败' };
  if (row.status === 'revoked') return { ok: true, status: 'error', error: '授权已取消' };
  return { ok: true, status: 'pending' };
}

let refreshInFlight = null;

async function ensureFeishuToken(force) {
  const auth = await readAuth();
  if (!auth || !auth.access_token) {
    const e = new Error('还没有授权飞书，请先在「数据与授权」里扫码。');
    e.code = 'NO_AUTH';
    throw e;
  }
  if (!force && auth.expires_at && auth.expires_at - Date.now() > 5 * 60 * 1000) {
    return auth.access_token;
  }
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    try {
      const r = await fnCall('refresh', { state: auth.state });
      const next = Object.assign({}, auth, {
        status: 'ready',
        access_token: r.access_token,
        expires_at: Date.parse(r.expires_at) || (Date.now() + 7000 * 1000),
        scope: r.scope || auth.scope || '',
      });
      await writeAuth(next);
      return next.access_token;
    } catch (e) {
      if (e.code === 'reauth_required' || e.code === 'state_invalid') {
        await writeAuth({ status: 'expired', state: '' });
        const ne = new Error('飞书授权已失效，请重新扫码。');
        ne.code = 'REAUTH';
        throw ne;
      }
      throw e;
    } finally {
      refreshInFlight = null;
    }
  })();
  return refreshInFlight;
}

async function feishuLogout() {
  const auth = await readAuth();
  if (auth && auth.state) {
    try { await fnCall('revoke', { state: auth.state }); } catch (e) { /* 忽略 */ }
  }
  await storeRemove(K_AUTH);
  return { ok: true };
}

/* ==================== 多维表格：链接解析与分表匹配 ==================== */
function parseBaseUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return { ok: false, error: '请粘贴多维表格链接。' };
  if (/\/wiki\//i.test(s)) {
    return {
      ok: false,
      kind: 'wiki',
      error: '这是知识库（wiki）链接。请在飞书里打开这张表，用「⋯ → 复制链接」拿以 base/ 开头的那种链接。',
    };
  }
  let m = s.match(/\/base\/([A-Za-z0-9]+)/i);
  if (m) return { ok: true, appToken: m[1] };
  m = s.match(/\/bitable\/([A-Za-z0-9]+)/i);
  if (m) return { ok: true, appToken: m[1] };
  if (/^[A-Za-z0-9]{16,40}$/.test(s)) return { ok: true, appToken: s };
  return { ok: false, error: '没认出链接格式，请复制以 /base/ 开头的那种多维表格链接。' };
}

const CN_NUM = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10, '十一': 11, '十二': 12 };

function lessonFromTableName(name) {
  const s = String(name || '');
  let m = s.match(/第\s*0*(\d{1,2})\s*课/);
  if (m) { const n = Number(m[1]); if (n >= 1 && n <= 12) return n; }
  m = s.match(/第\s*([一二三四五六七八九十]{1,2})\s*课/);
  if (m) { const n = CN_NUM[m[1]] || 0; if (n >= 1 && n <= 12) return n; }
  m = s.match(/(?:^|\D)0*(\d{1,2})\s*(?:课|节)/);
  if (m) { const n = Number(m[1]); if (n >= 1 && n <= 12) return n; }
  m = s.match(/(?:lesson|class|chapter|l)\s*0*(\d{1,2})/i);
  if (m) { const n = Number(m[1]); if (n >= 1 && n <= 12) return n; }
  const nums = s.match(/\d{1,2}/g) || [];
  const uniq = Array.from(new Set(nums.map(Number))).filter((n) => n >= 1 && n <= 12);
  if (uniq.length === 1) return uniq[0];
  return 0;
}

function mapTables(tables) {
  const map = {};
  const conflicts = [];
  tables.forEach((t) => {
    const n = lessonFromTableName(t.name);
    if (!n) return;
    if (!map[n]) map[n] = { lesson: n, tableId: t.table_id, name: t.name };
    else conflicts.push(n);
  });
  const missing = [];
  for (let i = 1; i <= 12; i++) if (!map[i]) missing.push(i);
  return { map: map, missing: missing, conflicts: Array.from(new Set(conflicts)) };
}

function fsErr(code, msg) {
  const m = String(msg || '');
  let e;
  if (code === 99991679 || code === 99991672 || /app_scope_not_applied/.test(m)) {
    e = new Error('飞书应用缺少多维表格只读权限，需要管理员在飞书开放平台开通（你这边不用操作）。');
  } else if (code === 99991663 || /invalid access token/i.test(m)) {
    e = new Error('飞书授权已失效，请重新扫码。');
    e.code = 'REAUTH';
    return e;
  } else if (code === 91403 || /permission|forbidden|denied/i.test(m)) {
    e = new Error('你的飞书账号打不开这张表，请确认链接来自你自己的表格，并且用的是同一个企业账号。');
  } else if (/not found/i.test(m) || code === 1254005 || code === 1254004) {
    e = new Error('找不到这张多维表格，请确认链接是否有效、表格是否被删除。');
  } else {
    e = new Error('读表失败：' + code + ' ' + m);
  }
  if (!e.code) e.code = 'FEISHU';
  return e;
}

async function listTables(token, appToken) {
  const out = [];
  let pageToken = '';
  for (let i = 0; i < 10; i++) {
    let url = FEISHU + '/bitable/v1/apps/' + encodeURIComponent(appToken) + '/tables?page_size=100';
    if (pageToken) url += '&page_token=' + encodeURIComponent(pageToken);
    const res = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
    const j = await res.json().catch(() => null);
    if (!j) throw new Error('飞书接口无响应（HTTP ' + res.status + '）');
    if (j.code !== 0) throw fsErr(j.code, j.msg);
    const d = j.data || {};
    (d.items || []).forEach((t) => out.push({ table_id: t.table_id, name: t.name }));
    if (!d.has_more || !d.page_token) break;
    pageToken = d.page_token;
  }
  return out;
}

async function fetchRecordsV1(token, appToken, tableId) {
  const items = [];
  let pageToken = '';
  for (let page = 0; page < 40; page++) {
    let url = FEISHU + '/bitable/v1/apps/' + encodeURIComponent(appToken) +
      '/tables/' + encodeURIComponent(tableId) + '/records?page_size=500';
    if (pageToken) url += '&page_token=' + encodeURIComponent(pageToken);
    const res = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
    const j = await res.json().catch(() => null);
    if (!j) throw new Error('飞书接口无响应（HTTP ' + res.status + '）');
    if (j.code !== 0) throw fsErr(j.code, j.msg);
    const d = j.data || {};
    (d.items || []).forEach((it) => items.push(it));
    if (!d.has_more || !d.page_token) break;
    pageToken = d.page_token;
    await sleep(100);
  }
  return items;
}

async function feishuSetBase(url) {
  const p = parseBaseUrl(url);
  if (!p.ok) return { ok: false, error: p.error, kind: p.kind || '' };
  const auth = await readAuth();
  if (!auth || !auth.access_token) {
    return { ok: false, error: '还没有授权飞书，请先扫码授权。', code: 'NO_AUTH' };
  }
  let token;
  try { token = await ensureFeishuToken(); }
  catch (e) { return { ok: false, error: e.message, code: e.code || '' }; }

  let tables;
  try { tables = await listTables(token, p.appToken); }
  catch (e) { return { ok: false, error: e.message, code: e.code || '' }; }

  if (!tables.length) {
    return { ok: false, error: '这张表里没有找到任何数据表，请确认链接是否来自你的多维表格。' };
  }
  const m = mapTables(tables);
  if (!Object.keys(m.map).length) {
    return {
      ok: false,
      error: '没认出哪些分表是「第1课」…。请把分表名改成「第1课」「第2课」这样带课次数字的名字；目前只认出 0 张。',
      tables: tables.map((t) => t.name),
    };
  }
  await writeBase({
    url: String(url).trim(),
    appToken: p.appToken,
    tables: Object.values(m.map).sort((a, b) => a.lesson - b.lesson),
    missing: m.missing,
    conflicts: m.conflicts,
    at: Date.now(),
  });
  return {
    ok: true,
    appToken: p.appToken,
    found: Object.keys(m.map).length,
    missing: m.missing,
    conflicts: m.conflicts,
  };
}

/* 飞书字段值可能是 string / number / 数组 / [{text}] / {name} */
function cellText(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return String(v);
  if (Array.isArray(v)) return v.map(cellText).join('');
  if (typeof v === 'object') {
    if (typeof v.text === 'string') return v.text;
    if (typeof v.name === 'string') return v.name;
    if (typeof v.value === 'string' || typeof v.value === 'number') return String(v.value);
    if (Array.isArray(v.value)) return cellText(v.value);
    return '';
  }
  return '';
}

function buildCompact(groups) {
  const names = [], subjects = [], classes = [], texts = [];
  const nameIdx = new Map(), subIdx = new Map(), clsIdx = new Map(), txtIdx = new Map();
  const idx = (arr, map, v) => {
    if (!map.has(v)) { map.set(v, arr.length); arr.push(v); }
    return map.get(v);
  };
  const rows = {};
  let records = 0;
  groups.forEach((g) => {
    const list = (rows[String(g.lesson)] = []);
    g.items.forEach((it) => {
      const f = (it && it.fields) || {};
      const name = cellText(f[F_NAME]).replace(/[（(][^）)]*[）)]/g, '').replace(/\s+/g, '').trim();
      if (!name) return;
      const cls = cellText(f[F_CLASS]).trim();
      const sub = cellText(f[F_SUBJECT]).trim();
      const text = cellText(f[F_TEXT]).replace(/\r\n/g, '\n').trim();
      list.push([idx(names, nameIdx, name), idx(subjects, subIdx, sub), idx(classes, clsIdx, cls), idx(texts, txtIdx, text)]);
      records++;
    });
  });
  return { data: { names, subjects, classes, texts, rows }, stats: { records, tables: groups.length } };
}

async function refresh() {
  const t0 = Date.now();
  const auth = await readAuth();
  if (!auth || !auth.access_token) {
    const e = new Error('还没有授权飞书，请先在「数据与授权」里扫码。');
    e.code = 'NO_AUTH';
    throw e;
  }
  const base = await readBase();
  if (!base || !base.appToken || !base.tables || !base.tables.length) {
    const e = new Error('还没有填写你的多维表格链接，请先在「数据与授权」里粘贴链接。');
    e.code = 'NO_BASE';
    throw e;
  }

  let token = await ensureFeishuToken();
  const groups = [];
  for (const t of base.tables) {
    let items;
    try {
      items = await fetchRecordsV1(token, base.appToken, t.tableId);
    } catch (e) {
      if (e.code === 'REAUTH') {
        token = await ensureFeishuToken(true);
        items = await fetchRecordsV1(token, base.appToken, t.tableId);
      } else {
        throw e;
      }
    }
    groups.push({ lesson: t.lesson, items: items });
    await sleep(100);
  }

  const built = buildCompact(groups);
  built.stats.ms = Date.now() - t0;
  built.stats.at = Date.now();
  built.stats.missing = base.missing || [];
  return { ok: true, data: built.data, stats: built.stats };
}

async function handleFeishu(msg) {
  const action = msg.action;
  if (action === 'status') return feishuStatus();
  if (action === 'start') return feishuStart();
  if (action === 'poll') return feishuPoll(msg.state);
  if (action === 'refresh') {
    await ensureFeishuToken(true);
    return { ok: true };
  }
  if (action === 'setBase') return feishuSetBase(msg.url);
  if (action === 'logout') return feishuLogout();
  return { ok: false, error: '未知操作：' + action };
}

/* ==================== 旧配置迁移 ==================== */
async function migrateStorage() {
  const done = await storeGet(K_MIGRATED);
  if (done) return;
  try {
    await new Promise((res) => {
      try { chrome.storage.local.remove(['jhpyAppId', 'jhpyAppSecret'], () => res(true)); }
      catch (e) { res(false); }
    });
  } catch (e) { /* 忽略 */ }
  await storeSet({ [K_MIGRATED]: Date.now() });
}

migrateStorage().catch(() => {});

chrome.runtime.onInstalled.addListener(() => {
  migrateStorage().catch(() => {});
});

/* ==================== 消息入口 ==================== */
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return;

  if (msg.type === 'JHPY_AUTH') {
    handleAuth(msg)
      .then(sendResponse)
      .catch((e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }

  if (msg.type === 'JHPY_FEISHU') {
    handleFeishu(msg)
      .then(sendResponse)
      .catch((e) => sendResponse({ ok: false, error: e.message, code: e.code || '' }));
    return true;
  }

  if (msg.type === 'JHPY_OPEN_URL') {
    const url = String(msg.url || '');
    if (!/^https?:\/\//.test(url)) { sendResponse({ ok: false, error: '无效链接' }); return true; }
    chrome.tabs.create({ url: url }, () => sendResponse({ ok: true }));
    return true;
  }

  if (msg.type === 'JHPY_UPDATE_CHECK') {
    try {
      if (chrome.runtime.requestUpdateCheck) {
        chrome.runtime.requestUpdateCheck((status) => sendResponse({ ok: true, status: status }));
      } else {
        sendResponse({ ok: false, error: '当前浏览器不支持自动检查更新' });
      }
    } catch (e) { sendResponse({ ok: false, error: e.message }); }
    return true;
  }

  if (msg.type !== 'JHPY_REFRESH') return;

  (async () => {
    if (msg.appId || msg.appSecret) {
      return {
        ok: false,
        code: 'upgrade_required',
        error: '扩展已更新，请刷新页面后重新扫码授权。',
      };
    }
    const chk = await checkStored();
    if (!chk.ok) throw new Error(chk.error || '请先登录后再同步数据。');
    if (!chk.allowed) throw new Error('当前账号没有使用权限，请联系管理员开通白名单。');
    return refresh();
  })()
    .then(sendResponse)
    .catch((e) => sendResponse({ ok: false, error: e.message, code: e.code || '' }));
  return true;
});
