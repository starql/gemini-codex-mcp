import { createHash } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { EventEmitter, once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import childProcess, { spawn, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { createAgent, connect } from '../agent/agent.mjs';

const fakeKey = ['sk', 'test', '1234567890abcdefghij'].join('-');
const mockSession = '11111111-2222-4333-8444-555555555555';
const rulesSource = path.join(process.env.AI_WORKBENCH_DIR ?? path.join(os.homedir(), '.ai-workbench'), 'rules', 'sensitive.json');
const mode = file => fs.statSync(file).mode & 0o777;

function git(repo, ...args) {
  const result = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function repoAt(root, name) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir);
  git(dir, 'init', '-qb', 'main');
  fs.writeFileSync(path.join(dir, 'code.txt'), 'line one\nold-token\nlast line\n');
  fs.writeFileSync(path.join(dir, '.env'), 'DUMMY=hidden-fixture\n');
  git(dir, 'add', 'code.txt', '.env');
  const tree = git(dir, 'write-tree');
  const head = git(dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit-tree', tree, '-m', 'Fixture baseline');
  git(dir, 'update-ref', 'refs/heads/main', head);
  return dir;
}

function fixture(t, options = {}) {
  const notices = [];
  t.mock.method(console, 'log', message => notices.push(message));
  const root = fs.mkdtempSync('/tmp/mini-mcp-test-');
  const workbench = path.join(root, 'workbench');
  const repo = repoAt(root, 'repo');
  const secondary = repoAt(root, 'secondary');
  const script = path.join(root, 'mock.mjs');
  fs.mkdirSync(path.join(workbench, 'rules'), { recursive: true });
  fs.copyFileSync(rulesSource, path.join(workbench, 'rules', 'sensitive.json'));
  fs.writeFileSync(script, `
    import fs from 'node:fs';
    let task = '';
    for await (const part of process.stdin) task += part;
    if (task === 'fail' || task === 'expire') {
      for (let i = 1; i <= 20; i++) {
        console.log('out-' + i);
        console.error(i === 20 ? 'diagnostic ${fakeKey}' : 'err-' + i);
      }
      if (task === 'fail') process.exitCode = 2;
      else setInterval(() => {}, 10000);
    } else if (task === 'hold') {
      console.log('awake ' + process.pid);
      setInterval(() => {}, 10000);
    } else {
      if (process.argv[2]) console.log('resumed ' + process.argv[2]);
      await new Promise(resolve => setTimeout(resolve, 200));
      fs.writeFileSync('code.txt', 'line one\\nmock-change\\nlast line\\n');
      if (task === 'edit with session') {
        console.log(JSON.stringify({type:'thread.started',thread_id:${JSON.stringify(mockSession)}}));
      }
      console.log('tests ok');
      console.error('diagnostic ${fakeKey}');
    }
  `);
  const config = {
    workerUrl: 'https://worker.example.invalid', deviceId: 'fixture_mac', agentKey: 'test-only-agent-fixture',
    projects: {
      demo: { path: repo, allowCoder: true },
      readonly: { path: repo, allowCoder: false },
      other: { path: secondary, allowCoder: true },
    },
    engines: { mock: { type: 'command', command: process.execPath, args: [script] } },
    ...options,
  };
  const agents = [];
  const openAgent = () => {
    const agent = createAgent(config, { workbench });
    agents.push(agent);
    return agent;
  };
  const agent = openAgent();
  t.after(async () => {
    try {
      await Promise.all(agents.map(item => item.close()));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  const call = (name, args = {}) => agent.call(name, args);
  return { root, repo, workbench, config, call, openAgent, notices, state: path.join(workbench, 'run', 'mini-mcp-jobs.json') };
}

async function eventually(check, accept) {
  const finish = Date.now() + 6500;
  do {
    const result = await check();
    if (accept(result)) return result;
    await delay(30);
  } while (Date.now() < finish);
  assert.fail('等待 mock 任务超时');
}

function text(value) {
  return JSON.stringify(value);
}

test('四个只读工具按白名单返回真实内容并拒绝敏感数据及越界软链', async t => {
  const { root, repo, call } = fixture(t);
  const outside = path.join(root, 'outside.txt');
  fs.writeFileSync(outside, 'outside secret content\n');
  fs.symlinkSync(outside, path.join(repo, 'escape.txt'));
  fs.symlinkSync(path.join(repo, '.env'), path.join(repo, 'alias.txt'));
  fs.writeFileSync(path.join(repo, 'credential.txt'), `first safe\nmatching ${fakeKey}\nmatching ordinary line\n`);
  fs.writeFileSync(path.join(repo, 'huge.txt'), 'a'.repeat(200 * 1024 + 1));
  fs.writeFileSync(path.join(repo, 'binary.bin'), Buffer.from([0, 255, 4]));

  const list = text(await call('repo_list'));
  for (const word of ['demo', 'readonly', 'allowCoder', 'mock']) assert.ok(list.includes(word));
  const tree = text(await call('repo_list', { project: 'demo', depth: 1 }));
  assert.match(tree, /code\.txt/);
  for (const name of ['.env', 'escape.txt', 'huge.txt', 'binary.bin', 'alias.txt']) assert.ok(!tree.includes(name), name);
  await assert.rejects(() => call('repo_list', { project: 'unlisted' }));

  const page = text(await call('file_read', { project: 'demo', path: 'code.txt', offset: 2, limit: 1 }));
  assert.match(page, /old-token/);
  assert.match(page, /2/);
  assert.doesNotMatch(page, /line one|last line/);
  for (const file of ['.env', 'escape.txt', 'alias.txt', 'huge.txt', 'binary.bin', '../outside.txt']) {
    await assert.rejects(() => call('file_read', { project: 'demo', path: file }));
  }
  await assert.rejects(() => call('file_read', { project: 'demo', path: 'credential.txt', limit: 2 }), error => {
    assert.match(error.message, /sk-token/);
    assert.match(error.message, /2/);
    assert.ok(!error.message.includes(fakeKey));
    return true;
  });
  const matches = text(await call('code_search', { project: 'demo', pattern: 'matching|hidden-fixture|outside secret', glob: '*.txt' }));
  assert.match(matches, /matching ordinary line/);
  assert.doesNotMatch(matches, /hidden-fixture|outside secret/);
  assert.ok(!matches.includes(fakeKey));

  fs.writeFileSync(path.join(repo, '.env'), 'DUMMY=hidden-update\n');
  fs.writeFileSync(path.join(repo, 'code.txt'), 'line one\nnew change\nlast line\n');
  const status = await call('git_inspect', { project: 'demo', include_diff: true });
  assert.equal(status.branch, 'main');
  assert.equal(status.head, git(repo, 'rev-parse', '--short', 'HEAD'));
  assert.match(text(status), /new change|Fixture baseline/);
  assert.doesNotMatch(text(status), /hidden-fixture|hidden-update/);
  await assert.rejects(() => call('git_inspect', { project: 'demo', path: '.env', include_diff: true }));

  fs.writeFileSync(path.join(repo, 'code.txt'), `line one\n${fakeKey}\n`);
  git(repo, 'add', 'code.txt');
  fs.writeFileSync(path.join(repo, 'code.txt'), 'line one\nordinary\n');
  await assert.rejects(() => call('git_inspect', { project: 'demo', include_diff: true }), error => {
    assert.match(error.message, /sk-token/);
    assert.ok(!error.message.includes(fakeKey));
    return true;
  });
});

test('mock coder 异步返回，锁同项目，对日志脱敏并读回真实 Git 差异', async t => {
  const { call, repo, state } = fixture(t);
  await assert.rejects(() => call('coder_start', { project: 'readonly', engine: 'mock', task: 'edit' }), /allowCoder/);
  await assert.rejects(() => call('coder_start', { project: 'demo', engine: 'mock', task: fakeKey }), /sk-token/);
  const start = Date.now();
  const job = await call('coder_start', { project: 'demo', engine: 'mock', task: 'edit' });
  assert.equal(job.status, 'running');
  assert.equal(job.base_head, git(repo, 'rev-parse', '--short', 'HEAD'));
  assert.ok(Date.now() - start < 1000);
  await assert.rejects(() => call('coder_start', { project: 'demo', engine: 'mock', task: 'another' }), new RegExp(job.job_id));
  const done = await eventually(() => call('coder_check', { job_id: job.job_id }), value => value.status !== 'running');
  assert.equal(done.status, 'done');
  assert.equal(done.exit_code, 0);
  assert.ok(!Object.hasOwn(done, 'stdout') && !Object.hasOwn(done, 'stderr'));
  const withTail = await call('coder_check', { job_id: job.job_id, tail_lines: 1, include_diff: false });
  assert.equal(withTail.stdout, 'tests ok');
  assert.match(withTail.stderr, /已隐藏疑似密钥行/);
  assert.ok(!withTail.stderr.includes(fakeKey));
  assert.equal(done.redacted_count, 1);
  assert.ok(!Object.hasOwn(done, 'resume_id'));
  assert.match(text(done.git), /mock-change/);
  assert.match(git(repo, 'diff'), /mock-change/);
  assert.equal(mode(state), 0o600);
  assert.ok(!fs.readFileSync(state, 'utf8').includes(fakeKey));
});

test('同项目会话可跨 Agent 实例续跑，禁止跨项目引用', async t => {
  const { call, openAgent, state } = fixture(t);
  const job = await call('coder_start', { project: 'demo', engine: 'mock', task: 'edit with session' });
  const done = await eventually(() => call('coder_check', { job_id: job.job_id }), value => value.status !== 'running');
  assert.equal(done.resume_id, mockSession);
  const restarted = openAgent();
  await assert.rejects(() => restarted.call('coder_start', {
    project: 'other', engine: 'mock', task: 'edit', resume_id: mockSession,
  }), /未绑定/);
  const resumed = await restarted.call('coder_start', { project: 'demo', engine: 'mock', task: 'edit', resume_id: mockSession });
  const response = await eventually(() => restarted.call('coder_check', { job_id: resumed.job_id, include_diff: false, tail_lines: 5 }), value => value.status !== 'running');
  assert.match(response.stdout, new RegExp('resumed ' + mockSession));
  // 等过旧实例的日志自动保存周期，确保它不会覆盖新实例的记录。
  await delay(550);
  const saved = JSON.parse(fs.readFileSync(state, 'utf8'));
  assert.equal(saved.length, 2);
});

test('coder_stop 终止真实 mock 进程，重新启动后仍可查到 stopped', async t => {
  const { call, openAgent } = fixture(t);
  const job = await call('coder_start', { project: 'demo', engine: 'mock', task: 'hold' });
  const running = await eventually(() => call('coder_check', { job_id: job.job_id, tail_lines: 1 }), value => /awake/.test(value.stdout));
  const pid = Number(/awake (\d+)/.exec(running.stdout)[1]);
  const stopped = await call('coder_stop', { job_id: job.job_id });
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.stopped, true);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.equal((await openAgent().call('coder_check', { job_id: job.job_id })).status, 'stopped');
});

test('执行超时终止，重启时将遗留 running 标为 failed', async t => {
  const { call, openAgent, state } = fixture(t, { timeoutMs: 350 });
  const job = await call('coder_start', { project: 'demo', engine: 'mock', task: 'hold' });
  const timedOut = await eventually(() => call('coder_check', { job_id: job.job_id }), value => value.status !== 'running');
  assert.equal(timedOut.status, 'timeout');
  const [saved] = JSON.parse(fs.readFileSync(state, 'utf8'));
  saved.status = 'running';
  delete saved.finished_at;
  fs.writeFileSync(state, JSON.stringify([saved]));
  const recovered = await openAgent().call('coder_check', { job_id: job.job_id, include_diff: false });
  assert.equal(recovered.status, 'failed');
  assert.match(recovered.reason, /重启/);
});

test('Codex 派单应用模型和档位默认值，保留沙箱和 stdin，并按本轮用量报告模型', async t => {
  const { root, repo, workbench, config, state, call } = fixture(t);
  const executable = path.join(root, 'codex-fixture.mjs');
  const originalCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = path.join(root, 'codex-home');
  t.after(() => {
    if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = originalCodexHome;
  });
  fs.writeFileSync(executable, `#!${process.execPath}
    import fs from 'node:fs';
    import path from 'node:path';
    let input = '';
    for await (const part of process.stdin) input += part;
    const args = process.argv.slice(2);
    const session = ${JSON.stringify(mockSession)};
    const folder = path.join(process.env.CODEX_HOME, 'sessions', '2026', '12', '09');
    fs.mkdirSync(folder, { recursive: true });
    const file = path.join(folder, 'rollout-test-' + session + '.jsonl');
    const record = model => JSON.stringify({
      type: 'token_usage_record', timestamp: new Date().toISOString(), payload: {model},
    }) + '\\n';
    if (!args.includes('resume')) {
      fs.appendFileSync(file, record(args.includes('--model') ? 'gpt-observed' : 'gpt-6.2-sol'));
    }
    console.log(JSON.stringify({type:'thread.started',thread_id:session}));
    console.log(JSON.stringify({args, input}));
  `, { mode: 0o700 });
  const agent = createAgent({ ...config, engines: { codex: { type: 'codex', command: executable } } }, { workbench });
  t.after(() => agent.close());
  async function invoke(task, settings, expectedOptions, expectedModel) {
    const job = await agent.call('coder_start', { project: 'demo', task, ...settings });
    assert.deepEqual(job.codex_options, expectedOptions);
    assert.equal(job.model, undefined);
    const done = await eventually(() => agent.call('coder_check', { job_id: job.job_id, tail_lines: 2 }), value => value.status !== 'running');
    assert.equal(done.status, 'done');
    assert.equal(done.resume_id, mockSession);
    assert.equal(done.model, expectedModel);
    assert.deepEqual(done.codex_options, expectedOptions);
    const saved = JSON.parse(fs.readFileSync(state, 'utf8')).find(item => item.job_id === job.job_id);
    assert.equal(saved.model, expectedModel);
    assert.deepEqual(saved.codex_options, expectedOptions);
    const result = JSON.parse(done.stdout.split('\n').at(-1));
    assert.match(result.input, /严禁执行 git commit 或 git push/);
    assert.ok(result.input.endsWith(task));
    assert.ok(!result.args.includes(task));
    return result.args;
  }
  const defaults = { reasoning_effort: 'high', service_tier: 'ultrafast' };
  const args = await invoke('修改测试项目\n保留这行', {}, defaults, 'gpt-6.2-sol');
  assert.equal(args[0], 'exec');
  assert.equal(args[args.indexOf('-C') + 1], fs.realpathSync(repo));
  assert.equal(args[args.indexOf('-s') + 1], 'workspace-write');
  assert.ok(args.includes('--json'));
  assert.ok(args.includes('--ignore-user-config'));
  assert.ok(args.includes('approval_policy="never"'));
  assert.ok(args.includes('sandbox_workspace_write.network_access=false'));
  assert.ok(!args.includes('--model'));
  assert.deepEqual(args.slice(-5), ['-c', 'model_reasoning_effort="high"', '-c', 'service_tier="ultrafast"', '-']);
  assert.deepEqual(await invoke('继续检查这个任务', { resume_id: mockSession }, defaults, undefined),
    [...args.slice(0, -1), 'resume', mockSession, '-']);
  const overrides = { model: 'gpt-6.2-astra', reasoning_effort: 'medium', service_tier: 'standard' };
  const alternative = await invoke('指定模型和档位', overrides, overrides, 'gpt-observed');
  assert.deepEqual(alternative.slice(-7), [
    '--model', 'gpt-6.2-astra', '-c', 'model_reasoning_effort="medium"', '-c', 'service_tier="default"', '-',
  ]);
  for (const [invalid, expected] of [
    [{ model: '--profile' }, /模型 ID/], [{ reasoning_effort: 'extreme' }, /推理档位/],
    [{ service_tier: 'turbo' }, /service_tier/], [{ model: fakeKey }, /sk-token/],
  ]) {
    await assert.rejects(() => agent.call('coder_start', { project: 'demo', task: '检查参数', ...invalid }), expected);
  }
  await assert.rejects(() => call('coder_start', { project: 'demo', task: '检查参数', engine: 'mock', model: 'gpt-6.2-sol' }), /仅适用于 Codex/);
});

test('Codex 只在白名单指定的当前分支获得本地提交权限', async t => {
  const { repo, config, workbench, root } = fixture(t);
  const executable = path.join(root, 'mock-codex-commit');
  fs.writeFileSync(executable, `#!${process.execPath}
    let input = '';
    for await (const part of process.stdin) input += part;
    console.log(JSON.stringify({ args: process.argv.slice(2), input }));
  `, { mode: 0o700 });
  const branch = 'codex/scan';
  git(repo, 'switch', '-c', branch);
  const agent = createAgent({
    ...config,
    projects: { ...config.projects, demo: { path: repo, allowCoder: true, commitBranch: branch } },
    engines: { codex: { type: 'codex', command: executable } },
  }, { workbench });
  t.after(() => agent.close());

  const list = await agent.call('repo_list');
  assert.equal(list.projects.find(project => project.alias === 'demo').commitBranch, branch);
  async function invocation() {
    const job = await agent.call('coder_start', { project: 'demo', task: '验收权限配置' });
    const done = await eventually(() => agent.call('coder_check', {
      job_id: job.job_id, tail_lines: 1, include_diff: false,
    }), result => result.status !== 'running');
    assert.equal(done.status, 'done');
    return JSON.parse(done.stdout);
  }
  const enabled = await invocation();
  assert.ok(enabled.args.includes('default_permissions="mini_mcp_commit"'));
  assert.ok(!enabled.args.includes('workspace-write'));
  const profile = enabled.args.find(arg => arg.startsWith('permissions.mini_mcp_commit='));
  assert.ok(profile.includes('network={enabled=false}'));
  const gitDir = path.join(fs.realpathSync(repo), '.git');
  for (const [name, access] of [['HEAD', 'read'], ['refs', 'read'], ['config', 'read'], [`refs/heads/${branch}`, 'write']]) {
    assert.ok(profile.includes(`${JSON.stringify(path.join(gitDir, name))} = "${access}"`));
  }
  assert.match(enabled.input, /门禁通过后再提交/);

  git(repo, 'switch', 'main');
  const disabled = await invocation();
  assert.ok(disabled.args.includes('workspace-write'));
  assert.ok(!disabled.args.includes('default_permissions="mini_mcp_commit"'));
  assert.match(disabled.input, /严禁执行 git commit 或 git push/);
});

test('本机原生 WSS 走隔离代理，拒绝第二实例，日志不含反连口令', async t => {
  const { root, workbench, config } = fixture(t);
  const local = http.createServer();
  const connected = once(local, 'connect').then(([request]) => request.url);
  local.on('connect', (_request, socket) => {
    // 本地返回固定响应，所有重试都不发送到公网。
    socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
  });
  local.listen(0, '127.0.0.1');
  await once(local, 'listening');
  t.after(() => local.close());
  const configFile = path.join(root, 'config.json');
  fs.writeFileSync(configFile, JSON.stringify(config), { mode: 0o600 });
  const endpoint = `http://127.0.0.1:${local.address().port}`;
  const env = { ...process.env, AI_WORKBENCH_DIR: workbench, NODE_USE_ENV_PROXY: '1',
    HTTPS_PROXY: endpoint, https_proxy: endpoint, HTTP_PROXY: endpoint, http_proxy: endpoint, NO_PROXY: '', no_proxy: '' };
  const args = [fileURLToPath(new URL('../agent/agent.mjs', import.meta.url)), '--config', configFile];
  const first = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(first, 'close');
  t.after(async () => { first.kill('SIGKILL'); await exited; });
  let logs = '';
  for (const stream of [first.stdout, first.stderr]) stream.on('data', data => { logs += data; });
  const controller = new AbortController();
  try {
    const target = await Promise.race([connected, delay(3000, null, { signal: controller.signal })]);
    assert.equal(target, 'worker.example.invalid:443');
    const second = spawnSync(process.execPath, args, { env, encoding: 'utf8', timeout: 2000 });
    assert.equal(second.status, 1);
    assert.match(second.stderr, /另一个 mini-mcp Agent 正在运行/);
    await eventually(() => logs, value => /关闭码 1006/.test(value));
    assert.ok(!logs.includes(config.agentKey));
    assert.doesNotMatch(logs, /worker\.example\.invalid|\?key=/);
    first.kill('SIGTERM');
    const [exit] = await exited;
    assert.equal(exit, 0);
    assert.equal(fs.existsSync(path.join(workbench, 'run', 'mini-mcp.lock')), false);
  } finally {
    controller.abort();
  }
});

test('长日志保留会话 ID 与正常内容，超长行只截断，跨窗口和私钥块按命中计数', async t => {
  const { root, workbench, config, state } = fixture(t);
  const script = path.join(root, 'long-output.mjs');
  const key = ['-----BEGIN ', 'PRIVATE KEY-----'].join('');
  const end = ['-----END ', 'PRIVATE KEY-----'].join('');
  const body = 'fixture-private-block-body';
  const late = 'outside-capture-' + 'Z'.repeat(280_000);
  fs.writeFileSync(script, `
    import { setTimeout as pause } from 'node:timers/promises';
    console.log(JSON.stringify({ details: 'E'.repeat(90_000), type:'thread.started',
      thread_id:${JSON.stringify(mockSession)} }));
    console.log('regular-' + 'a'.repeat(9000));
    console.log('plain-long-' + '文'.repeat(24_000));
    console.log('truncated-entirely-' + 'Y'.repeat(300_000));
    console.log('g'.repeat(32728) + ' AI' + 'za' + '0'.repeat(36) + ' '.repeat(40_000));
    process.stdout.write('B'.repeat(32764) + ' sk-');
    await pause(25);
    console.log('test-1234567890abcdefghij' + ' '.repeat(80_000));
    console.log(JSON.stringify({ details: ${JSON.stringify(late)} + ' api_key = "abcd1234efgh5678ijkl"' }));
    console.log('api_key = "' + 'X'.repeat(100_000) + '"');
    console.error(${JSON.stringify(late + ' ' + key)});
    console.error(${JSON.stringify(body)});
    console.error(${JSON.stringify(end)});
    console.error('stderr normal');
  `);
  const agent = createAgent({ ...config, engines: { mock: { type: 'command', command: process.execPath, args: [script] } } }, { workbench });
  t.after(() => agent.close());
  const job = await agent.call('coder_start', { project: 'demo', engine: 'mock', task: 'fixture' });
  const done = await eventually(() => agent.call('coder_check', { job_id: job.job_id, include_diff: false, tail_lines: 20 }), value => value.status !== 'running');
  assert.equal(done.status, 'done');
  assert.equal(done.resume_id, mockSession);
  const lines = done.stdout.split('\n');
  assert.match(lines[0], /^\{"details":"E+\[行过长已截断\]$/);
  assert.equal(lines[1], 'regular-' + 'a'.repeat(9000));
  assert.match(lines[2], /^plain-long-文+\[行过长已截断\]$/);
  assert.equal(lines[3], '[行过长已截断]');
  assert.match(lines[4], /\[行过长已截断\]$/);
  assert.deepEqual(lines.slice(5), Array(3).fill('[已隐藏疑似密钥行]'));
  assert.equal(done.redacted_count, 6);
  assert.match(done.stderr, /^(?:\[已隐藏疑似密钥行\]\n){3}stderr normal$/);
  const saved = fs.readFileSync(state, 'utf8');
  for (const forbidden of [fakeKey, body, 'abcd1234efgh5678ijkl', key]) assert.ok(!saved.includes(forbidden));
});

test('基线允许新仓库无 HEAD，并可完成超过旧截止时间的 Git 检查', async t => {
  const { root, repo, call } = fixture(t);
  git(repo, 'symbolic-ref', 'HEAD', 'refs/heads/unborn-fixture');
  const dir = path.join(root, 'commands');
  fs.mkdirSync(dir);
  const realGit = spawnSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).stdout.trim();
  assert.ok(path.isAbsolute(realGit));
  fs.writeFileSync(path.join(dir, 'git'), `#!${process.execPath}
    import { spawnSync } from 'node:child_process';
    import { setTimeout as pause } from 'node:timers/promises';
    const args = process.argv.slice(2);
    if (args.includes('--show-toplevel')) await pause(900);
    const result = spawnSync(${JSON.stringify(realGit)}, args, { stdio: 'inherit' });
    process.exitCode = result.status ?? 1;
  `, { mode: 0o700 });
  const previousPath = process.env.PATH;
  let job;
  try {
    process.env.PATH = dir + path.delimiter + previousPath;
    job = await call('coder_start', { project: 'demo', engine: 'mock', task: 'edit' });
  } finally {
    process.env.PATH = previousPath;
  }
  assert.equal(job.status, 'running');
  assert.equal(job.base_head, null);
  const done = await eventually(() => call('coder_check', { job_id: job.job_id }), value => value.status !== 'running');
  assert.equal(done.status, 'done');
  assert.equal(done.git.head, null);
});

test('只读目录上限为 120，文件默认 150 行且仍能显式读取 1000 行', async t => {
  const { repo, call } = fixture(t);
  for (let i = 0; i < 125; i++) fs.writeFileSync(path.join(repo, `file-${i}.txt`), 'fixture\n');
  fs.writeFileSync(path.join(repo, 'pages.txt'), Array.from({ length: 1001 }, (_, i) => `line-${i + 1}`).join('\n'));
  const tree = await call('repo_list', { project: 'demo' });
  assert.equal(tree.entries.length, 120);
  assert.equal(tree.truncated, true);
  const page = await call('file_read', { project: 'demo', path: 'pages.txt' });
  assert.equal(page.lines.length, 150);
  assert.equal(page.total_lines, 1001);
  const large = await call('file_read', { project: 'demo', path: 'pages.txt', offset: 2, limit: 1000 });
  assert.equal(large.lines.length, 1000);
  assert.equal(large.lines.at(-1).line, 1001);
  await assert.rejects(() => call('file_read', { project: 'demo', path: 'pages.txt', limit: 1001 }));
});

test('成功查询只附脱敏的最后模型消息，持久化后可重读并压缩两段 Git diff', async t => {
  const { root, repo, workbench, config, state, notices } = fixture(t);
  const script = path.join(root, 'message-output.mjs');
  const staged = Array.from({ length: 45 }, (_, i) => `staged ${i} ${'foo '.repeat(35)}`).join('\n') + '\n';
  const delta = Array.from({ length: 42 }, (_, i) => `delta ${i} ${'bar '.repeat(35)}`).join('\n') + '\n';
  const message = `最终回复\n${fakeKey}\n${'😀'.repeat(2400)}`;
  // 补丁必须由任务实际产生，不能把原有改动当作本次成果。
  fs.writeFileSync(path.join(repo, '.env'), 'DUMMY=private-fixture\n');
  fs.writeFileSync(script, `
    import fs from 'node:fs';
    import {execFileSync} from 'node:child_process';
    fs.writeFileSync('a\\tb.txt', ${JSON.stringify(staged)});
    execFileSync('git', ['add', 'a\\tb.txt']);
    fs.writeFileSync('a\\tb.txt', ${JSON.stringify(staged + delta)});
    const log = (type, text) => console.log(JSON.stringify({type:'item.completed',item:{type,text}}));
    log('agent_message', '早期模型回复');
    log('agent_message', ${JSON.stringify(message)});
    log('command_execution', '无关工具事件');
  `);
  const agent = createAgent({ ...config, engines: { mock: { type: 'command', command: process.execPath, args: [script] } } }, { workbench });
  t.after(() => agent.close());
  const job = await agent.call('coder_start', { project: 'demo', engine: 'mock', task: 'fixture' });
  const done = await eventually(() => agent.call('coder_check', { job_id: job.job_id }), value => value.status !== 'running');
  assert.equal(done.status, 'done');
  assert.ok(!Object.hasOwn(done, 'stdout') && !Object.hasOwn(done, 'stderr'));
  assert.match(done.last_message, /^最终回复\n\[已隐藏疑似密钥行\]\n😀+…\[已截断\]$/u);
  assert.ok(done.last_message.length <= 4000);
  assert.ok(!done.last_message.includes(fakeKey));
  assert.equal(JSON.parse(fs.readFileSync(state, 'utf8'))[0].last_message, done.last_message);
  assert.ok(!fs.readFileSync(state, 'utf8').includes(fakeKey));
  assert.ok(done.git.staged_diff.length + done.git.unstaged_diff.length <= 4000);
  assert.match(done.git.staged_diff, /已截断/);
  assert.match(done.git.unstaged_diff, /已截断/);
  assert.deepEqual(done.git.diff_stat, {
    files_changed: 1, insertions: 87, deletions: 0,
    files: [{ path: 'a\tb.txt', insertions: 87, deletions: 0 }], truncated: false,
  });
  const full = await agent.call('git_inspect', { project: 'demo', path: 'a\tb.txt', max_diff_chars: 20_000 });
  assert.match(full.unstaged_diff, /delta 41/);
  assert.match(full.staged_diff, /staged 44/);
  assert.deepEqual(notices, ['\x07mini-mcp 任务已完成，可回 Gemini 查结果']);
});

test('失败和超时默认返回 15 行脱敏尾部，显式 0 禁用日志，终端各响铃一次', async t => {
  const { call, notices } = fixture(t, { timeoutMs: 700 });
  for (const [task, status] of [['fail', 'failed'], ['expire', 'timeout']]) {
    const job = await call('coder_start', { project: 'demo', engine: 'mock', task });
    const args = { job_id: job.job_id, include_diff: false };
    const running = await call('coder_check', args);
    assert.ok(!Object.hasOwn(running, 'stdout'));
    const done = await eventually(() => call('coder_check', args), value => value.status !== 'running');
    assert.equal(done.status, status);
    const stdout = done.stdout.split('\n');
    const stderr = done.stderr.split('\n');
    assert.equal(stdout.length, 15);
    assert.equal(stderr.length, 15);
    assert.equal(stdout[0], 'out-6');
    assert.equal(stdout.at(-1), 'out-20');
    assert.equal(stderr.at(-1), '[已隐藏疑似密钥行]');
    assert.ok(!done.stderr.includes(fakeKey));
    const noTail = await call('coder_check', { ...args, tail_lines: 0 });
    assert.ok(!Object.hasOwn(noTail, 'stdout') && !Object.hasOwn(noTail, 'stderr'));
    const one = await call('coder_check', { ...args, tail_lines: 1 });
    assert.equal(one.stdout, 'out-20');
  }
  assert.deepEqual(notices, ['\x07mini-mcp 任务失败，可回 Gemini 查结果', '\x07mini-mcp 任务超时，可回 Gemini 查结果']);
});

test('跨 JSONL 消息的私钥块不会从 last_message 旁路返回', async t => {
  const { root, workbench, config, state } = fixture(t);
  const script = path.join(root, 'private-message.mjs');
  const body = 'fixture-private-continuation';
  const begin = ['-----BEGIN ', 'PRIVATE KEY-----'].join('');
  fs.writeFileSync(script, `
    for (const text of [${JSON.stringify(begin)}, ${JSON.stringify(body)}]) {
      console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text}}));
    }
  `);
  const agent = createAgent({ ...config, engines: { mock: { type: 'command', command: process.execPath, args: [script] } } }, { workbench });
  t.after(() => agent.close());
  const job = await agent.call('coder_start', { project: 'demo', engine: 'mock', task: 'fixture' });
  const done = await eventually(() => agent.call('coder_check', { job_id: job.job_id, include_diff: false }), value => value.status !== 'running');
  assert.equal(done.last_message, '[已隐藏疑似密钥行]');
  assert.ok(!fs.readFileSync(state, 'utf8').includes(body));
});

test('macOS 通知异步启动，只交付固定提示，启动错误不影响任务', { skip: process.platform !== 'darwin' }, async t => {
  const { call } = fixture(t);
  const originalSpawn = childProcess.spawn;
  const sent = [];
  const mocked = t.mock.method(childProcess, 'spawn', (command, args, options) => {
    if (command !== '/usr/bin/osascript') return originalSpawn(command, args, options);
    const invocation = { args, options, unref: false };
    sent.push(invocation);
    const child = new EventEmitter();
    child.unref = () => { invocation.unref = true; };
    queueMicrotask(() => child.emit('error', new Error('notification fixture')));
    return child;
  });
  syncBuiltinESMExports();
  const testContext = process.env.NODE_TEST_CONTEXT;
  const nodeEnv = process.env.NODE_ENV;
  try {
    delete process.env.NODE_TEST_CONTEXT;
    delete process.env.NODE_ENV;
    const job = await call('coder_start', { project: 'demo', engine: 'mock', task: 'edit' });
    const done = await eventually(() => call('coder_check', { job_id: job.job_id, include_diff: false }), value => value.status !== 'running');
    assert.equal(done.status, 'done');
    assert.deepEqual(sent, [{
      args: ['-e', 'display notification "mini-mcp 任务已完成，可回 Gemini 查结果"'],
      options: { stdio: 'ignore', detached: true },
      unref: true,
    }]);
    process.env.NODE_ENV = 'test';
    const second = await call('coder_start', { project: 'demo', engine: 'mock', task: 'edit' });
    await eventually(() => call('coder_check', { job_id: second.job_id, include_diff: false }), value => value.status !== 'running');
    assert.equal(sent.length, 1);
  } finally {
    if (testContext === undefined) delete process.env.NODE_TEST_CONTEXT;
    else process.env.NODE_TEST_CONTEXT = testContext;
    if (nodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = nodeEnv;
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
});

test('换对话提醒结合回传量和不同结果数，项目独立且活跃期间只提醒一次', async t => {
  const { repo, config, call } = fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const read = (project, file) => call('file_read', { project, path: file });
  for (let i = 0; i < 20; i++) {
    assert.equal((await call('repo_list', { project: 'demo', depth: 0 })).context_hint, undefined);
  }
  for (let i = 0; i < 12; i++) {
    fs.writeFileSync(path.join(repo, `medium-${i}.txt`), '文'.repeat(4000));
  }
  for (let i = 0; i < 11; i++) {
    assert.equal((await read('demo', `medium-${i}.txt`)).context_hint, undefined);
  }
  assert.equal((await read('demo', 'medium-10.txt')).context_hint, undefined);
  assert.equal((await call('repo_list')).context_hint, undefined);

  for (let i = 0; i < 3; i++) {
    fs.writeFileSync(path.join(config.projects.other.path, `large-${i}.txt`), '文'.repeat(30000));
  }
  assert.equal((await read('other', 'large-0.txt')).context_hint, undefined);
  assert.equal((await read('other', 'large-1.txt')).context_hint, undefined);
  assert.equal((await read('other', 'large-1.txt')).context_hint, undefined);
  assert.match((await read('other', 'large-2.txt')).context_hint, /开个新对话/);
  assert.match((await read('demo', 'medium-11.txt')).context_hint, /开个新对话/);
  assert.equal((await read('demo', 'medium-11.txt')).context_hint, undefined);
  now += 60 * 60_000 - 1;
  assert.equal((await read('demo', 'medium-11.txt')).context_hint, undefined);
  now += 60 * 60_000;
  for (let i = 0; i < 11; i++) {
    assert.equal((await read('demo', `medium-${i}.txt`)).context_hint, undefined);
  }
  assert.match((await read('demo', 'medium-11.txt')).context_hint, /开个新对话/);
});

test('只提示根目录中可以安全读取的项目地图，依次尝试两个文件名', async t => {
  const { root, repo, call } = fixture(t);
  const external = path.join(root, 'outside-map.txt');
  const first = path.join(repo, 'PROJECT_MAP.md');
  const fallback = path.join(repo, '项目活地图.md');
  fs.writeFileSync(external, 'outside fixture');
  fs.symlinkSync(external, first);
  assert.equal((await call('repo_list', { project: 'demo' })).map_file, undefined);
  fs.writeFileSync(fallback, '# 安全地图');
  assert.equal((await call('repo_list', { project: 'demo' })).map_file, '项目活地图.md');
  fs.unlinkSync(first);
  fs.writeFileSync(first, fakeKey);
  assert.equal((await call('repo_list', { project: 'demo' })).map_file, '项目活地图.md');
  fs.writeFileSync(first, '# 首选地图');
  assert.equal((await call('repo_list', { project: 'demo', depth: 0 })).map_file, 'PROJECT_MAP.md');
  assert.equal((await call('git_inspect', { project: 'demo' })).map_file, undefined);
});

test('小任务连续结束后无需换对话，跨重启保留最近三条脱敏项目摘要', async t => {
  const { root, workbench, config, state } = fixture(t);
  const script = path.join(root, 'recent-job.mjs');
  const childMessage = `已测试\n${fakeKey}\n${'🙂'.repeat(200)}`;
  fs.writeFileSync(script, `
    import { setTimeout as delay } from 'node:timers/promises';
    for await (const _ of process.stdin) {}
    await delay(100);
    console.log(JSON.stringify({type:'thread.started',thread_id:${JSON.stringify(mockSession)}}));
    console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:${JSON.stringify(childMessage)}}}));
  `);
  const settings = { ...config, engines: { mock: { type: 'command', command: process.execPath, args: [script] } } };
  const agent = createAgent(settings, { workbench });
  t.after(() => agent.close());
  const call = (name, args) => agent.call(name, args);
  const pathArg = { project: 'demo' };
  const begin = i => call('coder_start', { ...pathArg, engine: 'mock', task: `任务 ${i}\n${'🙂'.repeat(90)}\n不可落盘-超出摘要的内部细节` });
  const done = job => eventually(
    () => JSON.parse(fs.readFileSync(state, 'utf8')).find(row => row.job_id === job.job_id),
    row => row?.status === 'done',
  );

  await call('repo_list');
  const first = await begin(1);
  assert.deepEqual((await call('repo_list', pathArg)).recent_jobs, []);
  await done(first);
  assert.equal((await call('repo_list', pathArg)).context_hint, undefined);
  const second = await begin(2);
  await done(second);
  assert.equal((await call('git_inspect', pathArg)).context_hint, undefined);
  for (let i = 0; i < 12; i++) {
    assert.equal((await call('coder_check', { job_id: second.job_id, include_diff: false })).context_hint, undefined);
  }

  const third = await begin(3);
  assert.equal((await call('repo_list')).context_hint, undefined);
  await done(third);
  const fourth = await begin(4);
  await done(fourth);
  const result = await call('repo_list', pathArg);
  assert.equal(result.context_hint, undefined);
  assert.deepEqual(result.recent_jobs.map(row => row.job_id), [fourth.job_id, third.job_id, second.job_id]);
  const [summary] = result.recent_jobs;
  assert.deepEqual(Object.keys(summary).sort(), ['finished_at', 'job_id', 'last_message', 'resume_id', 'status', 'task']);
  assert.equal(summary.status, 'done');
  assert.equal(summary.resume_id, mockSession);
  assert.ok(summary.task.length <= 120 && summary.last_message.length <= 300);
  assert.match(summary.task, /^任务 4\n🙂+…\[已截断\]$/u);
  assert.match(summary.last_message, /^已测试\n\[已隐藏疑似密钥行\]\n🙂+…\[已截断\]$/u);
  assert.ok(Number.isFinite(Date.parse(summary.finished_at)));
  assert.deepEqual((await call('repo_list', { project: 'readonly' })).recent_jobs, []);
  assert.deepEqual((await call('git_inspect', { project: 'other' })).recent_jobs, []);

  const stored = fs.readFileSync(state, 'utf8');
  assert.ok(!stored.includes(fakeKey));
  assert.ok(!stored.includes('不可落盘-超出摘要的内部细节'));
  const restarted = createAgent(settings, { workbench });
  t.after(() => restarted.close());
  assert.deepEqual((await restarted.call('git_inspect', pathArg)).recent_jobs, result.recent_jobs);
});

test('多设备仅接受本机请求，运行中可找回任务，其他设备和项目不能读取、停止或续跑', async t => {
  const { call, config, workbench, openAgent, repo } = fixture(t, { multiDevice: true, deviceId: 'GY' });
  fs.writeFileSync(path.join(repo, 'mini-mcp.multi.json'), '{}');
  await assert.rejects(call('file_read', { device: 'GY', project: 'demo', path: 'mini-mcp.multi.json' }), /敏感/);
  const alt = createAgent({ ...config, deviceId: 'Wife' }, { workbench });
  t.after(() => alt.close());
  const args = { device: 'GY', project: 'demo', engine: 'mock', task: 'hold', mode: 'implement', request_id: 'fixture-hold' };
  await assert.rejects(call('repo_list'), /设备/);
  await assert.rejects(call('coder_start', { ...args, device: 'Wife' }), /设备/);
  const job = await call('coder_start', args);
  const query = { device: 'GY', job_id: job.job_id };
  const project = { device: 'GY', project: 'demo' };
  assert.equal((await call('repo_list', project)).active_jobs[0].job_id, job.job_id);
  assert.equal((await call('git_inspect', project)).active_jobs[0].job_id, job.job_id);
  assert.deepEqual((await call('repo_list', { ...project, project: 'other' })).active_jobs, []);
  for (const name of ['coder_check', 'coder_stop']) {
    await assert.rejects(call(name, { ...query, device: 'Wife' }), /设备/);
    await assert.rejects(alt.call(name, { ...query, device: 'Wife' }), /任务不存在/);
  }
  assert.equal((await call('coder_check', query)).status, 'running');
  assert.equal((await call('coder_stop', query)).status, 'stopped');
  const edit = await call('coder_start', { ...args, request_id: 'fixture-edit', task: 'edit with session' });
  await eventually(() => call('coder_check', { ...query, job_id: edit.job_id }), value => value.status === 'done');
  assert.deepEqual((await call('repo_list', project)).active_jobs, []);
  const other = createAgent({ ...config, deviceId: 'Wife' }, { workbench });
  t.after(() => other.close());
  assert.deepEqual((await other.call('repo_list', { ...project, device: 'Wife' })).recent_jobs, []);
  await assert.rejects(other.call('coder_start', { ...args, device: 'Wife', resume_id: mockSession }), /未绑定/);
  assert.equal((await openAgent().call('repo_list', project)).recent_jobs[0].job_id, edit.job_id);
});

test('两台 Mac 配对仅输出摘要，配置独立且可重复，旧权限原样保留，登录项无密钥', t => {
  const root = fs.mkdtempSync('/tmp/mini-mcp-pair-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const setup = fileURLToPath(new URL('../agent/setup.mjs', import.meta.url));
  const run = (dir, args, proxy = 'http://127.0.0.1:1234') => spawnSync(process.execPath, [setup, ...args], {
    encoding: 'utf8', env: { ...process.env, AI_WORKBENCH_DIR: dir, HTTPS_PROXY: proxy, https_proxy: '' },
  });
  const workerUrl = 'https://worker.example.invalid';
  const previous = { workerUrl, deviceToken: 'old-value', limits: { diff: 2200 }, projects: { demo: { path: root, allowCoder: false } } };
  fs.writeFileSync(path.join(root, 'mini-mcp.json'), text(previous));
  const a = run(root, ['pair', 'GY', '--from-current']);
  assert.equal(a.status, 0, a.stderr);
  const file = path.join(root, 'mini-mcp.multi.json');
  const config = JSON.parse(fs.readFileSync(file));
  assert.equal(mode(file), 0o600);
  assert.equal(config.multiDevice, true);
  assert.deepEqual(config.projects, previous.projects);
  assert.deepEqual(config.limits, previous.limits);
  assert.equal(config.deviceToken, undefined);
  assert.equal(fs.readFileSync(path.join(root, 'mini-mcp.json'), 'utf8'), text(previous));
  assert.deepEqual(JSON.parse(a.stdout), { deviceId: 'GY', keyHash: createHash('sha256').update(config.agentKey).digest('hex') });
  assert.equal(run(root, ['pair', 'GY', '--from-current']).stdout, a.stdout);
  assert.equal(run(root, ['pair', 'Wife', workerUrl]).status, 1);
  const dir = path.join(root, 'second & test');
  const b = run(dir, ['pair', 'Wife', workerUrl]);
  assert.equal(b.status, 0, b.stderr);
  const registry = input => spawnSync(process.execPath, [setup, 'registry'], { input, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(registry(a.stdout + b.stdout).stdout), [JSON.parse(a.stdout), JSON.parse(b.stdout)]);
  assert.equal(registry(a.stdout + a.stdout).status, 1);
  const bad = registry(text(config));
  assert.equal(bad.status, 1);
  assert.ok(!(bad.stdout + bad.stderr).includes(config.agentKey));
  assert.notEqual(JSON.parse(a.stdout).keyHash, JSON.parse(b.stdout).keyHash);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'mini-mcp.multi.json'))).projects, {});
  const plist = run(dir, ['login-plist']);
  assert.equal(plist.status, 0, plist.stderr);
  assert.match(plist.stdout, /second &amp; test/);
  assert.match(plist.stdout, /NODE_USE_ENV_PROXY/);
  assert.ok(!plist.stdout.includes(JSON.parse(fs.readFileSync(path.join(dir, 'mini-mcp.multi.json'))).agentKey));
  if (process.platform === 'darwin') {
    const result = spawnSync('plutil', ['-lint', '-'], { input: plist.stdout, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stdout);
  }
  const invalid = run(root, ['login-plist'], 'http://user:private-fixture@127.0.0.1:1234');
  assert.equal(invalid.status, 1);
  assert.doesNotMatch(invalid.stderr + invalid.stdout, /private-fixture/);
});

test('同一台电脑两个不同项目可以并行派单，同一仓库的别名仍共用执行锁', async t => {
  const { config, workbench } = fixture(t);
  const agent = createAgent({ ...config, multiDevice: true, deviceId: 'GY',
    projects: { ...config.projects, mirror: config.projects.demo } }, { workbench });
  t.after(() => agent.close());
  const call = (name, args) => agent.call(name, { ...args, device: 'GY' });
  const start = project => call('coder_start', { project, engine: 'mock', task: 'hold', mode: 'implement', request_id: 'fixture-' + project });
  const [a, b] = await Promise.all([start('demo'), start('other')]);
  assert.notEqual(a.job_id, b.job_id);
  await assert.rejects(start('mirror'), /已有执行中的任务/);
  assert.equal((await call('coder_stop', { job_id: a.job_id })).stopped, true);
  assert.equal((await call('coder_check', { job_id: b.job_id })).status, 'running');
  assert.equal((await call('coder_stop', { job_id: b.job_id })).stopped, true);
});

test('2.1 请求号去重、改参拒绝、重启对账、任务淘汰后仍防重放', async t => {
  const { call, openAgent, workbench, repo } = fixture(t, { multiDevice: true, deviceId: 'GY' });
  const base = { device: 'GY', project: 'demo', task: 'edit', mode: 'implement', engine: 'mock', request_id: 'request-abc-123' };
  const byRequest = { device: 'GY', request_id: base.request_id };
  const send = (extra = {}) => call('coder_start', { ...base, ...extra });
  await assert.rejects(send({ mode: undefined }), /mode/);
  await assert.rejects(send({ request_id: undefined }), /request_id/);
  await assert.rejects(send({ request_id: fakeKey }), /sk-token/);
  await assert.rejects(send({ contract: fakeKey }), /sk-token/);
  await assert.rejects(send({ mode: 'research' }), /只读沙箱/);
  const [first, second] = await Promise.all([send(), send()]);
  assert.equal(second.job_id, first.job_id);
  assert.equal(second.replayed, true);
  await assert.rejects(send({ task: 'hold' }), /改参/);
  await assert.rejects(call('coder_check', { ...byRequest, job_id: first.job_id }), /只提供/);
  const done = await eventually(() => call('coder_check', byRequest), result => result.status !== 'running');
  assert.equal(done.status, 'done');
  assert.equal(done.workspace_drift, false);
  assert.match(done.git.unstaged_diff, /mock-change/);
  assert.equal((await send()).replayed, true);
  fs.writeFileSync(path.join(repo, 'second.txt'), 'later edit\n');
  const restarted = openAgent();
  const saved = await restarted.call('coder_check', byRequest);
  assert.deepEqual(saved.git, done.git);
  assert.equal(saved.workspace_drift, true);
  assert.match(saved.warning, /漂移/);
  assert.equal((await restarted.call('coder_start', base)).job_id, first.job_id);
  const dir = path.join(workbench, 'run');
  const state = path.join(dir, fs.readdirSync(dir).find(s => s.startsWith('mini-mcp-jobs-')));
  const [row] = JSON.parse(fs.readFileSync(state));
  row.git.unstaged_diff = '+api_key = "abcd1234efgh5678ijkl"';
  fs.writeFileSync(state, text([row]));
  const rescanned = await openAgent().call('coder_check', byRequest);
  assert.equal(rescanned.git, undefined);
  assert.match(rescanned.diff_error, /隐藏/);
  row.status = 'running';
  fs.writeFileSync(state, text([row]));
  assert.equal((await openAgent().call('coder_check', byRequest)).status, 'unknown');
  fs.writeFileSync(state, '[]');
  const expired = openAgent();
  await assert.rejects(expired.call('coder_start', base), /禁止重复执行/);
  await assert.rejects(expired.call('coder_check', byRequest), /状态未知/);
});

test('2.1 三个只读模式不复用会话，实施才可写，真实命令事件、重大分歧和限额可核对', async t => {
  const { root, config, workbench, notices, repo } = fixture(t);
  const command = path.join(root, 'fake-codex');
  const trace = path.join(root, 'trace');
  fs.writeFileSync(command, `#!${process.execPath}
    import fs from 'node:fs';
    let task = '';
    for await (const part of process.stdin) task += part;
    fs.writeFileSync(${JSON.stringify(trace)}, JSON.stringify({input:task, args:process.argv.slice(2)}));
    const item = data => console.log(JSON.stringify({type:'item.completed',item:data}));
    item({type:'command_execution',command:'node --test',exit_code:2});
    item({type:'command_execution',command:'echo ${fakeKey}',exit_code:0});
    item({type:'command_execution',command:'echo ${config.agentKey}',exit_code:0});
    const head = task.endsWith('critique') ? 'NEEDS_DECISION\\n兼容性冲突' : '结果';
    item({type:'agent_message',text:head + '文'.repeat(5000) + '\\n未验证：物理机'});
  `, { mode: 0o700 });
  const agent = createAgent({ ...config, multiDevice: true, deviceId: 'GY',
    projects: { demo: { path: repo, allowCoder: true, commitBranch: 'main' } },
    engines: { codex: { type: 'codex', command } },
  }, { workbench });
  t.after(() => agent.close());
  const start = { device: 'GY', project: 'demo', contract: '范围仅限 demo，不得发布，验证应跑单测' };
  await assert.rejects(agent.call('coder_start', { ...start, mode: 'review', task: 'review',
    resume_id: mockSession, request_id: 'no-resume' }), /独立/);
  for (const mode of ['research', 'critique', 'review', 'implement']) {
    const request_id = 'check-' + mode;
    await agent.call('coder_start', { ...start, task: mode, mode, request_id });
    const result = await eventually(() => agent.call('coder_check', { device: 'GY', request_id }), row => row.status !== 'running');
    assert.equal(result.mode, mode);
    assert.equal(result.status, mode === 'critique' ? 'needs_decision' : 'done');
    assert.equal(result.checks[0].command, 'node --test');
    assert.equal(result.checks[0].exit_code, 2);
    assert.match(result.checks[1].command, /隐藏/);
    assert.match(result.checks[2].command, /隐藏/);
    assert.ok(!text(result).includes(config.agentKey));
    const run = path.join(workbench, 'run');
    const saved = fs.readdirSync(run).find(name => /^mini-mcp-jobs-.*json$/.test(name));
    assert.ok(!fs.readFileSync(path.join(run, saved), 'utf8').includes(config.agentKey));
    assert.equal(result.unverified, '物理机');
    assert.ok(result.last_message.length <= (mode === 'implement' ? 1500 : 2500));
    assert.equal(result.summary_truncated, true);
    assert.equal(result.stdout, undefined);
    const { args, input } = JSON.parse(fs.readFileSync(trace));
    assert.equal(args[args.indexOf('-s') + 1], mode === 'implement' ? 'workspace-write' : 'read-only');
    assert.ok(!args.includes('default_permissions="mini_mcp_commit"'));
    assert.match(input, /严禁执行 git commit 或 git push/);
    assert.ok(input.includes(start.contract));
    if (mode !== 'implement') assert.match(input, /只读/);
  }
  assert.equal(notices.filter(line => line.includes('需要决策')).length, 1);
});

test('2.1 反重力接班期间拒绝同仓派单，end 后可再次派单', async t => {
  const { call, config, root, workbench } = fixture(t, { multiDevice: true, deviceId: 'GY', agentKey: 'a'.repeat(64) });
  const args = { device: 'GY', project: 'demo', mode: 'implement', task: 'edit', engine: 'mock', request_id: 'app-before' };
  const job = await call('coder_start', args);
  const query = { device: 'GY', job_id: job.job_id };
  const filename = path.join(root, 'paired.json');
  fs.writeFileSync(filename, text(config), { mode: 0o600 });
  const cli = action => spawnSync(process.execPath,
    [fileURLToPath(new URL('../agent/handoff.mjs', import.meta.url)), action, job.job_id, '--config', filename],
    { encoding: 'utf8', env: { ...process.env, AI_WORKBENCH_DIR: workbench } });
  await eventually(() => call('coder_check', query), row => row.status !== 'running');
  const begin = cli('begin');
  assert.equal(begin.status, 0, begin.stderr);
  const next = { ...args, request_id: 'app-after' };
  await assert.rejects(call('coder_start', next), /占用/);
  assert.equal(cli('end').status, 0);
  assert.equal((await call('coder_start', next)).status, 'running');
});

test('2.1 主进程先退出时等待同组子进程停止，再保存差异和释放占用', async t => {
  const { root, call, repo, workbench } = fixture(t, { multiDevice: true, deviceId: 'GY' });
  fs.writeFileSync(path.join(root, 'mock.mjs'), `
    import { spawn } from 'node:child_process';
    spawn(process.execPath, ['-e', \`
      const fs = require('node:fs');
      process.on('SIGTERM', () => setTimeout(() => fs.writeFileSync('late.txt','late-write'), 100));
      fs.writeFileSync('ready.txt', String(process.pid));
      setTimeout(() => process.exit(0), 5000);
    \`], { stdio: 'ignore' });
    setInterval(() => {}, 10000);
  `);
  const device = 'GY';
  const row = await call('coder_start', { device, project: 'demo', engine: 'mock', mode: 'implement',
    task: 'run', request_id: 'stop-group' });
  const ready = path.join(repo, 'ready.txt');
  await eventually(() => fs.existsSync(ready), Boolean);
  const child = Number(fs.readFileSync(ready, 'utf8'));
  const query = { device, job_id: row.job_id };
  assert.equal((await call('coder_stop', query)).status, 'stopped');
  assert.throws(() => process.kill(child, 0), { code: 'ESRCH' });
  const result = await call('coder_check', query);
  assert.equal(result.workspace_drift, false);
  assert.match(result.git.unstaged_diff, /late-write/);
  assert.ok(!fs.readdirSync(path.join(workbench, 'run')).some(name => name.startsWith('mini-mcp-writer-')));
});

test('显式目录模式可写父目录和非 Git 子目录，只读模式保留沙箱，显式 Git 模式仍需 Git', async t => {
  const { root, config, workbench, openAgent } = fixture(t, { multiDevice: true, deviceId: 'desk' });
  const parent = path.join(root, 'parent');
  fs.mkdirSync(path.join(parent, 'nested'), { recursive: true });
  const command = path.join(root, 'fake-cli');
  const trace = path.join(root, 'trace');
  fs.writeFileSync(command, `#!${process.execPath}
    import fs from 'node:fs';
    const args = process.argv.slice(2);
    let prompt = '';
    for await (const data of process.stdin) prompt += data;
    fs.writeFileSync(${JSON.stringify(trace)}, JSON.stringify({ args, prompt, cwd: process.cwd() }));
    if (args[args.indexOf('-s')+1] === 'workspace-write') {
      fs.writeFileSync('written.txt','parent');
      fs.writeFileSync('nested/written.txt','child');
    }
    console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'ok'}}));
  `, { mode: 0o700 });
  config.engines.codex = { type: 'codex', command };
  config.projects = {
    parent: { path: parent, allowCoder: true, workspace: true },
    plain: { path: parent, allowCoder: true, workspace: false },
    read: { path: parent, allowCoder: false, workspace: true },
    forbidden: { path: root, allowCoder: true, workspace: true },
  };
  const a = openAgent();
  const args = { device: 'desk', project: 'parent' };
  const start = (project, mode = 'implement') => a.call('coder_start', {
    ...args, project, mode, task: 'only this folder', request_id: 'request-' + project + '-' + mode,
  });
  const list = await a.call('repo_list', { device: 'desk' });
  assert.equal(list.projects[0].workspace, true);
  assert.equal((await a.call('repo_list', args)).allowCoder, true);
  assert.equal((await a.call('git_inspect', args)).head, null);
  await assert.rejects(a.call('git_inspect', { ...args, path: '../outside' }), /越界/);
  await assert.rejects(start('read'), /allowCoder/);
  await assert.rejects(start('plain'), /Git/);
  await assert.rejects(start('forbidden'), /配置/);
  for (const mode of ['review', 'implement']) {
    const job = await start('parent', mode);
    const done = await eventually(() => a.call('coder_check', { device: 'desk', job_id: job.job_id }), v => v.status !== 'running');
    assert.equal(done.status, 'done');
    assert.equal(done.base_head, null);
    assert.equal(done.workspace, true);
    assert.equal(done.workspace_drift, null);
    assert.equal(done.evidence_incomplete, true);
    assert.match(done.diff_error, /子仓库/);
    assert.equal(done.git, undefined);
    const { args, prompt, cwd } = JSON.parse(fs.readFileSync(trace));
    assert.equal(cwd, fs.realpathSync(parent));
    assert.ok(args.includes('--skip-git-repo-check'));
    assert.equal(args[args.indexOf('-s') + 1], mode === 'review' ? 'read-only' : 'workspace-write');
    assert.match(prompt, /不对父目录执行 git init/);
    if (mode === 'review') assert.ok(!fs.existsSync(path.join(parent, 'written.txt')));
  }
  assert.equal(fs.readFileSync(path.join(parent, 'written.txt'), 'utf8'), 'parent');
  assert.equal(fs.readFileSync(path.join(parent, 'nested/written.txt'), 'utf8'), 'child');
  assert.ok(!fs.existsSync(path.join(parent, '.git')));
});

test('父目录任务与已登记子仓库互斥，子仓库独立派单仍有 Git 证据', async t => {
  const { root, config, workbench, openAgent } = fixture(t, { multiDevice: true, deviceId: 'desk' });
  const parent = path.join(root, 'workspace');
  fs.mkdirSync(parent);
  const repo = repoAt(parent, 'sub');
  const command = path.join(root, 'cli');
  fs.writeFileSync(command, `#!${process.execPath}
    import fs from 'node:fs';
    let prompt = '';
    for await (const data of process.stdin) prompt += data;
    if (prompt.endsWith('hold')) setInterval(() => {}, 1000);
    else {
      if (process.argv.includes('--skip-git-repo-check')) process.exit(3);
      fs.appendFileSync('code.txt', 'child-change');
    }
  `, { mode: 0o700 });
  config.engines.codex = { type: 'codex', command };
  config.projects = { parent: { path: parent, allowCoder: true }, child: { path: repo, allowCoder: true } };
  const a = openAgent();
  const start = (project, counter, task = 'hold') => a.call('coder_start', {
    device: 'desk', project, mode: 'implement', task, request_id: 'request-' + counter,
  });
  for (const [one, two] of [['parent','child'], ['child','parent']]) {
    const job = await start(one, one);
    await assert.rejects(start(two, 'blocked-' + two), /执行中/);
    assert.ok((await a.call('coder_stop', { device: 'desk', job_id: job.job_id })).stopped);
  }
  const job = await start('child', 'edit', 'edit');
  const result = await eventually(() => a.call('coder_check', { device: 'desk', job_id: job.job_id }), v => v.status !== 'running');
  assert.equal(result.status, 'done');
  assert.match(result.git.unstaged_diff, /child-change/);
  assert.equal(result.workspace_drift, false);
});

test('自动识别普通文件夹，可独立授予只读评审，拒绝写入、续跑和无沙箱引擎', async t => {
  const { config, openAgent, root, repo } = fixture(t, { multiDevice: true, deviceId: 'desk' });
  const folder = path.join(root, 'ordinary');
  fs.mkdirSync(folder);
  const trace = path.join(root, 'trace');
  const command = path.join(root, 'cli');
  fs.writeFileSync(command, `#!${process.execPath}
    import fs from 'node:fs';
    for await (const chunk of process.stdin) {}
    fs.writeFileSync(${JSON.stringify(trace)}, JSON.stringify(process.argv.slice(2)));
  `, { mode: 0o700 });
  config.engines.codex = { type: 'codex', command };
  config.projects = {
    folder: { path: folder, allowReview: true },
    code: { path: repo, allowCoder: false, allowReview: true },
    browse: { path: repo },
  };
  const a = openAgent();
  const device = 'desk';
  const list = await a.call('repo_list', { device });
  assert.deepEqual(list.projects.map(p => [p.access, p.allowCoder, !!p.workspace, p.engines]), [
    ['review', false, true, ['codex']], ['review', false, false, ['codex']], ['read', false, false, []],
  ]);
  for (const project of ['folder', 'code']) {
    const start = opts => a.call('coder_start', {
      device, project, mode: 'review', task: 'read only', request_id: 'request-' + project, ...opts,
    });
    assert.equal((await a.call('repo_list', { project, device })).access, 'review');
    await assert.rejects(start({ mode: 'implement' }), /未授权写入/);
    await assert.rejects(start({ engine: 'mock' }), /沙箱/);
    await assert.rejects(start({ resume_id: mockSession }), /resume_id/);
    assert.equal(fs.existsSync(trace), false);
    const job = await start({});
    const done = await eventually(() => a.call('coder_check', { device, job_id: job.job_id }), v => v.status !== 'running');
    assert.equal(done.status, 'done');
    const args = JSON.parse(fs.readFileSync(trace));
    assert.equal(args[args.indexOf('-s') + 1], 'read-only');
    assert.equal(args.includes('--skip-git-repo-check'), project === 'folder');
    fs.unlinkSync(trace);
  }
  await assert.rejects(a.call('coder_start', {
    device, project: 'browse', mode: 'research', task: 'check', request_id: 'request-browse',
  }), /仅可浏览/);
});

test('握手和心跳超时不依赖 close，旧连接不能派单，设备替换停止重试', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1000 });
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  const sockets = [];
  class Socket extends EventEmitter {
    static OPEN = 1;
    constructor() { super(); sockets.push(this); }
    addEventListener(...args) { this.on(...args); }
    open() { this.readyState = 1; this.emit('open'); }
    send() {}
    close() {} // 代理卡住，不返回关闭事件
  }
  let calls = 0;
  const states = [];
  const stop = connect({ multiDevice: true }, { call() { calls++; } }, new URL('wss://example.invalid'), Socket, state => states.push(state));
  t.after(stop);
  const tick = ms => t.mock.timers.tick(ms);
  tick(15000);
  tick(1600);
  assert.equal(sockets.length, 2);
  sockets[1].open();
  for (let i = 0; i < 3; i++) tick(10000);
  tick(2600);
  assert.equal(sockets.length, 3);
  sockets[2].open();
  assert.equal(states.at(-1), 'connecting');
  sockets[1].emit('message', { data: '{"type":"pong"}' });
  assert.equal(states.at(-1), 'connecting');
  sockets[2].emit('message', { data: '{"type":"pong"}' });
  assert.equal(states.at(-1), 'online');
  sockets[1].emit('message', { data: JSON.stringify({ id: 'old', tool: 'coder_start' }) });
  sockets[1].emit('close', { code: 1006 });
  assert.equal(calls, 0);
  tick(5000);
  assert.equal(sockets.length, 3);
  sockets[2].emit('close', { code: 4000 });
  assert.equal(states.at(-1), 'conflict');
  tick(60000);
  assert.equal(sockets.length, 3);
});

test('只读别名按哈希分页还原历史补丁，不混入工作区，敏感路径过滤，先扫描后分页', async t => {
  const { call, repo } = fixture(t);
  const inspect = (commit, opts) => call('git_inspect', { project: 'readonly', commit, ...opts });
  const id = git(repo, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(repo, 'code.txt'), 'dirty');
  const first = await inspect(id.slice(0, 8), { max_diff_chars: 20 });
  assert.equal(first.commit, id);
  assert.deepEqual(first.parents, []);
  assert.equal(first.excluded_count, 1);
  assert.equal(first.next_offset, 20);
  const last = await inspect(id, { offset: first.next_offset });
  assert.equal(last.next_offset, null);
  assert.equal((first.commit_diff + last.commit_diff).trim(), git(repo, 'show', '--format=', id, '--', 'code.txt'));
  const stat = await inspect(id, { include_diff: false });
  assert.equal(stat.diff_stat.insertions, 3);
  assert.equal(stat.commit_diff, undefined);
  for (const bad of ['HEAD', '--help', '1234567..abcdef0', 'abcd']) await assert.rejects(inspect(bad), /哈希/);
  fs.writeFileSync(path.join(repo, 'code.txt'), 'secret ' + fakeKey);
  git(repo, 'add', 'code.txt');
  const unsafe = git(repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    'commit-tree', git(repo, 'write-tree'), '-p', id, '-m', 'test');
  await assert.rejects(inspect(unsafe, { max_diff_chars: 1 }), /疑似密钥/);
});

test('只读项目支持双点与三点比较、历史文件、逐行来源、跟随改名和清单', async t => {
  const { call, repo } = fixture(t);
  const inspect = (view, opts = {}) => call('git_inspect', { project: 'readonly', view, ...opts });
  const start = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'tag', 'v1', start);
  const make = (name, value) => {
    fs.writeFileSync(path.join(repo, 'code.txt'), value);
    git(repo, 'add', 'code.txt');
    const id = git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit-tree',
      git(repo, 'write-tree'), '-p', start, '-m', name);
    git(repo, 'update-ref', 'refs/heads/' + name, id);
    return id;
  };
  const left = make('left', 'A\n');
  const right = make('right', '😀B\n');
  for (const view of ['compare', 'merge_base']) {
    const result = await inspect(view, { base: 'left', ref: 'right' });
    assert.equal(result.base, view === 'compare' ? left : start);
    assert.equal(result.revision, right);
    assert.equal(result.commit_diff.trim(), git(repo, 'diff', result.base, right));
  }
  const opts = { path: 'code.txt', ref: 'right' };
  const first = await inspect('file', { ...opts, max_diff_chars: 1 });
  assert.equal(first.text, '😀');
  assert.equal((await inspect('file', { ...opts, offset: first.next_offset })).text, 'B\n');
  assert.match((await inspect('blame', opts)).text, new RegExp('1 ' + right + ' 😀B'));
  git(repo, 'mv', 'code.txt', 'new.txt');
  const renamed = git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'commit-tree', git(repo, 'write-tree'), '-p', right, '-m', 'rename');
  assert.ok((await inspect('history', { ref: renamed, path: 'new.txt' })).text.includes(right));
  assert.match((await inspect('branches')).text, /refs\/heads\/right/);
  assert.match((await inspect('tags')).text, /refs\/tags\/v1/);
  assert.equal((await inspect('stash')).text, '');
  const worktrees = (await inspect('worktrees')).text;
  assert.ok(worktrees.includes(start) && !worktrees.includes(repo));
  await assert.rejects(inspect('file', { path: '.env' }), /敏感/);
  await assert.rejects(inspect('file', { ...opts, ref: '--help' }), /分支/);
  await assert.rejects(inspect('compare', { base: 'HEAD~1' }), /分支/);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), start);
});

test('本地提交只接受已审查的指定文件，旧快照、分支不符、敏感文件和重复请求不写入', async t => {
  const { repo, config, openAgent } = fixture(t, { multiDevice: true, deviceId: 'desk' });
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'config', 'commit.gpgSign', 'false');
  config.projects.demo.maintainer = true;
  config.engines.codex = { type: 'codex', command: '/not-used' };
  const agent = openAgent();
  const target = { project: 'demo', device: 'desk' };
  const inspect = () => agent.call('git_inspect', target);
  const start = opts => agent.call('coder_start', { ...target, mode: 'local_commit', task: 'docs: update',
    commit_branch: 'main', commit_files: 'note.md', request_id: 'commit-001', ...opts });
  const original = git(repo, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(repo, 'code.txt'), 'unrelated');
  git(repo, 'add', 'code.txt');
  fs.writeFileSync(path.join(repo, 'note.md'), 'first');
  const old = await inspect();
  fs.writeFileSync(path.join(repo, 'note.md'), 'second');
  await assert.rejects(start({ snapshot: old.snapshot }), /快照/);
  const { snapshot } = await inspect();
  await assert.rejects(start({ snapshot, commit_branch: 'other' }), /分支/);
  await assert.rejects(start({ snapshot, commit_files: '.env' }), /过滤/);
  await assert.rejects(start({ snapshot, project: 'other' }), /维护权限/);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), original);
  const job = await start({ snapshot });
  const done = await eventually(() => agent.call('coder_check', { device: 'desk', job_id: job.job_id }), j => j.status !== 'running');
  assert.equal(done.status, 'done');
  assert.equal(done.commit_id, git(repo, 'rev-parse', 'HEAD'));
  assert.equal(git(repo, 'show', '--format=', '--name-only', 'HEAD'), 'note.md');
  assert.equal(git(repo, 'diff', '--cached', '--name-only'), 'code.txt');
  assert.equal((await start({ snapshot })).replayed, true);
  assert.equal(git(repo, 'rev-parse', 'HEAD^'), original);
});

test('预检、联网和规模按项目生效，配置热更新下调权限，不误启动模型', async t => {
  const { liveAgent } = await import('../agent/agent.mjs');
  const { root, workbench, config } = fixture(t, { multiDevice: true, deviceId: 'desk' });
  const command = path.join(root, 'cli');
  const file = path.join(root, 'config');
  const trace = path.join(root, 'args');
  fs.writeFileSync(command, `#!${process.execPath}
    import fs from 'node:fs';
    for await (const part of process.stdin) {}
    fs.writeFileSync(${JSON.stringify(trace)}, JSON.stringify(process.argv));
  `, { mode: 0o700 });
  config.engines.codex = { type: 'codex', command };
  const write = () => fs.writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  write();
  const a = liveAgent(structuredClone(config), file, { workbench });
  t.after(() => a.close());
  const target = { project: 'demo', device: 'desk' };
  const start = opts => a.call('coder_start', { ...target, mode: 'implement', task: 'test', size: 'complex', request_id: 'test-net-0001', ...opts });
  const missing = 'mini-mcp-no-such-tool';
  const cap = (await a.call('repo_list', { ...target, requires: 'git,' + missing })).capabilities;
  assert.deepEqual(cap.missing_tools, [missing]);
  await assert.rejects(start({ requires: missing }), /缺少验证工具/);
  await assert.rejects(start({ task: '先本地提交文档，再开发' }), /local_commit/);
  await assert.rejects(start({ network: 'online' }), /未授权/);
  assert.equal(fs.existsSync(trace), false);
  config.projects.demo.network = 'online';
  write();
  assert.equal((await a.call('repo_list', target)).capabilities.network, 'online');
  await assert.rejects(start({ network: 'online', mode: 'review' }), /不支持联网/);
  const job = await start({ network: 'online' });
  assert.equal(job.runtime.timeout_ms, 3600000);
  assert.equal(job.codex_options.service_tier, 'standard');
  delete config.projects.demo.network;
  config.projects.demo.allowCoder = false;
  write();
  assert.throws(() => start({}), /等待/);
  const result = await eventually(() => a.call('coder_check', { device: 'desk', job_id: job.job_id }), j => j.status !== 'running');
  assert.equal(result.status, 'done');
  assert.match(fs.readFileSync(trace, 'utf8'), /network_access=true/);
  await assert.rejects(start({}), /浏览/);
  fs.writeFileSync(file, '{');
  assert.throws(() => start({}), /配置/);
});

test('短等待直接回传完成与失败，不吐日志、不重复提醒', async t => {
  const {call, notices} = fixture(t, {waitSeconds: 12, engines: {
    mock: {type: 'command', command: '/bin/sh', args: ['-c', 'task=$(cat); echo example; echo diagnostic >&2; if [ "$task" = fail ]; then exit 2; fi']},
  }});
  for (const [task,status,code] of [['edit','done',0],['fail','failed',2]]) {
    const result = await call('coder_start', {project:'demo',engine:'mock',task});
    assert.equal(result.status,status);
    assert.equal(result.exit_code,code);
    for (const key of ['stdout','stderr','git']) assert.equal(result[key],undefined);
    assert.match(notices.at(-1),/耗时 \d+ 秒$/);
    const read = await call('file_read',{project:'demo',path:'code.txt'});
    assert.equal(read.job_updates,undefined);
  }
});

test('超出短等待后继续执行，同项目只带回一次，重复请求不重派', async t => {
  const {call,notices} = fixture(t, {waitSeconds:1, engines: {
    mock: {type: 'command', command: '/bin/sh', args: ['-c', 'cat >/dev/null; sleep 1.5']},
  }});
  const args = {project:'demo',engine:'mock',task:'slow',request_id:'test-wait-0001'};
  const result = await call('coder_start',args);
  assert.equal(result.status,'running');
  assert.equal((await call('coder_start',args)).job_id,result.job_id);
  const read = project => call('file_read',{project,path:'code.txt'});
  await eventually(() => notices.length, n => n === 1);
  assert.equal((await read('other')).job_updates,undefined);
  const updates = (await read('demo')).job_updates;
  assert.deepEqual(updates.map(j=>j.job_id),[result.job_id]);
  assert.equal((await read('demo')).job_updates,undefined);
});
