/* 金桥工作台 · 学情反馈助手 —— 后台服务
 * 1) Supabase 登录：账号会话只保存在扩展后台，内容脚本拿不到登录凭证。
 * 2) 飞书多维表格同步：只有登录且通过白名单校验后才允许拉取数据。
 */
importScripts('supabase-config.js');

const FEISHU = 'https://open.feishu.cn/open-apis';
const BASE_TOKEN = 'OoX8b3RIDaT0TysWlo9cMzKIn1b';
const TABLES = [
  [1, 'tblTSiXRmYuE42p4'],
  [2, 'tbl7JxkCZf2sHUxM'],
  [3, 'tblDCfDzCLJnOJ8P'],
  [4, 'tblPVcUiBKTTueqb'],
  [5, 'tblmElLsiWbXi28d'],
  [6, 'tbl2WsYDM01CaWAV'],
  [7, 'tblZvZIkwKgSHwTD'],
  [8, 'tblZz1mMJAgcjQ1h'],
  [9, 'tblJ8l0qTfh4eE9e'],
  [10, 'tbl2DExTOPIui3cq'],
  [11, 'tblAfhZmHvak3TKm'],
  [12, 'tbljn0eCbx19OgDK'],
];

const F_NAME = '学生姓名';
const F_CLASS = '班级名称';
const F_SUBJECT = '科目';
const F_TEXT = '课堂表现记录（誊抄在学情报告）';

/* ==================== Supabase 登录 ==================== */
const SB = (self.JHPY_SUPABASE || {});
const SB_URL = String(SB.url || '').replace(/\/+$/, '');
const SB_KEY = String(SB.anonKey || '');
const SESSION_KEY = 'jhpySession';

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
  if (/relation .* does not exist|does not exist/i.test(msg)) return '数据库缺少 jhpy_users 表，请先执行建表 SQL。';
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

async function checkStored() {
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
  return { ok: true, allowed: a.allowed, user: { id: u.user.id, email: u.user.email || '' } };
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

/* ==================== 飞书多维表格 ==================== */
async function getToken(appId, appSecret) {
  const res = await fetch(FEISHU + '/auth/v3/tenant_access_token/internal', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
  });
  const j = await res.json().catch(() => null);
  if (!j) throw new Error('飞书接口无响应（HTTP ' + res.status + '）');
  if (j.code !== 0) {
    if (j.code === 10003 || j.code === 10014) throw new Error('App ID 或 App Secret 不正确（' + (j.msg || j.code) + '）');
    throw new Error('获取 tenant_access_token 失败：' + j.code + ' ' + (j.msg || ''));
  }
  return j.tenant_access_token;
}

function friendly(code, msg) {
  const m = String(msg || '');
  if (code === 99991672 || /app_scope_not_applied/.test(m)) {
    const scopes = (m.match(/\[([^\]]+)\]/) || [])[1];
    return '应用缺少接口权限' + (scopes ? '（' + scopes + '）' : '') + '。请到飞书开放平台开通并发布版本后再试。';
  }
  if (code === 99991663 || /invalid access token/i.test(m)) return '应用凭证无效，请检查 App ID / App Secret。';
  if (code === 91403 || /permission|forbidden|denied/i.test(m)) {
    return '应用无权访问这张多维表格，请把应用添加为该 Base 的文档应用（建议可管理权限）。';
  }
  if (/not found/i.test(m) || code === 1254005 || code === 1254004) return '找不到这张多维表格，请确认 Base 是否被删除或权限是否被移除。';
  return '读表失败：' + code + ' ' + (msg || '');
}

/* 新版 base/v3 接口：返回 data.fields（列名）+ data.data（二维数组），用 offset 翻页 */
async function fetchTableRecords(token, tableId) {
  const items = [];
  let offset = 0;
  for (let page = 0; page < 60; page++) {
    const url = FEISHU + '/base/v3/bases/' + encodeURIComponent(BASE_TOKEN) +
      '/tables/' + encodeURIComponent(tableId) + '/records?limit=500&offset=' + offset;
    const res = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
    const j = await res.json().catch(() => null);
    if (!j) throw new Error('飞书接口无响应（HTTP ' + res.status + '）');
    if (j.code !== 0) throw new Error(friendly(j.code, j.msg));
    const d = j.data || {};
    const cols = d.fields || [];
    const rows = d.data || [];
    rows.forEach((row) => {
      const fields = {};
      for (let i = 0; i < cols.length; i++) fields[cols[i]] = row[i];
      items.push({ fields: fields });
    });
    if (!d.has_more || rows.length === 0) break;
    offset += rows.length;
  }
  return items;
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

async function refresh(appId, appSecret) {
  const t0 = Date.now();
  const token = await getToken(appId, appSecret);
  const groups = [];
  for (const pair of TABLES) {
    const items = await fetchTableRecords(token, pair[1]);
    groups.push({ lesson: pair[0], items });
  }
  const built = buildCompact(groups);
  built.stats.ms = Date.now() - t0;
  built.stats.at = Date.now();
  return { ok: true, data: built.data, stats: built.stats };
}

/* ==================== 消息入口 ==================== */
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return;
  if (msg.type === 'JHPY_AUTH') {
    handleAuth(msg)
      .then(sendResponse)
      .catch((e) => sendResponse({ ok: false, error: e.message }));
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
    const chk = await checkStored();
    if (!chk.ok) throw new Error(chk.error || '请先登录后再同步数据。');
    if (!chk.allowed) throw new Error('当前账号没有使用权限，请联系管理员开通白名单。');
    return refresh(msg.appId, msg.appSecret);
  })()
    .then(sendResponse)
    .catch((e) => sendResponse({ ok: false, error: e.message }));
  return true;
});
