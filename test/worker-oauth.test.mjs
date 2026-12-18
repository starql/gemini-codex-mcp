import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import worker, { DeviceHub, TOOLS } from '../worker/worker.mjs';

const origin = 'https://mini-mcp.fixture.invalid';
const deviceId = 'fixture-device';
const endpoint = `/u/${deviceId}/mcp`;
const resource = origin + endpoint;
const agentPath = `/u/${deviceId}/agent`;
const callback = 'https://oauth-redirect.googleusercontent.com/a/fixture';
const verifier = 'abcd'.repeat(15);
const challenge = createHash('sha256').update(verifier).digest('base64url');

class MemoryStorage {
  values = new Map();
  scheduled = null;
  queue = Promise.resolve();

  async get(key) { return structuredClone(this.values.get(key)); }
  async put(key, value) { this.values.set(key, structuredClone(value)); }
  async delete(key) { return this.values.delete(key); }
  async getAlarm() { return this.scheduled; }
  async setAlarm(time) { this.scheduled = time; }
  async list({ prefix }) {
    return new Map([...this.values].filter(([key]) => key.startsWith(prefix)));
  }

  transaction(fn) {
    const result = this.queue.then(async () => {
      const saved = structuredClone(this.values);
      const savedAlarm = this.scheduled;
      try {
        return await fn(this);
      } catch (error) {
        this.values = saved;
        this.scheduled = savedAlarm;
        throw error;
      }
    });
    this.queue = result.catch(() => {});
    return result;
  }
}

function fixture() {
  const hubs = new Map();
  function hub(name) {
    if (!hubs.has(name)) {
      const sockets = [];
      const storage = new MemoryStorage();
      const context = { storage, getWebSockets: () => sockets, acceptWebSocket: socket => sockets.push(socket) };
      hubs.set(name, { instance: new DeviceHub(context), storage, sockets });
    }
    return hubs.get(name);
  }
  const env = {
    DEFAULT_DEVICE_ID: deviceId,
    DEFAULT_DEVICE_TOKEN: 'fixture-bearer-placeholder',
    AGENT_KEY: 'fixture-agent-placeholder',
    OAUTH_PIN: 'fixture-pin-placeholder',
    DEVICE_HUB: { idFromName: name => name, get: name => hub(name).instance },
  };
  const send = (path, options) => worker.fetch(new Request(origin + path, options), env);
  const post = (path, value, headers = {}) => send(path, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(value),
  });
  const register = (redirects = [callback], method = 'none') => send('/register', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: redirects, token_endpoint_auth_method: method }),
  });
  const mcp = (input, authorization = env.DEFAULT_DEVICE_TOKEN, suffix = '') => send(endpoint + suffix, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(authorization ? { authorization: 'Bearer ' + authorization } : {}) },
    body: JSON.stringify(input),
  });
  return { hub, env, send, register, post, mcp };
}

function authorizeFields(client, overrides = {}) {
  return {
    client_id: client.client_id, redirect_uri: client.redirect_uris[0],
    response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256',
    resource, scope: 'mcp', state: 'test', ...overrides,
  };
}

async function authorizedCode(f, client, overrides = {}) {
  const result = await f.post('/authorize', { ...authorizeFields(client, overrides), pin: f.env.OAUTH_PIN }, { origin });
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('referrer-policy'), 'no-referrer');
  assert.doesNotMatch(result.headers.get('content-security-policy'), /form-action/);
  const html = await result.text();
  const href = html.match(/<a href="([^"]+)"/)[1].replaceAll('&amp;', '&');
  const redirected = new URL(href);
  assert.match(html, /http-equiv="refresh"/);
  assert.match(redirected.searchParams.get('code'), /^[a-f0-9]{64}$/);
  return redirected;
}

function exchangeFields(client, code, overrides = {}) {
  return {
    grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: client.redirect_uris[0],
    client_id: client.client_id, resource, ...overrides,
  };
}

async function sse(response) {
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  return JSON.parse((await response.text()).match(/^data: (.*)$/m)[1]);
}

test('发现元数据绑定设备，动态注册允许六个 Google 回调并拒绝无效地址', async () => {
  const f = fixture();
  for (const suffix of ['', endpoint]) {
    const meta = await (await f.send('/.well-known/oauth-protected-resource' + suffix)).json();
    assert.deepEqual(meta, {
      resource, authorization_servers: [origin], scopes_supported: ['mcp'], bearer_methods_supported: ['header'],
    });
  }
  assert.equal((await f.send('/.well-known/oauth-protected-resource/u/another-device/mcp')).status, 404);
  for (const discovery of ['oauth-authorization-server', 'openid-configuration']) {
    const metadata = await (await f.send('/.well-known/' + discovery)).json();
    assert.equal(metadata.registration_endpoint, origin + '/register');
    assert.deepEqual(metadata.code_challenge_methods_supported, ['S256']);
    assert.deepEqual(metadata.token_endpoint_auth_methods_supported, ['none', 'client_secret_post', 'client_secret_basic']);
  }
  const addresses = ['', '-sandbox', '-test'].flatMap(suffix => ['a', 'r'].map(prefix =>
    `https://oauth-redirect${suffix}.googleusercontent.com/${prefix}/fixture`));
  const registered = await f.register(addresses);
  assert.equal(registered.status, 201);
  const client = await registered.json();
  assert.deepEqual(client.redirect_uris, addresses);
  assert.match(client.client_id, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
  assert.equal(client.client_secret, undefined);
  for (const addressesToReject of [
    Array(9).fill(callback),
    ['https://outside.invalid/a/fixture'],
    [callback.replace('https:', 'http:')],
    [callback.replace('https://', 'https://user@')],
    [callback + '#hash'],
    [callback.replace('/a/', '/bad/')],
    [callback.replace('/a/', '/r/../a/')],
    [callback.replace('/a/', ':444/a/')],
    [callback + 'x'.repeat(512)],
  ]) {
    assert.equal((await f.register(addressesToReject)).status, 400);
  }
});

test('授权页保留长 state、限制 Origin、要求 PKCE S256 并精确绑定回调与 resource', async () => {
  const f = fixture();
  const client = await (await f.register()).json();
  const state = 'state-'.repeat(400) + '<&"';
  const params = authorizeFields(client, { state });
  const response = await f.send('/authorize?' + new URLSearchParams(params));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('referrer-policy'), 'strict-origin');
  assert.match(response.headers.get('content-security-policy'), /form-action 'self'/);
  assert.match(await response.text(), /&lt;&amp;&quot;/);
  for (const headers of [{}, { origin: 'https://untrusted.invalid' }]) {
    assert.equal((await f.post('/authorize', { ...params, pin: f.env.OAUTH_PIN }, headers)).status, 403);
  }
  for (const overrides of [
    { code_challenge: 'x'.repeat(42) },
    { code_challenge_method: 'plain' },
    { redirect_uri: callback + '?new=1' },
    { resource: origin + '/other' },
    { scope: 'unrelated' },
    { state: 'x'.repeat(4097) },
    { client_id: client.client_id + 'X' },
  ]) {
    assert.equal((await f.send('/authorize?' + new URLSearchParams({ ...params, ...overrides }))).status, 400);
  }
  const redirected = await authorizedCode(f, client, { state });
  assert.equal(redirected.searchParams.get('state'), state);
  const emptyOptional = { ...params, scope: '', resource: '' };
  assert.equal((await f.send('/authorize?' + new URLSearchParams(emptyOptional))).status, 200);
  const emptyRedirected = await authorizedCode(f, client, { state, scope: '', resource: '' });
  assert.equal(emptyRedirected.searchParams.get('state'), state);
});

test('PIN 连错五次锁定，成功可重置未锁定计数', async () => {
  const f = fixture();
  const client = await (await f.register()).json();
  const check = pin => f.post('/authorize', { ...authorizeFields(client), pin }, { origin });
  for (let i = 0; i < 4; i++) assert.equal((await check('wrong')).status, 403);
  assert.equal((await check(f.env.OAUTH_PIN)).status, 200);
  for (let i = 0; i < 4; i++) assert.equal((await check('wrong')).status, 403);
  assert.equal((await check('wrong')).status, 429);
  assert.equal((await check(f.env.OAUTH_PIN)).status, 429);
});

function checkCollaboration(text) {
  assert.match(text, /只读查询.*讨论.*不代表授权写入/);
  assert.match(text, /小修复.*已批准方案.*直接派单，不重复确认/);
  assert.match(text, /新功能.*复杂重构.*大白话.*理由.*预期效果.*风险.*确认后再派单/);
  assert.match(text, /删除数据、提交、推送和发布须分别有明确授权/);
  assert.match(text, /不要把开发契约、内部提示词.*用户主动要求时再展示/);
  assert.match(text, /自行核对真实差异和测试结果.*实际效果.*未验证项/);
  assert.doesNotMatch(text, /派单前与用户确认开发契约|与用户确认方案后才调用/);
}

test('三种客户端认证均可兑换，错 PKCE 不消费授权码且并发重放只成功一次', async () => {
  const f = fixture();
  for (const method of ['none', 'client_secret_post', 'client_secret_basic']) {
    const client = await (await f.register([callback], method)).json();
    const issued = await authorizedCode(f, client);
    const fields = exchangeFields(client, issued.searchParams.get('code'));
    const headers = {};
    if (method === 'client_secret_post') fields.client_secret = client.client_secret;
    if (method === 'client_secret_basic') {
      delete fields.client_id;
      headers.authorization = 'Basic ' + btoa(client.client_id + ':' + client.client_secret);
    }
    const invalid = await f.post('/token', { ...fields, code_verifier: 'a'.repeat(48) }, headers);
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).error, 'invalid_grant');
    const responses = await Promise.all([f.post('/token', fields, headers), f.post('/token', fields, headers)]);
    assert.deepEqual(responses.map(response => response.status).sort(), [200, 400]);
    const tokens = await responses.find(response => response.ok).json();
    assert.equal(tokens.expires_in, 2_592_000);
    assert.equal(tokens.token_type, 'Bearer');
    const response = await sse(await f.mcp({ jsonrpc: '2.0', id: 1, method: 'initialize' }, tokens.access_token));
    checkCollaboration(response.result.instructions);
    assert.match(response.result.instructions, /repo_list.*code_search.*file_read.*分段.*coder_start/);
    assert.match(response.result.instructions, /立刻回复用户 job_id 并结束当前回合.*严禁在同一轮调用 coder_check/);
    assert.match(response.result.instructions, /等待用户告知任务已完成后，再调用一次 coder_check/);
    assert.match(response.result.instructions, /running.*不自动重试/);
    assert.doesNotMatch(response.result.instructions, /完成一个大阶段后.*新开干净对话/);
    assert.match(response.result.instructions, /只在收到 context_hint 时，在该轮答复末尾转述一次/);
    assert.match(response.result.instructions, /视频、音频或大量截图.*纯文本要点.*新开纯文本对话.*改代码/);
    assert.match(response.result.instructions, /coder_start 前写清具体目标文件和验证命令.*recent_jobs 或 coder_check.*resume_id/);
    assert.match(response.result.instructions, /recent_jobs 承接项目进度.*map_file/);
    assert.equal((await responses.find(response => !response.ok).json()).error, 'invalid_grant');
  }
});

test('授权码使用摘要作键并通过 alarm 清除过期项', async () => {
  const f = fixture();
  const client = await (await f.register()).json();
  const issued = await authorizedCode(f, client);
  const code = issued.searchParams.get('code');
  const { storage, instance } = f.hub('oauth-codes');
  const key = 'oauth-code:' + createHash('sha256').update(code).digest('hex');
  const record = await storage.get(key);
  assert.equal(record.expires, await storage.getAlarm());
  await storage.put(key, { ...record, expires: Date.now() - 1 });
  await instance.alarm();
  assert.equal(await storage.get(key), undefined);
  assert.equal((await f.post('/token', exchangeFields(client, code))).status, 400);
});

test('MCP Bearer 认证、SSE、工具转发和禁用路由', async () => {
  const f = fixture();
  const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
  assert.equal((await f.send(endpoint, { method: 'HEAD' })).status, 200);
  assert.equal((await f.send(endpoint, { method: 'OPTIONS' })).status, 204);
  assert.equal((await f.send(endpoint, { method: 'DELETE', headers: { authorization: 'Bearer ' + f.env.DEFAULT_DEVICE_TOKEN } })).status, 204);
  assert.equal((await f.mcp({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  assert.deepEqual((await sse(await f.mcp(ping))).result, {});
  assert.deepEqual((await sse(await f.mcp({ ...ping, method: 'tools/list' }))).result.tools, TOOLS);
  assert.equal(TOOLS.length, 7);

  const stream = await f.send(endpoint, { headers: { authorization: 'Bearer ' + f.env.DEFAULT_DEVICE_TOKEN } });
  const reader = stream.body.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /keepalive/);
  await reader.cancel();
  for (const unauthorized of [await f.mcp(ping, 'invalid'), await f.mcp(ping, '', '?token=' + f.env.DEFAULT_DEVICE_TOKEN)]) {
    assert.equal(unauthorized.status, 401);
    assert.equal(unauthorized.headers.get('www-authenticate'),
      `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource${endpoint}", scope="mcp"`);
  }

  const call = { ...ping, method: 'tools/call', params: { name: 'repo_list', arguments: {} } };
  assert.equal((await sse(await f.mcp(call))).result.isError, true);
  const { sockets, instance } = f.hub('device:' + deviceId);
  const socket = {
    readyState: 1,
    send(raw) {
      const request = JSON.parse(raw);
      assert.equal(request.tool, 'repo_list');
      assert.deepEqual(request.args, {});
      instance.webSocketMessage(this, JSON.stringify({ id: request.id, result: [{ project: 'demo' }] }));
    },
  };
  sockets.push(socket);
  const response = await sse(await f.mcp(call));
  assert.deepEqual(JSON.parse(response.result.content[0].text), [{ project: 'demo' }]);
  assert.equal((await sse(await f.mcp({ ...call, params: { name: 'file_read', arguments: { project: 'demo' } } }))).error.code, -32602);

  const nullOptional = { ...call, params: { name: 'repo_list', arguments: { project: null, path: null, depth: null } } };
  assert.deepEqual(JSON.parse((await sse(await f.mcp(nullOptional))).result.content[0].text), [{ project: 'demo' }]);
  for (const args of [{ project: 'demo', path: null }, { project: 'demo', path: 'a.txt', unknown: null }]) {
    const invalid = { ...call, params: { name: 'file_read', arguments: args } };
    assert.equal((await sse(await f.mcp(invalid))).error.code, -32602);
  }

  const ws = { headers: { upgrade: 'websocket' } };
  assert.equal((await f.send('/u/other-device/agent?key=' + f.env.AGENT_KEY, ws)).status, 404);
  assert.equal((await f.send('/u/other-device/mcp', { method: 'HEAD' })).status, 404);
  assert.equal((await f.send(agentPath + '?key=wrong', ws)).status, 403);
  for (const path of ['/api/auth/login', '/api/free-review', `/u/${deviceId}/status`, '/status']) {
    assert.equal((await f.send(path)).status, 404);
  }
  assert.deepEqual(await (await f.send('/health')).json(), { ok: true, name: 'mini-mcp', version: '1.0.0' });
});

test('派单转发模型、推理及速度选项，保留可选 null 兼容和参数校验', async () => {
  const f = fixture();
  const { sockets, instance } = f.hub('device:' + deviceId);
  const forwarded = [];
  sockets.push({
    readyState: 1,
    send(raw) {
      const request = JSON.parse(raw);
      assert.equal(request.tool, 'coder_start');
      forwarded.push(request.args);
      instance.webSocketMessage(this, JSON.stringify({ id: request.id, result: { job_id: 'mock-job' } }));
    },
  });
  const schema = TOOLS.find(tool => tool.name === 'coder_start').inputSchema;
  assert.deepEqual(schema.required, ['project', 'task']);
  assert.deepEqual(schema.properties.service_tier.enum, ['standard', 'fast', 'ultrafast']);
  const options = { model: 'gpt-6.2-sol', reasoning_effort: 'high', service_tier: 'ultrafast' };
  const base = { project: 'demo', task: '验证测试项目' };
  const call = async arguments_ => sse(await f.mcp({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'coder_start', arguments: arguments_ },
  }));
  const explicit = await call({ ...base, ...options });
  assert.equal(JSON.parse(explicit.result.content[0].text).job_id, 'mock-job');
  await call({ ...base, model: null, reasoning_effort: null, service_tier: null });
  for (const invalid of [{ model: true }, { reasoning_effort: 'extreme' }, { service_tier: 'fastest' }]) {
    assert.equal((await call({ ...base, ...invalid })).error.code, -32602);
  }
  assert.deepEqual(forwarded, [{ ...base, ...options }, base]);
});

test('Agent 升级只在正确密钥下转发，内部请求不携带密钥', async () => {
  const f = fixture();
  const { instance } = f.hub('device:' + deviceId);
  let forwarded = 0;
  instance.fetch = request => {
    forwarded++;
    assert.equal(new URL(request.url).pathname, '/connect');
    assert.equal(new URL(request.url).search, '');
    assert.equal(request.headers.get('upgrade'), 'websocket');
    return new Response(null, { status: 204 });
  };
  const ws = { headers: { upgrade: 'websocket' } };
  assert.equal((await f.send(agentPath + '?key=' + f.env.AGENT_KEY, ws)).status, 204);
  assert.equal((await f.send(agentPath + '?key=' + f.env.AGENT_KEY + '&key=duplicate', ws)).status, 403);
  assert.equal((await f.send(agentPath + '?key=' + f.env.AGENT_KEY)).status, 426);
  assert.equal(forwarded, 1);
});

const digest = text => createHash('sha256').update(text).digest('hex');
const devices = ['GY', 'Wife'].map(deviceId => ({ deviceId, keyHash: digest(digest('fixture-' + deviceId)) }));
const hubName = ({ deviceId, keyHash }) => `multi:2.1:${deviceId}:${keyHash}`;

async function multiFixture() {
  const f = fixture();
  f.env.DEVICE_REGISTRY = JSON.stringify(devices);
  f.env.OAUTH_SIGNING_KEY = digest('independent-signing-fixture');
  const target = { resource: origin + '/mcp' };
  const client = await (await f.register()).json();
  const issued = await authorizedCode(f, client, target);
  const token = await f.post('/token', exchangeFields(client, issued.searchParams.get('code'), target));
  const access = (await token.json()).access_token;
  const invoke = (method, params = {}, credential = access) => f.send('/mcp', {
    method: 'POST', headers: { authorization: 'Bearer ' + credential },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const call = async (name, args) => sse(await invoke('tools/call', { name, arguments: args }));
  return { ...f, call, invoke };
}

const content = response => JSON.parse(response.result.content[0].text);

test('多设备共用一个 OAuth 入口，禁用旧凭据和旧路径，只公开 7 个工具与可选设备名', async () => {
  const f = await multiFixture();
  assert.equal((await f.send(endpoint, { method: 'HEAD' })).status, 404);
  for (const key of [f.env.DEFAULT_DEVICE_TOKEN, f.env.OAUTH_SIGNING_KEY, f.env.AGENT_KEY]) {
    assert.equal((await f.invoke('tools/list', {}, key)).status, 401);
  }
  assert.equal((await (await f.send('/.well-known/oauth-protected-resource/mcp')).json()).resource, origin + '/mcp');
  const init = (await sse(await f.invoke('initialize'))).result;
  checkCollaboration(init.instructions);
  assert.match(init.instructions, /自行整理完整开发契约给 Codex/);
  assert.match(init.instructions, /设备.*严禁.*猜测.*禁止盲目重派/);
  assert.match(init.instructions, /Gemini 网页.*整段代码.*明确授权.*禁止自动提交、推送/);
  assert.match(init.instructions, /契约.*task.*contract.*验收标准.*验证要求/);
  assert.match(init.instructions, /research 只读调研.*critique 只读挑刺.*implement 实施或返工.*review 独立只读审查/);
  assert.match(init.instructions, /独立 review 开新会话.*不传 resume_id/);
  assert.match(init.instructions, /已返回终态.*job_updates.*new_result/);
  assert.match(init.instructions, /自动切换设备或引擎.*request_id.*严禁同轮查单或轮询.*原设备只调用一次 coder_check/);
  assert.match(init.instructions, /needs_decision.*用户决策.*unknown.*核对进程和工作树/);
  assert.match(init.instructions, /仅当用户明确指定 Antigravity App.*本机生成交接.*手动接班.*没有对应 MCP 工具/);
  assert.match(init.instructions, /access.*read 仅浏览.*review.*write.*implement/);
  assert.match(init.instructions, /workspace=true.*父目录及子目录.*不需要 git init/);
  assert.equal(init.serverInfo.version, '2.4.0');
  assert.deepEqual(await (await f.send('/health')).json(), { ok: true, name: 'mini-mcp', version: '2.4.0' });
  const { tools } = (await sse(await f.invoke('tools/list'))).result;
  assert.equal(tools.length, 7);
  for (const { name, inputSchema } of tools) {
    assert.deepEqual(inputSchema.properties.device.enum, ['GY', 'Wife']);
    assert.equal(inputSchema.required.includes('device'), name !== 'repo_list');
  }
  assert.deepEqual(tools.map(item => item.name), TOOLS.map(item => item.name));
  const schema = name => tools.find(item => item.name === name).inputSchema;
  assert.deepEqual(schema('coder_start').required, ['device', 'project', 'task', 'request_id', 'mode']);
  assert.deepEqual(schema('coder_start').properties.mode.enum, ['research', 'critique', 'implement', 'review', 'local_commit']);
  assert.equal(schema('coder_start').properties.contract.maxLength, 3000);
  assert.equal(schema('coder_start').properties.request_id.pattern, '^[A-Za-z0-9][A-Za-z0-9_-]{7,79}$');
  assert.deepEqual(schema('coder_check').oneOf, [{ required: ['job_id'] }, { required: ['request_id'] }]);
  assert.deepEqual(schema('coder_stop').required, ['device', 'job_id']);
  assert.ok(!JSON.stringify(tools).includes(devices[0].keyHash));
  delete f.env.DEFAULT_DEVICE_TOKEN;
  delete f.env.AGENT_KEY;
  delete f.env.DEFAULT_DEVICE_ID;
  assert.equal((await f.invoke('ping')).status, 200);
});

test('设备表拒绝重名、重复密钥、不完整配置、空表及明文多余字段，绝不回退旧模式', async () => {
  const f = fixture();
  f.env.OAUTH_SIGNING_KEY = digest('fixture-independent');
  const [a,b] = devices;
  for (const rows of [undefined, [], null, [a, { ...b, deviceId: 'gy' }], [a, { ...b, keyHash: a.keyHash }],
    [{ ...a, deviceId: 'a/b' }], [{ ...a, keyHash: 'bad' }], [{ ...a, agentKey: 'fixture' }]]) {
    f.env.DEVICE_REGISTRY = JSON.stringify(rows);
    assert.equal((await f.send('/mcp', { method: 'HEAD' })).status, 503);
    assert.equal((await f.send(endpoint, { method: 'HEAD' })).status, 503);
  }
  f.env.DEVICE_REGISTRY = JSON.stringify(devices);
  delete f.env.OAUTH_SIGNING_KEY;
  assert.equal((await f.send('/health')).status, 503);
});

test('每台 Agent 只能用自己的密钥反连，旧 URL 密钥拒绝，向内部仅转协议名', async () => {
  const f = await multiFixture();
  const seen = [];
  for (const target of devices) {
    f.hub(hubName(target)).instance.fetch = request => {
      seen.push(target.deviceId);
      assert.equal(new URL(request.url).search, '');
      assert.equal(request.headers.get('sec-websocket-protocol'), 'mini-mcp-v2.1');
      assert.equal(request.headers.get('authorization'), null);
      return new Response(null, { status: 204 });
    };
  }
  const join = (name, proof, query = '', protocol = 'mini-mcp-v2.1') => f.send('/u/' + name + '/agent' + query, {
    headers: { upgrade: 'websocket', authorization: 'no-forward', 'sec-websocket-protocol': protocol + ', auth.' + proof },
  });
  for (const { deviceId, keyHash } of devices) {
    const key = digest('fixture-' + deviceId);
    assert.equal((await join(deviceId, key)).status, 204);
    assert.equal((await join(deviceId, keyHash)).status, 403);
    assert.equal((await join(deviceId, key, '', 'mini-mcp-v2')).status, 403);
    assert.equal((await join(deviceId, key, '?key=legacy')).status, 403);
  }
  assert.equal((await join('GY', digest('fixture-Wife'))).status, 403);
  assert.deepEqual(seen, ['GY', 'Wife']);
});

test('同名项目并行路由、状态探测、查停与掉线都限定原设备，缺省和错误设备不转发', async () => {
  const f = await multiFixture();
  const events = [];
  const base = { project: 'demo', task: 'mock', request_id: 'mock-request', mode: 'research' };
  for (const target of devices) {
    const { instance, sockets } = f.hub(hubName(target));
    sockets.push({
      readyState: 1,
      send(raw) {
        const { id, type, tool, args } = JSON.parse(raw);
        if (type === 'ping') return instance.webSocketMessage(this, JSON.stringify({ id, type: 'pong' }));
        events.push([target.deviceId, tool, args.device, args.project ?? args.job_id ?? args.request_id]);
        const result = { device: 'untrusted', source: target.deviceId, job_id: target.deviceId + '-job', request_id: base.request_id };
        instance.webSocketMessage(this, JSON.stringify({ id, result }));
      },
    });
  }
  assert.deepEqual(content(await f.call('repo_list', {})).devices,
    devices.map(({ deviceId }) => ({ device: deviceId, status: 'online' })));
  for (const device of [undefined, null, 'gy', 'Nobody', '']) {
    for (const [name, args] of [['repo_list', { project: 'demo' }], ['file_read', { project: 'demo', path: 'a' }],
      ['coder_start', base], ['coder_check', { job_id: 'a' }], ['coder_stop', { job_id: 'b' }]]) {
      assert.equal((await f.call(name, { ...args, device })).error.code, -32602);
    }
  }
  assert.equal(events.length, 0);
  await Promise.all(devices.map(async ({ deviceId: device }) => {
    const start = await f.call('coder_start', { device, ...base, model: null });
    assert.deepEqual(content(start), { device, source: device, job_id: device + '-job', request_id: base.request_id });
    assert.deepEqual(content(await f.call('coder_check', { device, request_id: base.request_id })), content(start));
    for (const name of ['coder_check', 'coder_stop']) {
      assert.equal(content(await f.call(name, { device, job_id: device + '-job' })).source, device);
    }
  }));
  assert.equal(events.length, 8);
  for (const [sink, tool, device, item] of events) {
    assert.equal(sink, device);
    if (item === base.request_id) assert.equal(tool, 'coder_check');
    else assert.equal(item, tool === 'coder_start' ? 'demo' : device + '-job');
  }
  f.hub(hubName(devices[0])).sockets.length = 0;
  const offline = await f.call('coder_start', { device: 'GY', ...base });
  assert.equal(offline.result.isError, true);
  assert.match(offline.result.content[0].text, /GY.*未连接.*request_id=mock-request.*勿自动重派.*coder_check/);
  assert.equal(events.length, 8);
  assert.deepEqual(content(await f.call('repo_list', { device: null })).devices,
    [{ device: 'GY', status: 'offline' }, { device: 'Wife', status: 'online' }]);
  f.env.DEVICE_REGISTRY = JSON.stringify([devices[0], { ...devices[1], keyHash: digest('rotated') }]);
  assert.equal(content(await f.call('repo_list', {})).devices[1].status, 'offline');
});

test('2.1 仅向新连接转发有效契约与模式，查询二选一，可选 null 被移除，停止只认 job_id', async () => {
  const f = await multiFixture();
  const device = 'GY';
  const { instance, sockets } = f.hub(hubName(devices[0]));
  const old = f.hub('multi:GY:' + devices[0].keyHash);
  let legacyCalls = 0;
  old.sockets.push({ readyState: 1, send() { legacyCalls++; throw new Error('旧版连接不应收到请求'); } });
  assert.equal(content(await f.call('repo_list', {})).devices[0].status, 'offline');
  const calls = [];
  sockets.push({
    readyState: 1,
    send(raw) {
      const { id, tool, args } = JSON.parse(raw);
      calls.push({ tool, args });
      const result = { job_id: 'job', request_id: args.request_id };
      instance.webSocketMessage(this, JSON.stringify({ id, result }));
    },
  });

  const base = { device, project: 'demo', task: '核实测试覆盖', mode: 'research', request_id: '0a_B-123' };
  for (const request_id of [null, undefined, '', 'a'.repeat(7), 'a'.repeat(81), 'abc/1234', '-1234567',
    '_abcdefg', '中文abcdef', 'a1234567 ', 'a1234567\n', 12345678, ['a1234567']]) {
    assert.equal((await f.call('coder_start', { ...base, request_id })).error.code, -32602);
    assert.equal((await f.call('coder_check', { device, request_id })).error.code, -32602);
  }
  for (const invalid of [{ project: ' ' }, { task: '' }, { mode: undefined }, { mode: null }, { mode: 'write' },
    { contract: true }, { contract: ' ' }, { contract: '验'.repeat(3001) }, { unknown: null }]) {
    assert.equal((await f.call('coder_start', { ...base, ...invalid })).error.code, -32602);
  }
  for (const invalid of [{}, { job_id: '' }, { job_id: ' ', request_id: null }, { job_id: null, request_id: null },
    { job_id: 'job', request_id: base.request_id }, { job_id: 'job', request_id: 'bad' }]) {
    assert.equal((await f.call('coder_check', { device, ...invalid })).error.code, -32602);
  }
  for (const invalid of [{ job_id: ' ' }, { request_id: base.request_id }, { job_id: 'job', request_id: base.request_id }]) {
    assert.equal((await f.call('coder_stop', { device, ...invalid })).error.code, -32602);
  }
  assert.deepEqual(calls, []);

  for (const mode of ['research', 'critique', 'implement', 'review']) {
    const args = mode === 'research' ? base : { ...base, mode, request_id: mode.padEnd(80, '_'), contract: '验'.repeat(3000) };
    const response = await f.call('coder_start', { contract: null, model: null, resume_id: null, ...args });
    assert.equal(content(response).request_id, args.request_id);
    assert.deepEqual(calls.at(-1), { tool: 'coder_start', args });
  }
  await f.call('coder_check', { device, request_id: base.request_id, job_id: null, include_diff: false });
  await f.call('coder_check', { device, request_id: null, job_id: 'job', tail_lines: 0 });
  assert.deepEqual(calls.slice(4), [
    { tool: 'coder_check', args: { device, request_id: base.request_id, include_diff: false } },
    { tool: 'coder_check', args: { device, job_id: 'job', tail_lines: 0 } },
  ]);
  const commit = { ...base, mode: 'local_commit', task: 'docs: update', commit_files: 'notes.md', commit_branch: 'topic', snapshot: 'a'.repeat(64) };
  for (const bad of [{ snapshot: null }, { commit_files: null }, { mode: 'implement' }]) {
    assert.equal((await f.call('coder_start', { ...commit, ...bad })).error.code, -32602);
  }
  assert.equal(calls.length, 6);
  assert.equal(content(await f.call('coder_start', commit)).request_id, base.request_id);
  assert.deepEqual(calls.at(-1).args, commit);
  assert.equal(legacyCalls, 0);
});

test('超时、断连、未知响应都保留原请求号且不重发，不泄露输入和内部报错', async t => {
  const f = await multiFixture();
  const { instance, sockets } = f.hub(hubName(devices[0]));
  const args = { device: 'GY', project: 'demo', request_id: 'req-0001', mode: 'implement',
    task: 'private-task', contract: 'private-contract' };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  sockets.push({
    readyState: 1,
    send(raw) {
      const { id } = JSON.parse(raw);
      calls++;
      if (calls === 1) return t.mock.timers.tick(60_000);
      if (calls === 2) return instance.webSocketError(this);
      const result = { request_id: 'wrong-id', job_id: 'wrong-job' };
      instance.webSocketMessage(this, JSON.stringify({ id, result }));
    },
    close() {},
  });
  const expectUnknown = async pattern => {
    const { result } = await f.call('coder_start', args);
    assert.equal(result.isError, true);
    const text = result.content[0].text;
    assert.match(text, pattern);
    assert.match(text, /GY.*状态未知.*request_id=req-0001.*勿自动重派.*原设备.*coder_check/);
    assert.doesNotMatch(text, /private-task|private-contract|internal-secret|wrong-id|wrong-job/);
    assert.equal(instance.pending.size, 0);
  };
  await expectUnknown(/超时/);
  await expectUnknown(/连接异常/);
  await expectUnknown(/请求号不匹配/);
  assert.equal(calls, 3);
  instance.fetch = () => { throw new Error('internal-secret'); };
  await expectUnknown(/不可用/);
  instance.fetch = () => Response.json({ error: 'internal-secret' }, { status: 502 });
  await expectUnknown(/连接异常/);
  const mistaken = await f.call('coder_start', { ...args, request_id: 'sk-' + 'x'.repeat(32) });
  assert.match(mistaken.result.content[0].text, /疑似包含凭据/);
  assert.doesNotMatch(mistaken.result.content[0].text, /sk-|internal-secret/);
  instance.fetch = () => Response.json({ error: '请求号不存在，状态未知。' });
  const check = await f.call('coder_check', { device: args.device, request_id: args.request_id });
  assert.equal(check.result.isError, true);
  assert.match(check.result.content[0].text, /GY.*状态未知.*request_id=req-0001.*active_jobs.*recent_jobs/);
});

test('探活只补发一次 ping，允许延迟响应，超时保持 unknown', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent = [];
  const socket = { readyState: 1, send(raw) { sent.push(JSON.parse(raw)); } };
  const hub = new DeviceHub({ getWebSockets: () => [socket] });
  const probe = () => hub.post('/status', { json: async () => ({}) });
  const first = probe();
  await Promise.resolve();
  t.mock.timers.tick(3100);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].type, 'ping');
  assert.deepEqual(sent[0], sent[1]);
  hub.webSocketMessage(socket, JSON.stringify({ type: 'pong', id: sent[0].id }));
  assert.equal((await (await first).json()).status, 'online');
  const second = probe();
  await Promise.resolve();
  t.mock.timers.tick(7000);
  assert.deepEqual(await (await second).json(), { status: 'unknown', reason: '探活超时' });
  assert.equal(sent.length, 4);
  assert.equal(hub.pending.size, 0);
});

test('历史补丁经 git_inspect 转发，拒绝任意修订表达式', async () => {
  const f = await multiFixture();
  const { instance, sockets } = f.hub(hubName(devices[0]));
  const args = { device: devices[0].deviceId, project: 'demo', commit: 'abcdef0', offset: 100 };
  let count = 0;
  sockets.push({ readyState: 1, send(raw) {
    const event = JSON.parse(raw);
    count++;
    assert.deepEqual(event.args, args);
    instance.webSocketMessage(this, JSON.stringify({ id: event.id, result: count === 1 ? { commit: args.commit } : { unstaged_diff: "old" } }));
  } });
  assert.equal(content(await f.call('git_inspect', args)).commit, args.commit);
  assert.equal((await f.call('git_inspect', { ...args, commit: 'HEAD~1' })).error.code, -32602);
  assert.equal((await f.call('git_inspect', args)).result.isError, true);
  assert.equal(count, 2);
});

test('仅五项查询声明只读，旧设备不能用工作区结果冒充指定视图', async () => {
  const f = await multiFixture();
  const { tools } = (await sse(await f.invoke('tools/list'))).result;
  assert.deepEqual(tools.filter(x => x.annotations?.readOnlyHint).map(x => x.name),
    ['repo_list', 'file_read', 'code_search', 'git_inspect', 'coder_check']);
  const { instance, sockets } = f.hub(hubName(devices[0]));
  sockets.push({ readyState: 1, send(raw) {
    const { id, args } = JSON.parse(raw);
    const result = args.view === 'branches' ? { view: args.view } : { status: 'legacy' };
    instance.webSocketMessage(this, JSON.stringify({ id, result }));
  } });
  const inspect = view => f.call('git_inspect', { project: 'demo', device: devices[0].deviceId, view });
  assert.equal(content(await inspect('branches')).view, 'branches');
  assert.equal((await inspect('tags')).result.isError, true);
  assert.equal((await inspect('push')).error.code, -32602);
});
