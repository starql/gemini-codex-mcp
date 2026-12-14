import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createReadTools } from '../agent/agent.mjs';
import { createEvidence } from '../agent/evidence.mjs';

function fixture(t) {
  const dir = fs.mkdtempSync('/tmp/mini-mcp-evidence-test-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = fs.realpathSync(dir);
  const config = { projects: { demo: { path: root } } };
  const tools = createReadTools(config, {
    ignoreDirs: ['.git'], blockedFilenames: ['.env'], blockedFilenamePrefixes: [],
    blockedExtensions: [], skipFilenames: [], skipExtensions: [], secretPatterns: { fixture: 'private-value' },
  });
  const project = tools.getProject('demo');
  const git = (p, args, options = {}) => execFileSync('git',
    ['--no-optional-locks', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args],
    { cwd: p.root, ...options });
  const run = (...args) => git(project, args).toString().trim();
  const evidence = createEvidence({
    ...tools, git,
    textFile(file) {
      const bytes = fs.readFileSync(file);
      if (bytes.includes(0) || bytes.length > 200 * 1024) throw new Error('不能读取');
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    },
    shorten: (s, n) => s.length > n ? s.slice(0, n - 5) + '[已截断]' : s,
  });
  const write = (file, text) => fs.writeFileSync(path.join(root, file), text);
  const commit = () => {
    const ids = run('rev-list', '--all', '-1');
    const tree = run('write-tree');
    const id = run('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      'commit-tree', tree, ...(ids ? ['-p', 'HEAD'] : []), '-m', 'fixture');
    run('update-ref', 'HEAD', id);
  };
  run('init', '-qb', 'main');
  const capture = (ms = 4_000) => evidence.capture(project, ms);
  return { root, run, write, capture, commit, finish: (before, after = capture()) => evidence.finish(before, after) };
}

test('指纹覆盖未跟踪正文、暂存区和分支，任务证据排除原有脏内容且事后不漂移', t => {
  const { run, write, capture, commit, finish } = fixture(t);
  write('tracked', 'original\n');
  run('add', 'tracked');
  commit();
  write('tracked', 'old staged\n');
  run('add', 'tracked');
  write('tracked', 'old staged\nold local\n');
  write('untracked', 'one\n');
  const before = capture();
  assert.equal(before.head, run('rev-parse', '--short', 'HEAD'));
  assert.equal(before.fingerprint, capture().fingerprint);
  assert.deepEqual(finish(before).changed_files, []);
  write('untracked', 'two\n');
  const changed = capture();
  assert.notEqual(changed.fingerprint, before.fingerprint);
  write('tracked', 'old staged\nold local\ntask change\n');
  write('a\tb\n界', 'new file\n');
  const after = capture();
  write('tracked', 'later edit\n');
  const result = finish(before, after);
  assert.deepEqual(result.baseline_files, ['tracked', 'untracked']);
  assert.deepEqual(result.changed_files.sort(), ['a\tb\n界', 'tracked', 'untracked']);
  assert.equal(result.staged_diff, '');
  assert.match(result.unstaged_diff, /\+task change/);
  assert.match(result.unstaged_diff, /-one\n\+two/);
  assert.match(result.unstaged_diff, /\+new file/);
  assert.doesNotMatch(result.unstaged_diff, /old staged|old local|later edit|original/);
  assert.equal(result.incomplete, false);
  const latest = capture();
  run('add', 'tracked');
  const staged = capture();
  assert.notEqual(staged.fingerprint, latest.fingerprint);
  run('switch', '-qc', 'dev');
  assert.notEqual(capture().fingerprint, staged.fingerprint);
});

test('新仓库和已提交变更可取证，暂存、未暂存及已提交补丁共享 4000 字符', t => {
  const { run, write, capture, commit, finish } = fixture(t);
  const before = capture();
  assert.equal(before.head, null);
  const line = text => text + 'z'.repeat(5_000) + '\n';
  write('new file', line('committed'));
  run('add', 'new file');
  commit();
  write('new file', line('staged'));
  run('add', 'new file');
  write('new file', line('working'));
  const result = finish(before);
  assert.equal(result.head, run('rev-parse', '--short', 'HEAD'));
  const patches = [result.unstaged_diff, result.staged_diff, result.committed_diff];
  assert.ok(patches.join('').length <= 4_000);
  for (const patch of patches) assert.match(patch, /已截断/);
  assert.deepEqual(result.diff_stat, {
    files_changed: 1, insertions: 3, deletions: 2,
    files: [{ path: 'new file', insertions: 3, deletions: 2 }], truncated: false,
  });
});

test('敏感路径、历史内容、暂存密钥、越界与仓内软链、二进制均隐藏，安全文件仍给证据', t => {
  const { root, run, write, capture, finish, commit } = fixture(t);
  write('history', 'private-value\n');
  run('add', 'history');
  commit();
  const before = capture();
  write('history', 'ordinary\n');
  write('stage', 'private-value\n');
  run('add', 'stage');
  write('stage', 'normal\n');
  write('.env', 'hidden\n');
  write('current', 'private-value\n');
  write('private-value', 'sensitive name\n');
  write('binary', Buffer.from([0, 1]));
  write('safe', 'ok\n');
  fs.symlinkSync(path.join(root, 'safe'), path.join(root, 'inside'));
  fs.symlinkSync('/etc/hosts', path.join(root, 'outside'));
  const result = finish(before);
  assert.equal(result.excluded_count, 8);
  assert.equal(result.incomplete, true);
  assert.deepEqual(result.changed_files, ['safe']);
  assert.match(result.unstaged_diff, /\+ok/);
  assert.doesNotMatch(JSON.stringify(result), /private-value|\.env|hidden|binary|history|inside|outside|normal|ordinary/);
});

test('只删旧文件、空白文件、截止时间和基线列表上限', t => {
  const { root, write, run, capture, finish, commit } = fixture(t);
  assert.throws(() => capture(0), /超时/);
  write('gone', 'first\nsecond\n');
  run('add', 'gone');
  commit();
  for (let i = 0; i < 55; i++) write(String(i), 'prior\n');
  const before = capture();
  fs.unlinkSync(path.join(root, 'gone'));
  write('empty', '');
  const result = finish(before);
  assert.equal(result.baseline_files.length, 50);
  assert.equal(result.baseline_truncated, true);
  assert.deepEqual(result.changed_files.sort(), ['empty', 'gone']);
  assert.equal(result.diff_stat.deletions, 2);
  assert.match(result.unstaged_diff, /-first\n-second/);
  assert.match(result.unstaged_diff, /new file mode/);
});

test('仅取消原暂存不回放旧补丁，原未跟踪文件被忽略不误报删除', t => {
  const { run, write, capture, finish, commit } = fixture(t);
  write('file', 'base\n');
  run('add', 'file');
  commit();
  write('file', 'prior\n');
  run('add', 'file');
  write('local', 'old untracked\n');
  const before = capture();
  run('restore', '--staged', 'file');
  write('.gitignore', 'local\n');
  const result = finish(before);
  assert.equal(result.staged_diff, '');
  assert.doesNotMatch(result.unstaged_diff, /prior|old untracked/);
  assert.equal(result.changed_files.includes('local'), false);
  assert.equal(result.incomplete, true);
});

test('仅子模块内部变脏也改变指纹，标明无法完整取证', t => {
  const { root, write, capture, finish, run, commit } = fixture(t);
  const sub = path.join(root, 'nested');
  fs.mkdirSync(sub);
  const nested = (...args) => run('-C', sub, ...args);
  nested('init', '-qb', 'main');
  write('nested/source', 'before\n');
  nested('add', 'source');
  const id = nested('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    'commit-tree', nested('write-tree'), '-m', 'nested');
  nested('update-ref', 'HEAD', id);
  run('update-index', '--add', '--cacheinfo', '160000,' + id + ',nested');
  commit();
  const before = capture();
  write('nested/source', 'after\n');
  const after = capture();
  assert.notEqual(after.fingerprint, before.fingerprint);
  const result = finish(before, after);
  assert.equal(result.incomplete, true);
  assert.equal(result.excluded_count, 1);
  assert.deepEqual(result.changed_files, []);
});

test('多文件状态和清单分别注明截断，统计仍覆盖所有安全变化', t => {
  const { write, capture, finish } = fixture(t);
  const before = capture();
  for (let i = 0; i < 60; i++) write('long'.repeat(20) + i, 'change\n');
  const result = finish(before);
  assert.equal(result.changed_files_truncated, true);
  assert.ok(result.changed_files.length <= 50);
  assert.equal(result.status_truncated, true);
  assert.ok(result.status.length <= 4000);
  assert.equal(result.diff_stat.truncated, true);
  assert.equal(result.diff_stat.files_changed, 60);
  assert.equal(result.diff_stat.insertions, 60);
});

test('原脏文件混合暂存时给工作区净变化并提示证据不完整', t => {
  const { write, run, commit, capture, finish } = fixture(t);
  write('file', 'base\n');
  run('add', 'file');
  commit();
  write('file', 'base\nold local\n');
  const before = capture();
  write('file', 'base\npartial\n');
  run('add', 'file');
  write('file', 'base\nold local\npartial\nextra\n');
  const result = finish(before);
  assert.equal(result.incomplete, true);
  assert.equal(result.staged_diff, '');
  assert.match(result.unstaged_diff, /\+partial\n\+extra/);
  assert.doesNotMatch(result.unstaged_diff, /old local/);
  assert.equal(result.diff_stat.insertions, 2);
  assert.equal(result.diff_stat.deletions, 0);
});
