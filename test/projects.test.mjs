import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { projectAccess, directoryMode } from '../agent/projects.mjs';

function fixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mini-projects-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const config = path.join(home, 'mini-mcp.multi.json');
  const folder = path.join(home, 'folder with spaces');
  fs.mkdirSync(folder);
  const run = (...args) => spawnSync(process.execPath, [
    fileURLToPath(new URL('../agent/setup.mjs', import.meta.url)), ...args,
  ], { env: { ...process.env, AI_WORKBENCH_DIR: home }, encoding: 'utf8' });
  assert.equal(run('pair', 'desk', 'https://worker.example.invalid').status, 0);
  return { folder, config, project: (...args) => run('project', ...args) };
}

test('本机增改查删只变更指定别名，保持 0600、配对信息和目录内容', t => {
  const { folder, config, project } = fixture(t);
  const read = () => JSON.parse(fs.readFileSync(config));
  const initial = read();
  const check = (...args) => {
    const result = project(...args);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!result.stdout.includes(initial.agentKey));
    assert.ok(!result.stdout.includes(initial.workerUrl));
    assert.equal(fs.statSync(config).mode & 0o777, 0o600);
    return result.stdout;
  };
  check('set', 'parent', 'write', folder);
  assert.deepEqual(read().projects.parent, { path: folder, allowCoder: true });
  assert.ok(check('list').includes(['parent', 'write', 'workspace', folder].join('\t')));
  const child = path.join(folder, 'repo');
  fs.mkdirSync(child);
  fs.writeFileSync(path.join(child, '.git'), 'gitdir: /example');
  check('set', 'sub', 'review', child, 'git');
  assert.ok(check('list').includes('sub\treview\tgit\t'));
  check('set', 'parent', 'read', folder, 'workspace');
  assert.deepEqual(read(), { ...initial, projects: {
    parent: { path: folder, allowCoder: false, workspace: true },
    sub: { path: child, allowCoder: false, allowReview: true, workspace: false },
  } });
  check('access', 'sub', 'write');
  assert.deepEqual(read().projects.sub, { path: child, allowCoder: true, workspace: false });
  check('access', 'sub', 'read');
  assert.deepEqual(read().projects.sub, { path: child, allowCoder: false, workspace: false });
  check('remove', 'parent');
  check('remove', 'sub');
  assert.deepEqual(read(), initial);
  assert.ok(fs.existsSync(path.join(child, '.git')));
});

test('配置加锁、非法授权、错误目录和不安全配置均不写入', t => {
  const { folder, config, project } = fixture(t);
  const before = fs.readFileSync(config, 'utf8');
  const reject = (...args) => {
    assert.notEqual(project(...args).status, 0);
    assert.equal(fs.readFileSync(config, 'utf8'), before);
  };
  reject('set', '../bad', 'write', folder);
  reject('set', 'sub', 'admin', folder);
  reject('set', 'sub', 'write', folder, 'git');
  reject('set', 'sub', 'write', config);
  reject('remove', 'unknown');
  reject('access', 'unknown', 'write');
  fs.mkdirSync(config + '.lock');
  reject('set', 'sub', 'write', folder);
  fs.rmdirSync(config + '.lock');
  fs.chmodSync(config, 0o644);
  reject('set', 'sub', 'write', folder);
  fs.chmodSync(config, 0o600);
  fs.renameSync(config, config + '.real');
  fs.symlinkSync(config + '.real', config);
  reject('set', 'sub', 'write', folder);
});

test('权限配置拒绝歧义，损坏的 Git 标记不降级为普通目录', t => {
  const { folder } = fixture(t);
  for (const invalid of [
    { allowCoder: 'true' }, { allowCoder: true, allowReview: true },
    { workspace: 1 }, { workspace: true, commitBranch: 'feature' },
  ]) assert.throws(() => projectAccess(invalid));
  assert.equal(directoryMode({}, folder), true);
  assert.equal(directoryMode({ workspace: false }, folder), false);
  fs.writeFileSync(path.join(folder, '.git'), 'broken');
  assert.equal(directoryMode({}, folder), false);
  assert.equal(directoryMode({ workspace: true }, folder), true);
});

test('维护和网络授权相互独立，降低权限时撤销两项', t => {
  const { folder, project, config } = fixture(t);
  fs.mkdirSync(path.join(folder, '.git'));
  const read = () => JSON.parse(fs.readFileSync(config)).projects.demo;
  assert.equal(project('set', 'demo', 'maintain', folder).status, 0);
  assert.equal(read().maintainer, true);
  assert.notEqual(project('network', 'demo', 'development', '*').status, 0);
  assert.equal(project('network', 'demo', 'development', 'example.invalid').status, 0);
  assert.deepEqual(read().domains, ['example.invalid']);
  assert.equal(project('network', 'demo', 'online').status, 0);
  assert.equal(read().domains, undefined);
  assert.equal(project('access', 'demo', 'read').status, 0);
  assert.equal(read().network, undefined);
  assert.equal(read().maintainer, undefined);
});

test('动态超时有上限，固定时长兼容，模型目录不支持时显式回退', async t => {
  const { timing, modelOptions } = await import('../agent/policy.mjs');
  const { folder } = fixture(t);
  assert.deepEqual(timing({}, 'implement', 'complex'), { initial: 3600000, hard: 7200000 });
  assert.deepEqual(timing({ timeoutMs: 600000 }, 'implement', 'complex'), { initial: 600000, hard: 600000 });
  assert.equal(timing({ timeoutMs: 'auto' }, 'review').initial, 600000);
  const prev = process.env.CODEX_HOME;
  process.env.CODEX_HOME = folder;
  try {
    fs.writeFileSync(path.join(folder, 'models_cache.json'), JSON.stringify({ models: [{
      slug: 'model', supported_reasoning_levels: [{ effort: 'high' }], service_tiers: [{ id: 'priority' }],
    }] }));
    const options = modelOptions({}, 'model', 'ultra', 'ultrafast');
    assert.equal(options.service_tier, 'standard');
    assert.equal(options.reasoning_effort, 'high');
    assert.equal(options.adjustment.length, 2);
  } finally {
    if (prev === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prev;
  }
});
