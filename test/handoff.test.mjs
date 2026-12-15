import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { acquireWriter } from '../agent/handoff.mjs';

const cli = fileURLToPath(new URL('../agent/handoff.mjs', import.meta.url));
const fakeSecret = 'fixture-private-token';
const mode = file => fs.statSync(file).mode & 0o777;

function fixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mini-mcp-handoff-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = name => {
    const result = path.join(home, name);
    fs.mkdirSync(result);
    return result;
  };
  const run = dir('run');
  const repo = dir('repo');
  const write = (file, data) => fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
  write(path.join(dir('rules'), 'sensitive.json'), {
    ignoreDirs: [], blockedFilenames: [], blockedFilenamePrefixes: [], blockedExtensions: [],
    skipFilenames: [], skipExtensions: [], secretPatterns: { fixture: fakeSecret },
  });
  const config = {
    multiDevice: true, deviceId: 'demo_mac', workerUrl: 'https://example.invalid', agentKey: 'a'.repeat(64),
    projects: { demo: { path: repo, allowCoder: true } },
  };
  const configFile = path.join(home, 'mini-mcp.multi.json');
  write(configFile, config);
  const key = createHash('sha256').update(JSON.stringify([config.workerUrl, config.deviceId])).digest('hex').slice(0, 24);
  const state = path.join(run, 'mini-mcp-jobs-' + key + '.json');
  const job = {
    job_id: randomUUID(), project: 'demo', project_root: repo, mode: 'implement', status: 'failed',
    task_summary: '修复按钮…[已截断]', contract: '只改按钮', last_message: '已修改\n' + fakeSecret + '\n' + config.agentKey,
    reason: '验收失败', finished_at: Date.now(), stdout: ['private-log'], stderr: ['private-log'], resume_id: 'private-session',
    git: { changed_files: ['view.js', fakeSecret] }, checks: [{ command: 'node --test', exit_code: 1 }], unverified: '真机',
  };
  write(state, [job]);
  function call(action, id = job.job_id, ...args) {
    return spawnSync(process.execPath, [cli, action, id, ...args], {
      env: { AI_WORKBENCH_DIR: home }, encoding: 'utf8', timeout: 5000,
    });
  }
  const files = ext => fs.readdirSync(run).filter(name => name.endsWith(ext)).map(name => path.join(run, name));
  return { home, run, repo, config, configFile, job, state, write, files, call };
}

test('真实路径共享同一占用，残锁不自动清理，旧 release 不误删新标记', t => {
  const { home, repo, job, files } = fixture(t);
  const alias = path.join(home, 'alias');
  fs.symlinkSync(repo, alias);
  const owner = 'codex:' + job.job_id;
  const oldRelease = acquireWriter(home, repo, owner);
  const [lock] = files('.lock');
  assert.equal(mode(lock), 0o700);
  const [marker] = fs.readdirSync(lock);
  assert.equal(mode(path.join(lock, marker)), 0o600);
  assert.ok(!marker.includes(job.job_id));
  assert.throws(() => acquireWriter(home, alias, 'app:' + job.job_id), error => {
    assert.match(error.message, /残锁/);
    return !error.message.includes(job.job_id) && !error.message.includes(repo);
  });
  fs.renameSync(lock, lock + '.old');
  const release = acquireWriter(home, alias, owner);
  assert.equal(oldRelease(), false);
  assert.equal(files('.lock').length, 1);
  assert.equal(release(), true);
  assert.equal(release(), true);
  assert.equal(files('.lock').length, 0);
});

test('本机 begin 生成私密脱敏交接，只有原设备本人 end 才释放，历史淘汰不影响释放', t => {
  const { home, repo, config, configFile, job, state, write, files, call } = fixture(t);
  const result = call('begin');
  assert.equal(result.status, 0, result.stderr);
  const [doc] = files('.md');
  assert.equal(mode(doc), 0o600);
  assert.ok(result.stdout.includes(doc));
  const contents = fs.readFileSync(doc, 'utf8');
  for (const text of ['修复按钮', '核实', '只改按钮', 'implement', '已修改', '验收失败', 'view.js', 'node --test', '真机']) {
    assert.ok(contents.includes(text), text);
  }
  for (const text of [fakeSecret, config.agentKey, 'private-log', 'private-session', repo]) assert.ok(!contents.includes(text));
  assert.throws(() => acquireWriter(home, repo, 'codex:' + randomUUID()), /占用/);
  assert.equal(call('begin').status, 1);
  assert.equal(files('.md').length, 1);
  assert.equal(call('end', randomUUID()).status, 1);
  const other = path.join(home, 'other.json');
  write(other, { ...config, deviceId: 'other' });
  assert.equal(call('end', job.job_id, '--config', other).status, 1);
  assert.equal(files('.lock').length, 1);
  write(state, []);
  const end = call('end', job.job_id, '--config', configFile);
  assert.equal(end.status, 0, end.stderr);
  assert.match(end.stdout, /只读 review/);
  assert.equal(files('.lock').length, 0);
  const release = acquireWriter(home, repo, 'codex:' + job.job_id);
  assert.equal(call('end').status, 1);
  assert.equal(release(), true);
});

test('错误设备、目录漂移、只读授权、未知状态及同根活跃任务均拒绝接班', t => {
  const { home, job, state, configFile, config, write, files, call } = fixture(t);
  for (const override of [{ mode: 'review' }, { mode: undefined }, { project_root: home }, { status: 'unknown' },
    { pid: -1 }, { status: 'running' }, { finished_at: undefined }]) {
    write(state, [{ ...job, ...override }]);
    assert.equal(call('begin').status, 1);
  }
  write(state, [job, { ...job, project: 'alias', job_id: randomUUID(), status: 'running' }]);
  assert.equal(call('begin').status, 1);
  write(state, [job]);
  write(configFile, { ...config, deviceId: 'another_device' });
  assert.equal(call('begin').status, 1);
  config.projects.demo.allowCoder = false;
  write(configFile, config);
  assert.equal(call('begin').status, 1);
  assert.equal(files('.lock').length + files('.md').length, 0);
});

test('终态仍有独立进程组时禁止接管，退出后可手动接班', async t => {
  const { job, write, state, call } = fixture(t);
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { detached: true, stdio: 'ignore' });
  const closed = once(child, 'close');
  try {
    await once(child, 'spawn');
    write(state, [{ ...job, pid: child.pid }]);
    assert.equal(call('begin').status, 1);
  } finally {
    child.kill();
    await closed;
  }
  assert.equal(call('begin').status, 0);
  assert.equal(call('end').status, 0);
});

test('生成失败释放本次占用，异常消息不含原文或本机路径', t => {
  const { job, write, state, files, call, home } = fixture(t);
  write(state, [{ ...job, checks: [null] }]);
  const result = call('begin');
  assert.equal(result.status, 1);
  assert.ok(!result.stderr.includes(fakeSecret) && !result.stderr.includes(home));
  assert.equal(files('.lock').length + files('.md').length, 0);
});

test('等待决策可接班，两个 CLI 同时 begin 仅一方获得占用，并明确提示缺失证据', async t => {
  const { job, state, write, files, home, call } = fixture(t);
  write(state, [{ ...job, status: 'needs_decision', git: { incomplete: true }, checks_truncated: true,
    summary_truncated: true, checks: [], unverified: undefined }]);
  const results = await Promise.all([1, 2].map(async () => {
    const child = spawn(process.execPath, [cli, 'begin', job.job_id], {
      env: { AI_WORKBENCH_DIR: home }, stdio: 'ignore', timeout: 5000,
    });
    const [code] = await once(child, 'close');
    return code;
  }));
  assert.deepEqual(results.sort(), [0, 1]);
  assert.equal(files('.lock').length, 1);
  assert.equal(files('.md').length, 1);
  const contents = fs.readFileSync(files('.md')[0], 'utf8');
  assert.match(contents, /检查记录已截断/);
  assert.match(contents, /Git 证据不完整/);
  assert.match(contents, /最后回复（已截断）/);
  assert.equal(call('end').status, 0);
});

test('Agent 不暴露接班命令，App 占用期间拒绝同仓派单且不登记请求', async t => {
  const { createAgent } = await import('../agent/agent.mjs');
  const { home, config, call, job, files } = fixture(t);
  config.engines = { mock: { type: 'codex', command: process.execPath } };
  const agent = createAgent(config, { workbench: home });
  try {
    const device = config.deviceId;
    await assert.rejects(agent.call('handoff_begin', { device, job_id: job.job_id }), /未知工具/);
    assert.equal(call('begin').status, 0);
    await assert.rejects(agent.call('coder_start', {
      device, request_id: randomUUID(), project: 'demo', task: 'fixture', mode: 'implement', engine: 'mock',
    }), /占用/);
    assert.equal(files('mini-mcp-requests').length, 0);
    assert.equal(call('end').status, 0);
  } finally {
    await agent.close();
  }
});

test('原设备人工确认并停掉 Agent 后才能核对 unknown，原子保留其他任务和证据，允许再接班', async t => {
  const { instanceLock } = await import('../agent/agent.mjs');
  const { job, state, write, repo, home, call, files, configFile } = fixture(t);
  const old = { ...job, status: 'unknown', request_id: randomUUID() };
  const other = { ...job, job_id: randomUUID() };
  write(state, [old, other]);
  const before = fs.readFileSync(state, 'utf8');
  const reconcile = () => call('reconcile', old.job_id, '--confirm-stopped', '--config', configFile);
  acquireWriter(home, repo, 'codex:' + old.job_id);
  assert.equal(call('reconcile').status, 1);
  const unlock = instanceLock(home);
  try {
    const blocked = reconcile();
    assert.equal(blocked.status, 1);
    assert.match(blocked.stderr, /实例锁/);
  } finally { unlock(); }
  assert.equal(fs.readFileSync(state, 'utf8'), before);
  assert.equal(files('.lock').length, 1);
  const done = reconcile();
  assert.equal(done.status, 0, done.stderr);
  const [result, unchanged] = JSON.parse(fs.readFileSync(state, 'utf8'));
  assert.deepEqual(unchanged, other);
  assert.match(result.reason, /结果未知.*验收/);
  assert.deepEqual(result, { ...old, reason: result.reason, status: 'stopped' });
  assert.equal(mode(state), 0o600);
  assert.equal(files('.lock').length + files('.tmp').length + files('.md').length, 0);
  assert.equal(reconcile().status, 1);
  assert.equal(call('begin').status, 0);
  assert.equal(call('end').status, 0);
});

test('对账拒绝回收其他任务或 App 的写锁，拒绝根目录漂移和异常 pid', t => {
  const { job, state, write, repo, home, call, files } = fixture(t);
  const reconcile = () => call('reconcile', job.job_id, '--confirm-stopped');
  const old = { ...job, status: 'unknown' };
  write(state, [old]);
  for (const owner of ['app:' + old.job_id, 'codex:' + randomUUID()]) {
    const release = acquireWriter(home, repo, owner);
    assert.equal(reconcile().status, 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(state, 'utf8')), [old]);
    assert.equal(release(), true);
  }
  for (const invalid of [{ ...old, project_root: home }, { ...old, pid: 0 }]) {
    write(state, [invalid]);
    assert.equal(reconcile().status, 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(state, 'utf8')), [invalid]);
  }
  assert.equal(files('.lock').length, 0);
});

test('崩溃遗留 running 仍有进程组时不发终止信号，进程退出且无写锁后可对账', async t => {
  const { job, state, write, call } = fixture(t);
  const reconcile = () => call('reconcile', job.job_id, '--confirm-stopped');
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { detached: true, stdio: 'ignore' });
  const closed = once(child, 'close');
  try {
    await once(child, 'spawn');
    write(state, [{ ...job, status: 'running', mode: 'review', pid: child.pid, finished_at: undefined }]);
    assert.equal(reconcile().status, 1);
    assert.doesNotThrow(() => process.kill(-child.pid, 0));
  } finally {
    child.kill();
    await closed;
  }
  const done = reconcile();
  assert.equal(done.status, 0, done.stderr);
  const [result] = JSON.parse(fs.readFileSync(state, 'utf8'));
  assert.equal(result.status, 'stopped');
  assert.equal(result.pid, undefined);
  assert.ok(Number.isFinite(result.finished_at));
  assert.equal(call('begin').status, 1);
});

test('App 与 Agent 交叉占用父子目录时双向拒绝，兄弟目录仍可并行', t => {
  const { home, repo, files } = fixture(t);
  const child = path.join(repo, 'part');
  const sibling = path.join(repo, 'part-2');
  fs.mkdirSync(child);
  fs.mkdirSync(sibling);
  const projects = { all: { path: repo }, a: { path: child }, b: { path: sibling } };
  const acquire = (dir, type) => acquireWriter(home, dir, type + ':' + randomUUID(), '', projects);
  const finishApp = acquire(child, 'app');
  assert.throws(() => acquire(repo, 'codex'), /占用/);
  assert.ok(acquire(sibling, 'codex')());
  assert.ok(finishApp());
  const finishTask = acquire(repo, 'codex');
  assert.throws(() => acquire(child, 'app'), /占用/);
  assert.ok(finishTask());
  assert.equal(files('.lock').length, 0);
});
