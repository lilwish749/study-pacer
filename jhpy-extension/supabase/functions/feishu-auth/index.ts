/* 工作台 · 学情反馈助手 —— 飞书扫码授权服务（Supabase Edge Function）
 *
 * 部署：supabase functions deploy feishu-auth --no-verify-jwt
 * 环境变量：
 *   FEISHU_APP_ID       飞书自建应用 App ID（cli_xxx）
 *   FEISHU_APP_SECRET   飞书自建应用 App Secret（保密，只放服务端）
 *   FEISHU_REDIRECT_URI 回调地址，必须与飞书开放平台登记的一致
 *   FEISHU_SCOPE        可选，默认 bitable:app:readonly offline_access
 *   STATE_TTL_SECONDS   可选，默认 600
 */
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};

const FEISHU_TOKEN_URL = 'https://open.feishu.cn/open-apis/authen/v2/oauth/token';
const FEISHU_AUTHORIZE_URL = 'https://accounts.feishu.cn/open-apis/authen/v1/authorize';

const APP_ID = Deno.env.get('FEISHU_APP_ID') || '';
const APP_SECRET = Deno.env.get('FEISHU_APP_SECRET') || '';
const REDIRECT_URI = Deno.env.get('FEISHU_REDIRECT_URI') || '';
const SCOPE = Deno.env.get('FEISHU_SCOPE') || 'bitable:app:readonly offline_access';
const STATE_TTL = Number(Deno.env.get('STATE_TTL_SECONDS') || '600');

const SB_URL = Deno.env.get('SUPABASE_URL') || '';
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY') || '';

let _admin: any = null;
function adminClient() {
  if (!_admin) {
    const key = SERVICE_KEY || Deno.env.get('SUPABASE_SECRET_KEY') || Deno.env.get('SUPABASE_SERVICE_KEY') || '';
    if (!SB_URL || !key) {
      throw new Error('缺少服务端环境变量：SUPABASE_URL 或 SUPABASE_SERVICE_ROLE_KEY 未注入');
    }
    _admin = createClient(SB_URL, key, { auth: { persistSession: false } });
  }
  return _admin;
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

function page(title: string, text: string, ok: boolean) {
  const color = ok ? '#1f7a4d' : '#c0392b';
  const icon = ok ? '&#9989;' : '&#9888;&#65039;';
  const body = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title></head>
<body style="margin:0;font-family:-apple-system,'Microsoft YaHei',sans-serif;background:#f4f6f9">
<div style="max-width:420px;margin:64px auto;padding:28px 24px;background:#fff;border-radius:12px;box-shadow:0 8px 28px rgba(0,0,0,.08);text-align:center">
<div style="font-size:40px;line-height:1">${icon}</div>
<h2 style="margin:12px 0 8px;font-size:20px;color:#303133">${title}</h2>
<p style="margin:0;font-size:14px;line-height:1.7;color:${color};word-break:break-all">${text}</p>
<p style="margin:18px 0 0;font-size:12px;color:#909399">可以关闭此页面，回到浏览器扩展继续操作。</p>
</div></body></html>`;
  return new Response(body, {
    status: 200,
    headers: { ...CORS, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

function newState() {
  const b = new Uint8Array(18);
  crypto.getRandomValues(b);
  let s = '';
  b.forEach((x) => { s += String.fromCharCode(x); });
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function authorizeUrl(state: string) {
  const q = new URLSearchParams({
    client_id: APP_ID,
    redirect_uri: REDIRECT_URI,
    state,
    scope: SCOPE,
  });
  return `${FEISHU_AUTHORIZE_URL}?${q.toString()}`;
}

async function feishuToken(payload: Record<string, unknown>) {
  const res = await fetch(FEISHU_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify(payload),
  });
  const body = await res.json().catch(() => null);
  return { status: res.status, body };
}

async function requireUser(req: Request) {
  const h = req.headers.get('Authorization') || '';
  const token = h.replace(/^Bearer\s+/i, '').trim();
  if (!token) return null;
  const client = createClient(SB_URL, ANON_KEY, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false },
  });
  const { data, error } = await client.auth.getUser(token);
  if (error || !data || !data.user) return null;
  return data.user;
}

async function isAllowed(userId: string) {
  const { data, error } = await adminClient()
    .from('jhpy_users')
    .select('is_allowed')
    .eq('user_id', userId)
    .maybeSingle();
  if (error) return false;
  return !!(data && data.is_allowed === true);
}

async function handleStart(req: Request) {
  if (!APP_ID || !APP_SECRET || !REDIRECT_URI) {
    return json({ ok: false, code: 'server_misconfigured', error: '服务端未配置飞书应用参数，请联系管理员。' }, 500);
  }
  const user = await requireUser(req);
  if (!user) return json({ ok: false, code: 'unauthorized', error: '登录已失效，请重新登录。' }, 401);
  if (!(await isAllowed(user.id))) {
    return json({ ok: false, code: 'not_allowed', error: '当前账号没有使用权限，请联系管理员开通白名单。' }, 403);
  }

  const hourAgo = new Date(Date.now() - 3600 * 1000).toISOString();
  const { count } = await adminClient()
    .from('jhpy_feishu_auth')
    .select('state', { count: 'exact', head: true })
    .eq('user_id', user.id)
    .gte('created_at', hourAgo);
  if ((count || 0) >= 10) {
    return json({ ok: false, code: 'rate_limited', error: '操作太频繁，请过一会儿再试。' }, 429);
  }

  const state = newState();
  const stateExpires = new Date(Date.now() + STATE_TTL * 1000).toISOString();
  const { error } = await adminClient().from('jhpy_feishu_auth').insert({
    state,
    user_id: user.id,
    status: 'pending',
    state_expires_at: stateExpires,
  });
  if (error) {
    return json({ ok: false, code: 'db_error', error: '服务端保存授权状态失败，请稍后重试。' }, 500);
  }

  // 顺带清理一天前的过期记录（无 pg_cron 时的兜底）
  await adminClient()
    .from('jhpy_feishu_auth')
    .delete()
    .lt('state_expires_at', new Date(Date.now() - 24 * 3600 * 1000).toISOString())
    .neq('status', 'ready');

  return json({ ok: true, state, authorize_url: authorizeUrl(state), expires_in: STATE_TTL });
}

async function handleRefresh(req: Request, body: Record<string, unknown>) {
  if (!APP_ID || !APP_SECRET) {
    return json({ ok: false, code: 'server_misconfigured', error: '服务端未配置飞书应用参数，请联系管理员。' }, 500);
  }
  const user = await requireUser(req);
  if (!user) return json({ ok: false, code: 'unauthorized', error: '登录已失效，请重新登录。' }, 401);
  if (!(await isAllowed(user.id))) {
    return json({ ok: false, code: 'not_allowed', error: '当前账号没有使用权限。' }, 403);
  }

  const state = String(body.state || '');
  if (!state) return json({ ok: false, code: 'state_invalid', error: '授权记录不存在，请重新扫码。' }, 404);

  const { data: row, error } = await adminClient()
    .from('jhpy_feishu_auth')
    .select('state,user_id,status,refresh_token')
    .eq('state', state)
    .eq('user_id', user.id)
    .maybeSingle();
  if (error || !row) {
    return json({ ok: false, code: 'state_invalid', error: '授权记录不存在，请重新扫码。' }, 404);
  }
  if (!row.refresh_token) {
    return json({ ok: false, code: 'reauth_required', error: '飞书授权已失效，请重新扫码。' }, 409);
  }

  const r = await feishuToken({
    grant_type: 'refresh_token',
    client_id: APP_ID,
    client_secret: APP_SECRET,
    refresh_token: row.refresh_token,
  });
  const b = (r.body || {}) as Record<string, unknown>;
  if (!b.access_token) {
    await adminClient()
      .from('jhpy_feishu_auth')
      .update({ status: 'error', error: 'refresh failed', updated_at: new Date().toISOString() })
      .eq('state', state);
    return json({ ok: false, code: 'reauth_required', error: '飞书授权已失效，请重新扫码。' }, 409);
  }

  const expiresAt = new Date(Date.now() + (Number(b.expires_in) || 7200) * 1000 - 60 * 1000).toISOString();
  await adminClient()
    .from('jhpy_feishu_auth')
    .update({
      access_token: b.access_token,
      refresh_token: b.refresh_token || row.refresh_token,
      expires_at: expiresAt,
      scope: String(b.scope || ''),
      status: 'ready',
      error: '',
      updated_at: new Date().toISOString(),
    })
    .eq('state', state);

  return json({ ok: true, access_token: b.access_token, expires_at: expiresAt, scope: String(b.scope || '') });
}

async function handleRevoke(req: Request, body: Record<string, unknown>) {
  const user = await requireUser(req);
  if (!user) return json({ ok: false, code: 'unauthorized', error: '登录已失效，请重新登录。' }, 401);
  const state = String(body.state || '');
  if (state) {
    await adminClient()
      .from('jhpy_feishu_auth')
      .update({
        status: 'revoked',
        access_token: null,
        refresh_token: null,
        updated_at: new Date().toISOString(),
      })
      .eq('state', state)
      .eq('user_id', user.id);
  }
  return json({ ok: true });
}

async function handleCallback(url: URL) {
  const state = url.searchParams.get('state') || '';
  const code = url.searchParams.get('code') || '';
  const err = url.searchParams.get('error') || '';
  if (!state) {
    return page('授权链接无效', '缺少 state 参数，请回到扩展重新生成二维码。', false);
  }

  const { data: row } = await adminClient()
    .from('jhpy_feishu_auth')
    .select('state,status,state_expires_at')
    .eq('state', state)
    .maybeSingle();

  if (!row) {
    return page('授权链接已失效', '没有找到这次授权记录，请回到扩展重新生成二维码。', false);
  }
  if (row.status === 'ready') {
    return page('已完成授权', '这次授权之前已经成功了，可以回到扩展继续操作。', true);
  }
  if (row.state_expires_at && Date.parse(row.state_expires_at) < Date.now()) {
    return page('授权链接已失效', '二维码超过 10 分钟未使用，请回到扩展重新生成。', false);
  }
  if (err) {
    await adminClient()
      .from('jhpy_feishu_auth')
      .update({ status: 'error', error: '用户拒绝了授权', updated_at: new Date().toISOString() })
      .eq('state', state);
    return page('已取消授权', '你在飞书里点了拒绝。如需使用，请回到扩展重新扫码并选择同意。', false);
  }
  if (!code) {
    return page('授权失败', '没有拿到授权码，请回到扩展重新生成二维码。', false);
  }

  const r = await feishuToken({
    grant_type: 'authorization_code',
    client_id: APP_ID,
    client_secret: APP_SECRET,
    code,
    redirect_uri: REDIRECT_URI,
  });
  const b = (r.body || {}) as Record<string, unknown>;
  if (!b.access_token) {
    const msg = String(b.msg || b.error_description || ('飞书返回 code=' + (b.code ?? r.status)));
    await adminClient()
      .from('jhpy_feishu_auth')
      .update({ status: 'error', error: msg.slice(0, 200), updated_at: new Date().toISOString() })
      .eq('state', state);
    return page('授权失败', '飞书没有返回有效凭证：' + msg + '。请回到扩展重试。', false);
  }

  const expiresAt = new Date(Date.now() + (Number(b.expires_in) || 7200) * 1000 - 60 * 1000).toISOString();
  await adminClient()
    .from('jhpy_feishu_auth')
    .update({
      status: 'ready',
      access_token: b.access_token,
      refresh_token: b.refresh_token || '',
      expires_at: expiresAt,
      scope: String(b.scope || ''),
      error: '',
      updated_at: new Date().toISOString(),
    })
    .eq('state', state);

  return page('授权成功', '已经拿到你多维表格的只读权限，可以回到扩展继续操作。', true);
}

Deno.serve(async (req) => {
  try {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

  const url = new URL(req.url);

  if (req.method === 'GET') {
    if (url.searchParams.has('code') || url.searchParams.has('error') || url.searchParams.has('state')) {
      return await handleCallback(url);
    }
    return page('服务运行中', '这是飞书授权回调服务，请从浏览器扩展发起授权。', true);
  }

  if (req.method === 'POST') {
    let body: Record<string, unknown> = {};
    try { body = await req.json(); } catch (_e) { body = {}; }
    const action = String(body.action || '');
    if (action === 'start') return await handleStart(req);
    if (action === 'refresh') return await handleRefresh(req, body);
    if (action === 'revoke') return await handleRevoke(req, body);
    return json({ ok: false, code: 'bad_action', error: '未知操作：' + action }, 400);
  }

  return json({ ok: false, code: 'method_not_allowed', error: '不支持的请求方式' }, 405);
  } catch (e) {
    return json({ ok: false, code: 'server_error', error: String((e as Error)?.message || e) }, 500);
  }
});
