const serverInfo = { name: 'mini-mcp', version: '1.0.0' };
const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const clientMethods = ['none', 'client_secret_post', 'client_secret_basic'];
const callbackHosts = new Set(['', '-sandbox', '-test'].map(suffix =>
  `oauth-redirect${suffix}.${['googleusercontent', 'com'].join('.')}`));
const codeLifetime = 5 * 60_000;
const pinWindow = 15 * 60_000;
const tokenLifetime = 30 * 24 * 60 * 60;
const toolTimeout = 60_000;
const bodyLimit = 128 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const string = { type: 'string' };
const boolean = { type: 'boolean' };
const choice = (values, description) => ({ type: 'string', enum: values, description });
const integer = (maximum, minimum = 1) => ({ type: 'integer', minimum, ...(maximum ? { maximum } : {}) });
const tool = (name, description, properties, required = []) => ({
  name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
});
export const TOOLS = [
  tool('repo_list', '查看允许的项目或目录树', { project: string, path: string, depth: integer(4, 0) }),
  tool('file_read', '按行读取项目文本', { project: string, path: string, offset: integer(), limit: integer(1000) }, ['project', 'path']),
  tool('code_search', '按正则检索项目文本', { project: string, pattern: string, path: string, glob: string, ignore_case: boolean }, ['project', 'pattern']),
  tool('git_inspect', '读取 Git 状态、提交和真实差异', {
    project: string, path: string, include_diff: boolean, max_diff_chars: integer(60_000), log_n: integer(20, 0),
  }, ['project']),
  tool('coder_start', '用户确认方案后启动异步代码任务', {
    project: string, task: string, engine: string, resume_id: string,
    model: { type: 'string', description: 'Codex 模型 ID，例如 gpt-6.2-sol；省略时由 Codex 选择。' },
    reasoning_effort: choice(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'], 'Codex 推理档位，默认 high。'),
    service_tier: choice(['standard', 'fast', 'ultrafast'], 'Codex 请求的速度档位，默认 ultrafast；可用档位由模型和账号决定。'),
  }, ['project', 'task']),
  tool('coder_check', '查询执行状态、脱敏日志和实际改动', { job_id: string, tail_lines: integer(200, 0), include_diff: boolean }, ['job_id']),
  tool('coder_stop', '停止正在执行的代码任务', { job_id: string }, ['job_id']),
];

const instructions = [
  '先调用 repo_list 查可用项目。优先用 code_search 定位，再用 file_read 分段读所需行，严禁整本翻阅大文件。',
  '调用 repo_list 或 git_inspect 后，利用 recent_jobs 承接项目进度，优先查看 map_file 提示。调研和策划阶段只读，与用户确认方案后才调用 coder_start。',
  '派单给 coder_start 前写清具体目标文件和验证命令。返工优先复用 recent_jobs 或 coder_check 中同一项目的 resume_id。',
  '用户指定 Codex 模型、推理或速度时，将其填入 coder_start 的 model、reasoning_effort 或 service_tier，不要只写进 task。推理和速度未指定时分别默认 high 和 ultrafast。',
  '若用户本轮上传了视频、音频或大量截图，先总结纯文本要点并提醒用户新开纯文本对话，再在新对话中改代码。',
  '拿到 job_id 后必须立刻回复用户 job_id 并结束当前回合，严禁在同一轮调用 coder_check 或连续轮询。',
  '等待用户告知任务已完成后，再调用一次 coder_check。即使返回 running，也应答复用户并结束回合，不自动重试。',
  '按真实测试结果和 Git diff 审核。需要完整差异时，按文件路径调用 git_inspect。',
  '关于项目工具回传过多的提醒，只在收到 context_hint 时，在该轮答复末尾转述一次。',
].join(' ');
const empty = (status, headers) => new Response(null, { status, headers });
const json = (data, status = 200, headers) => Response.json(data, { status, headers });
const oauthHeaders = { 'cache-control': 'no-store', pragma: 'no-cache' };
const oauthError = (error, status = 400, headers = {}) => json({ error }, status, { ...oauthHeaders, ...headers });
const escape = value => value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function unbase64url(text) {
  return Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), char => char.charCodeAt(0));
}

function hash(value) {
  return crypto.subtle.digest('SHA-256', encoder.encode(value));
}

function hex(bytes) {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

async function equal(left, right) {
  const [a, b] = await Promise.all([hash(left), hash(right)]);
  if (typeof crypto.subtle.timingSafeEqual === 'function') return crypto.subtle.timingSafeEqual(a, b);
  // Node 的纯内存测试没有 Worker 的扩展 API。
  const second = new Uint8Array(b);
  return new Uint8Array(a).reduce((difference, byte, index) => difference | (byte ^ second[index]), 0) === 0;
}

async function mac(secret, kind, message) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return base64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(`${kind}.${message}`))));
}

async function sign(env, kind, value) {
  const data = base64url(encoder.encode(JSON.stringify(value)));
  return `${data}.${await mac(env.DEFAULT_DEVICE_TOKEN, kind, data)}`;
}

async function verify(env, kind, token) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{1,12000}\.[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const [data, signature] = token.split('.');
  if (!await equal(signature, await mac(env.DEFAULT_DEVICE_TOKEN, kind, data))) return null;
  try {
    return JSON.parse(decoder.decode(unbase64url(data)));
  } catch {
    return null;
  }
}

function metadata(origin, resource) {
  return {
    resource, authorization_servers: [origin], scopes_supported: ['mcp'],
    bearer_methods_supported: ['header'],
  };
}

function oauthMetadata(origin) {
  return {
    issuer: origin,
    authorization_endpoint: origin + '/authorize',
    token_endpoint: origin + '/token',
    registration_endpoint: origin + '/register',
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: clientMethods,
    scopes_supported: ['mcp'],
  };
}

function allowedCallback(value) {
  if (typeof value !== 'string' || value.length > 512 || !value.startsWith('https://') || value.includes('#')
      || /[\s\\]/.test(value)) return false;
  try {
    const url = new URL(value);
    const authority = value.split('/')[2];
    const rawPath = value.slice(8 + authority.length).split('?')[0];
    const hostOnly = authority.toLowerCase().replace(/:443$/, '');
    return url.protocol === 'https:' && !url.username && !url.password && !url.port
      && callbackHosts.has(hostOnly) && rawPath === url.pathname
      && /^\/(a|r)\/[a-zA-Z0-9._~/-]+$/.test(url.pathname);
  } catch {
    return false;
  }
}

async function bodyText(request) {
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > bodyLimit) throw new Error('请求正文过长');
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return decoder.decode(bytes);
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

async function form(request) {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/x-www-form-urlencoded') {
    throw new Error('需要 URL 编码表单');
  }
  return new URLSearchParams(await bodyText(request));
}

function uniqueParameters(params) {
  return new Set(params.keys()).size === params.size;
}

async function register(request, env, resource) {
  let body;
  try {
    body = JSON.parse(await bodyText(request));
  } catch {
    return oauthError('invalid_client_metadata');
  }
  const redirects = body?.redirect_uris;
  if (!Array.isArray(redirects) || !redirects.length || redirects.length > 8 || !redirects.every(allowedCallback)) {
    return oauthError('invalid_redirect_uri');
  }
  const method = body.token_endpoint_auth_method === undefined ? 'client_secret_basic' : body.token_endpoint_auth_method;
  if (!clientMethods.includes(method)) return oauthError('invalid_client_metadata');
  const clientId = await sign(env, 'client', { redirects, method, resource, nonce: crypto.randomUUID() });
  return json({
    client_id: clientId,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    ...(method !== 'none' ? { client_secret: await mac(env.DEFAULT_DEVICE_TOKEN, 'client-secret', clientId), client_secret_expires_at: 0 } : {}),
    redirect_uris: redirects,
    token_endpoint_auth_method: method,
    grant_types: ['authorization_code'],
    response_types: ['code'],
  }, 201, oauthHeaders);
}

function html(body, complete = false, status = 200) {
  const policy = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'";
  return new Response(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>mini-mcp 授权</title>${complete ? body.head : ''}</head><body>${complete ? body.page : body}</body></html>`, {
    status,
    headers: {
      ...oauthHeaders,
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': complete ? policy : `${policy}; form-action 'self'`,
      'referrer-policy': complete ? 'no-referrer' : 'strict-origin',
      'x-content-type-options': 'nosniff',
    },
  });
}

function authorizePage(params, wrong = false) {
  const fields = ['client_id', 'response_type', 'redirect_uri', 'state', 'resource', 'code_challenge', 'code_challenge_method', 'scope'];
  const hidden = fields.filter(name => params.has(name)).map(name =>
    `<input type="hidden" name="${name}" value="${escape(params.get(name))}">`).join('');
  return html(`<h1>授权 mini-mcp</h1>${wrong ? '<p>口令不正确。</p>' : ''}<form method="post" action="/authorize">${hidden}<label>授权口令 <input type="password" name="pin" required maxlength="512"></label><button type="submit">授权</button></form>`, false, wrong ? 403 : 200);
}

const stub = (env, name) => env.DEVICE_HUB.get(env.DEVICE_HUB.idFromName(name));

const hubPost = (env, name, route, value) => stub(env, name).fetch(new Request(`https://device-hub.invalid/${route}`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value),
}));

async function authorize(request, env, url, resource) {
  const posting = request.method === 'POST';
  if (posting && request.headers.get('origin') !== url.origin) return empty(403, oauthHeaders);
  let params;
  try {
    params = posting ? await form(request) : url.searchParams;
  } catch {
    return oauthError('invalid_request');
  }
  const clientId = params.get('client_id');
  const client = await verify(env, 'client', clientId);
  const redirect = params.get('redirect_uri');
  const state = params.get('state') ?? '';
  const challenge = params.get('code_challenge') ?? '';
  if (!uniqueParameters(params) || !client || client.resource !== resource || !client.redirects.includes(redirect)
      || params.get('response_type') !== 'code' || state.length > 4096
      || params.get('resource') && params.get('resource') !== resource
      || params.get('scope') && params.get('scope') !== 'mcp'
      || params.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
    return oauthError('invalid_request');
  }
  if (!posting) return authorizePage(params);
  const pin = params.get('pin') ?? '';
  const valid = pin.length <= 512 && await equal(pin, env.OAUTH_PIN);
  const attempt = await hubPost(env, 'oauth-pin-rl', 'pin', { valid });
  if (attempt.status === 429) return html('<h1>尝试次数过多，请稍后重试。</h1>', false, 429);
  if (attempt.status === 403) return authorizePage(params, true);
  if (!attempt.ok) return oauthError('server_error', 500);

  const code = hex(crypto.getRandomValues(new Uint8Array(32)));
  const digest = hex(new Uint8Array(await hash(code)));
  const reply = await hubPost(env, 'oauth-codes', 'issue', { digest, clientId, redirect, challenge, resource });
  if (!reply.ok) return oauthError('server_error', 500);
  const callback = new URL(redirect);
  callback.searchParams.set('code', code);
  if (params.has('state')) callback.searchParams.set('state', state);
  const next = escape(callback.href);
  return html({ head: `<meta http-equiv="refresh" content="0;url=${next}">`, page: `<p>授权完成。<a href="${next}">继续返回</a></p>` }, true);
}

function clientCredentials(request, params) {
  const header = request.headers.get('authorization');
  if (header !== null) {
    const basic = /^Basic ([A-Za-z0-9+/]+=*)$/i.exec(header);
    if (!basic || params.has('client_secret')) return null;
    try {
      const decoded = atob(basic[1]);
      const separator = decoded.indexOf(':');
      if (separator < 1) return null;
      const id = decodeURIComponent(decoded.slice(0, separator).replaceAll('+', ' '));
      const secret = decodeURIComponent(decoded.slice(separator + 1).replaceAll('+', ' '));
      if (params.has('client_id') && params.get('client_id') !== id) return null;
      return { id, secret, method: 'client_secret_basic' };
    } catch {
      return null;
    }
  }
  return { id: params.get('client_id'), secret: params.get('client_secret'), method: params.has('client_secret') ? 'client_secret_post' : 'none' };
}

async function token(request, env, resource) {
  let params;
  try {
    params = await form(request);
  } catch {
    return oauthError('invalid_request');
  }
  if (!uniqueParameters(params)) return oauthError('invalid_request');
  if (params.get('grant_type') !== 'authorization_code') return oauthError('unsupported_grant_type');
  const credentials = clientCredentials(request, params);
  const client = await verify(env, 'client', credentials?.id);
  if (!client || client.resource !== resource || client.method !== credentials.method
      || credentials.method !== 'none' && !await equal(credentials.secret, await mac(env.DEFAULT_DEVICE_TOKEN, 'client-secret', credentials.id))) {
    return oauthError('invalid_client', 401, credentials?.method === 'client_secret_basic' ? { 'www-authenticate': 'Basic' } : {});
  }
  const code = params.get('code') ?? '';
  const verifier = params.get('code_verifier') ?? '';
  const redirect = params.get('redirect_uri');
  if (!/^[a-f0-9]{64}$/.test(code) || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)
      || !client.redirects.includes(redirect) || params.has('resource') && params.get('resource') !== resource) {
    return oauthError('invalid_grant');
  }
  const [digest, challenge] = await Promise.all([hash(code), hash(verifier)]);
  const reply = await hubPost(env, 'oauth-codes', 'redeem', {
    digest: hex(new Uint8Array(digest)), clientId: credentials.id, redirect,
    challenge: base64url(new Uint8Array(challenge)), resource,
  });
  if (!reply.ok) return oauthError(reply.status === 400 ? 'invalid_grant' : 'server_error', reply.status === 400 ? 400 : 500);

  const accessToken = await sign(env, 'access', {
    resource, exp: Math.floor(Date.now() / 1000) + tokenLifetime, jti: crypto.randomUUID(),
  });
  return json({ access_token: accessToken, token_type: 'Bearer', expires_in: tokenLifetime, scope: 'mcp' }, 200, oauthHeaders);
}

const cors = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, HEAD, POST, DELETE, OPTIONS',
  'access-control-allow-headers': 'Authorization, Content-Type, MCP-Protocol-Version, MCP-Session-Id, Last-Event-ID',
  'access-control-expose-headers': 'WWW-Authenticate, MCP-Protocol-Version',
};
const sseHeaders = { ...cors, 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform' };
const rpcResponse = (id, result) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
const sse = (response, status = 200) => new Response(`event: message\ndata: ${JSON.stringify(response)}\n\n`, { status, headers: sseHeaders });

function keepalive() {
  let timer;
  return new Response(new ReadableStream({
    start(controller) {
      const event = encoder.encode(': keepalive\n\n');
      controller.enqueue(event);
      timer = setInterval(() => {
        if (controller.desiredSize > 0) controller.enqueue(event);
      }, 20_000);
    },
    cancel() {
      clearInterval(timer);
    },
  }), { headers: sseHeaders });
}

async function mcpAuthorized(request, env, resource) {
  const match = /^Bearer ([^\s]+)$/i.exec(request.headers.get('authorization') ?? '');
  if (!match) return false;
  if (await equal(match[1], env.DEFAULT_DEVICE_TOKEN)) return true;
  const access = await verify(env, 'access', match[1]);
  return access?.resource === resource && access.exp > Math.floor(Date.now() / 1000);
}

function validToolArguments(schema, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false;
  return schema.required.every(name => Object.hasOwn(args, name)) && Object.entries(args).every(([name, value]) => {
    if (!Object.hasOwn(schema.properties, name)) return false;
    if (value === null) return !schema.required.includes(name);
    const constraint = schema.properties[name];
    if (constraint.enum && !constraint.enum.includes(value)) return false;
    if (constraint.type !== 'integer') return typeof value === constraint.type;
    return Number.isSafeInteger(value) && value >= constraint.minimum
      && (constraint.maximum === undefined || value <= constraint.maximum);
  });
}

function toolOutput(value, failed = false) {
  return { content: [{ type: 'text', text: failed ? value : JSON.stringify(value) }], ...(failed ? { isError: true } : {}) };
}

async function mcp(request, env, resource, metadataUrl) {
  const { method } = request;
  if (method === 'HEAD') return empty(200, cors);
  if (method === 'OPTIONS') return empty(204, cors);
  if (!await mcpAuthorized(request, env, resource)) {
    return empty(401, { ...cors, 'www-authenticate': `Bearer resource_metadata="${metadataUrl}", scope="mcp"` });
  }
  if (method === 'DELETE') return empty(204, cors);
  if (method === 'GET') return keepalive();
  if (method !== 'POST') return empty(405, { ...cors, allow: 'GET, HEAD, POST, DELETE, OPTIONS' });
  let input;
  try {
    input = JSON.parse(await bodyText(request));
  } catch {
    return sse(rpcError(null, -32700, '无效 JSON'), 400);
  }
  const id = input?.id;
  if (input?.jsonrpc !== '2.0' || typeof input.method !== 'string'
      || id !== undefined && typeof id !== 'string' && typeof id !== 'number' && id !== null) {
    return sse(rpcError(null, -32600, '无效 JSON-RPC 请求'), 400);
  }
  if (id === undefined) return empty(202, cors);
  if (input.method === 'initialize') {
    const requested = input.params?.protocolVersion;
    const protocolVersion = versions.includes(requested) ? requested : versions[0];
    return sse(rpcResponse(id, { protocolVersion, capabilities: { tools: {} }, serverInfo, instructions }));
  }
  if (input.method === 'ping') return sse(rpcResponse(id, {}));
  if (input.method === 'tools/list') return sse(rpcResponse(id, { tools: TOOLS }));
  if (input.method !== 'tools/call') return sse(rpcError(id, -32601, '方法不存在'));
  const definition = TOOLS.find(item => item.name === input.params?.name);
  const args = input.params?.arguments === undefined ? {} : input.params.arguments;
  if (!definition || !validToolArguments(definition.inputSchema, args)) return sse(rpcError(id, -32602, '未知工具或无效参数'));
  try {
    const supplied = Object.fromEntries(Object.entries(args).filter(([, value]) => value !== null));
    const reply = await hubPost(env, `device:${env.DEFAULT_DEVICE_ID}`, 'tool', { tool: definition.name, args: supplied });
    const output = await reply.json();
    const errorMessage = typeof output?.error === 'string' ? output.error : '本机 Agent 暂不可用';
    return sse(rpcResponse(id, Object.hasOwn(output, 'result') ? toolOutput(output.result) : toolOutput(errorMessage, true)));
  } catch {
    return sse(rpcResponse(id, toolOutput('本机 Agent 暂不可用', true)));
  }
}

function validConfig(env) {
  return typeof env.DEFAULT_DEVICE_ID === 'string' && /^[a-zA-Z0-9_-]{8,64}$/.test(env.DEFAULT_DEVICE_ID)
    && typeof env.DEFAULT_DEVICE_TOKEN === 'string' && env.DEFAULT_DEVICE_TOKEN.length >= 16
    && typeof env.AGENT_KEY === 'string' && env.AGENT_KEY.length >= 16
    && typeof env.OAUTH_PIN === 'string' && env.OAUTH_PIN.length > 0 && env.OAUTH_PIN.length <= 512
    && Boolean(env.DEVICE_HUB);
}

async function route(request, env) {
  const url = new URL(request.url);
  const { pathname, origin } = url;
  const { method } = request;
  if (pathname === '/health' && method === 'GET') return json({ ok: true, ...serverInfo });
  const devicePath = `/u/${env.DEFAULT_DEVICE_ID}`;
  const matchedDevice = pathname === devicePath + '/agent' || pathname === devicePath + '/mcp';
  const metadataPath = '/.well-known/oauth-protected-resource';
  const matchedMetadata = pathname === metadataPath || pathname === metadataPath + devicePath + '/mcp';
  const matchedOAuthMetadata = pathname === '/.well-known/oauth-authorization-server' || pathname === '/.well-known/openid-configuration';
  const matchedOAuth = ['/register', '/token', '/authorize'].includes(pathname);
  if (!matchedDevice && !matchedMetadata && !matchedOAuth && !matchedOAuthMetadata) return empty(404);
  if (url.protocol !== 'https:') return empty(400);
  if (!validConfig(env)) return empty(503);
  const resource = origin + devicePath + '/mcp';
  if (matchedMetadata) return method === 'GET' ? json(metadata(origin, resource), 200, cors) : empty(405);
  if (matchedOAuthMetadata) return method === 'GET' ? json(oauthMetadata(origin), 200, cors) : empty(405);
  if (pathname === '/register') return method === 'POST' ? register(request, env, resource) : empty(405);
  if (pathname === '/authorize') {
    return method === 'GET' || method === 'POST' ? authorize(request, env, url, resource) : empty(405);
  }
  if (pathname === '/token') return method === 'POST' ? token(request, env, resource) : empty(405);
  if (pathname === devicePath + '/mcp') return mcp(request, env, resource, origin + metadataPath + devicePath + '/mcp');

  if (method !== 'GET' || request.headers.get('upgrade')?.toLowerCase() !== 'websocket') return empty(426);
  const keys = url.searchParams.getAll('key');
  if (keys.length !== 1 || keys[0].length > 1024 || !await equal(keys[0], env.AGENT_KEY)) return empty(403);
  // 转发升级请求时移除外部 URL 及口令。
  return stub(env, `device:${env.DEFAULT_DEVICE_ID}`).fetch(new Request('https://device-hub.invalid/connect', { headers: request.headers }));
}

export default {
  async fetch(request, env) {
    try {
      return await route(request, env);
    } catch {
      return empty(500);
    }
  },
};

export class DeviceHub {
  constructor(context) {
    this.context = context;
    this.storage = context.storage;
    this.pending = new Map();
  }

  fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === '/connect' && request.method === 'GET') {
      if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') return empty(426);
      const { 0: client, 1: server } = new WebSocketPair();
      for (const old of this.context.getWebSockets()) {
        this.cancelSocket(old);
        try { old.close(4000, '已由新连接替换'); } catch {}
      }
      this.context.acceptWebSocket(server);
      return new Response(null, { status: 101, webSocket: client });
    }
    if (request.method !== 'POST') return empty(404);
    return this.post(path, request);
  }

  async post(path, request) {
    const data = await request.json();
    if (path === '/pin') {
      const status = await this.storage.transaction(async tx => {
        const now = Date.now();
        const saved = await tx.get('pin');
        if (saved?.lockUntil > now) return 429;
        if (data.valid === true) {
          await tx.delete('pin');
          return 204;
        }
        const state = saved?.windowEnd > now && !saved.lockUntil ? saved : { count: 0, windowEnd: now + pinWindow };
        state.count++;
        if (state.count >= 5) state.lockUntil = now + pinWindow;
        await tx.put('pin', state);
        return state.lockUntil ? 429 : 403;
      });
      return empty(status);
    }
    if (path === '/issue') {
      const { digest, ...record } = data;
      const expires = Date.now() + codeLifetime;
      await this.storage.transaction(async tx => {
        await tx.put('oauth-code:' + digest, { ...record, expires });
        const next = await tx.getAlarm();
        if (next === null || expires < next) await tx.setAlarm(expires);
      });
      return empty(204);
    }
    if (path === '/redeem') {
      const valid = await this.storage.transaction(async tx => {
        const key = 'oauth-code:' + data.digest;
        const code = await tx.get(key);
        if (!code) return false;
        if (Date.now() >= code.expires) {
          await tx.delete(key);
          return false;
        }
        if (code.clientId !== data.clientId || code.redirect !== data.redirect
            || code.challenge !== data.challenge || code.resource !== data.resource) return false;
        await tx.delete(key);
        return true;
      });
      return empty(valid ? 204 : 400);
    }
    if (path === '/tool') return this.runTool(data);
    return empty(404);
  }

  async alarm() {
    await this.storage.transaction(async tx => {
      const now = Date.now();
      const records = await tx.list({ prefix: 'oauth-code:' });
      let next = Infinity;
      for (const [key, code] of records) {
        if (code.expires <= now) await tx.delete(key);
        else next = Math.min(next, code.expires);
      }
      if (Number.isFinite(next)) await tx.setAlarm(next);
    });
  }

  runTool({ tool: name, args }) {
    const socket = this.context.getWebSockets().find(item => item.readyState === 1);
    if (!socket) return json({ error: '本机 Agent 未连接' }, 503);
    if (this.pending.size >= 32) return json({ error: '本机 Agent 请求过多' }, 503);
    const id = crypto.randomUUID();
    return new Promise(resolve => {
      const finish = (response, status) => {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve(json(response, status));
      };
      const timer = setTimeout(() => finish({ error: '本机 Agent 工具调用超时' }, 504), toolTimeout);
      this.pending.set(id, { socket, finish });
      try {
        socket.send(JSON.stringify({ id, tool: name, args }));
      } catch {
        finish({ error: '本机 Agent 连接已断开' }, 503);
      }
    });
  }

  webSocketMessage(socket, raw) {
    if (typeof raw !== 'string') return;
    let message;
    try { message = JSON.parse(raw); } catch { return; }
    if (message?.type === 'ping') {
      try { socket.send(JSON.stringify({ type: 'pong' })); } catch {}
      return;
    }
    const pending = this.pending.get(message?.id);
    if (!pending || pending.socket !== socket) return;
    if (Object.hasOwn(message, 'result')) pending.finish({ result: message.result }, 200);
    else {
      const error = typeof message.error === 'string' ? message.error : message.error?.message;
      pending.finish({ error: typeof error === 'string' ? error : '本机 Agent 执行失败' }, 200);
    }
  }

  cancelSocket(socket) {
    for (const pending of this.pending.values()) {
      if (pending.socket === socket) pending.finish({ error: '本机 Agent 连接已断开' }, 503);
    }
  }

  webSocketClose(socket) {
    this.cancelSocket(socket);
  }

  webSocketError(socket) {
    this.cancelSocket(socket);
    try { socket.close(1011, '连接异常'); } catch {}
  }
}
