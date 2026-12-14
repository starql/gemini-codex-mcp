import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const fields = bytes => decoder.decode(bytes).split('\0').filter(Boolean);
const quote = name => /^[A-Za-z0-9._/-]+$/.test(name) ? name : JSON.stringify(name);
const same = (a, b) => a?.text === b?.text && a?.mode === b?.mode;
const code = (a, b) => same(a, b) ? ' ' : !a ? 'A' : !b ? 'D' : 'M';
const memoryLimit = 8 * 1024 * 1024;

function pathList(names) {
  const result = [];
  let budget = 4_000;
  for (const name of names) {
    budget -= name.length;
    if (budget < 0 || result.length >= 50) break;
    result.push(name);
  }
  return result;
}

function remaining(deadline) {
  const ms = deadline - Date.now();
  if (ms <= 0) throw new Error('读取 Git 任务证据超时。');
  return ms;
}

function blob(mode, id) {
  if (mode === '000000') return null;
  if (!/^100(644|755)$/.test(mode) || !/^[a-f0-9]{40,64}$/.test(id)) throw new Error('不支持的 Git 对象。');
  return { mode, id };
}

// 整批比较已检查过的文本。临时文件使用数字名，绝不把仓库路径用作写入路径。
function patches(changes, deadline, root) {
  if (!changes.length) return [];
  const tmp = fs.realpathSync(os.tmpdir());
  if (tmp === root || tmp.startsWith(root + path.sep)) throw new Error('临时目录不能位于项目内。');
  const dir = fs.mkdtempSync(path.join(tmp, 'mini-mcp-diff-'));
  try {
    for (const side of ['old', 'new']) {
      fs.mkdirSync(path.join(dir, side));
      for (const [i, change] of changes.entries()) {
        remaining(deadline);
        const file = change[side];
        if (file) fs.writeFileSync(path.join(dir, side, String(i)), file.text,
          { mode: file.mode === '100755' ? 0o700 : 0o600, flag: 'wx' });
      }
    }
    const result = spawnSync('git', ['diff', '--no-index', '--no-ext-diff', '--no-textconv',
      '--no-renames', '--no-color', '--no-prefix', '--text', '-U0', '--', 'old', 'new'], {
      cwd: dir, timeout: remaining(deadline), maxBuffer: 32 * 1024 * 1024,
      env: { PATH: process.env.PATH, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    });
    if (result.error || result.status !== 1) throw new Error('无法比较任务前后的文件。');
    const parts = decoder.decode(result.stdout).split(/(?<=\n)(?=diff --git )/);
    if (parts.length !== changes.length) throw new Error('任务补丁数量不符。');
    return parts.map(part => {
      const index = /^diff --git (?:old|new)\/(\d+) /.exec(part)?.[1];
      const change = changes[index];
      const a = quote('a/' + change.name);
      const b = quote('b/' + change.name);
      const patch = part.replace(/^diff --git .*\n/, () => `diff --git ${a} ${b}\n`)
        .replace(/^--- old\/\d+$/m, () => '--- ' + a).replace(/^\+\+\+ new\/\d+$/m, () => '+++ ' + b)
        .replace(/^(@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@).*$/gm, '$1');
      return { ...change, patch };
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function createEvidence({ git, access, assertSafe, textFile, shorten }) {
  function reader(project, deadline) {
    return (args, input) => git(project, args, { timeout: remaining(deadline), input });
  }

  function checkedPath(project, name) {
    const entry = access(project, name, { deleted: true });
    if (entry.logical !== entry.real || (!entry.missing && !entry.stat.isFile())) throw new Error('跳过非普通文件。');
    // realpath 无法解析已断开的链接，删除路径还要核实最近的现存父级。
    for (let file = entry.logical; file !== project.root; file = path.dirname(file)) {
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (stat?.isSymbolicLink()) throw new Error('拒绝软链。');
      if (stat) break;
    }
    return entry;
  }

  // 先批量检查对象大小，再按对象 ID 读取，避免逐文件启动 Git 或读取超大历史版本。
  function loadBlobs(run, rows, excluded) {
    const objects = new Map();
    for (const row of rows.values()) {
      for (const file of [row.base, row.index]) if (file) objects.set(file.id, null);
    }
    if (!objects.size) return;
    const sizes = decoder.decode(run(['cat-file', '--batch-check'], [...objects.keys()].join('\n') + '\n'));
    let budget = memoryLimit;
    const ids = [];
    for (const line of sizes.trimEnd().split('\n')) {
      const [id, type, size] = line.split(' ');
      if (type === 'blob' && Number(size) <= Math.min(200 * 1024, budget)) {
        ids.push(id);
        budget -= Number(size);
      }
    }
    if (ids.length) {
      const output = run(['cat-file', '--batch'], ids.join('\n') + '\n');
      let offset = 0;
      for (const id of ids) {
        const end = output.indexOf(10, offset);
        const [actual, type, size] = output.toString('ascii', offset, end).split(' ');
        if (actual !== id || type !== 'blob' || end < 0) throw new Error('Git 对象读取失败。');
        const bytes = output.subarray(end + 1, end + 1 + Number(size));
        offset = end + 2 + bytes.length;
        if (bytes.includes(0)) continue;
        try {
          const text = decoder.decode(bytes);
          assertSafe(text);
          objects.set(id, text);
        } catch {}
      }
    }
    for (const [name, row] of rows) {
      for (const file of [row.base, row.index]) {
        if (!file) continue;
        file.text = objects.get(file.id);
        if (file.text == null) excluded.add(name);
      }
    }
  }

  function capture(project, timeoutMs = 4_000) {
    const deadline = Date.now() + timeoutMs;
    const run = reader(project, deadline);
    const top = decoder.decode(run(['rev-parse', '--show-toplevel'])).replace(/\n$/, '');
    if (fs.realpathSync(top) !== project.root) throw new Error('项目白名单目录必须是 Git 仓库根目录。');
    const records = fields(run(['status', '--porcelain=v2', '--branch', '-z', '--no-renames',
      '--untracked-files=all', '--ignore-submodules=none', '--no-ahead-behind', '--']));
    const oid = records.find(r => r.startsWith('# branch.oid '))?.slice(13);
    const ref = records.find(r => r.startsWith('# branch.head '))?.slice(14);
    if (!ref || !oid || (oid !== '(initial)' && !/^[a-f0-9]{40,64}$/.test(oid))) throw new Error('无法确定 Git 版本。');
    const head = oid === '(initial)' ? null : decoder.decode(run(['rev-parse', '--short', oid])).trim();
    const branch = ref === '(detached)' ? 'detached' : ref;
    assertSafe(branch);
    const hash = createHash('sha256').update(oid + '\0' + ref + '\0');
    const rows = new Map();
    const excluded = new Set();
    let budget = memoryLimit;
    for (const record of records) {
      remaining(deadline);
      if (record.startsWith('# ')) continue;
      hash.update(record + '\0');
      const untracked = record.startsWith('? ');
      const parts = record.split(' ');
      const name = untracked ? record.slice(2) : parts.slice(record.startsWith('u ') ? 10 : 8).join(' ');
      try {
        if (!untracked && parts[0] !== '1') throw new Error('未解决的冲突。');
        const entry = checkedPath(project, name);
        const row = rows.get(name) ?? {};
        if (!untracked) {
          row.base = blob(parts[3], parts[6]);
          row.index = blob(parts[4], parts[7]);
          if (!['000000', '100644', '100755'].includes(parts[5])) throw new Error('非普通文件。');
        }
        if (entry.missing) {
          row.work = null;
        } else {
          const text = textFile(entry.real);
          const mode = entry.stat.mode & 0o100 ? '100755' : '100644';
          hash.update(mode + '\0' + text + '\0');
          assertSafe(text);
          budget -= Buffer.byteLength(text);
          if (budget < 0) throw new Error('快照过大。');
          row.work = { mode, text };
        }
        rows.set(name, row);
      } catch { excluded.add(name); }
    }
    loadBlobs(run, rows, excluded);
    remaining(deadline);
    return { project, branch, head, oid, rows, excluded, deadline, fingerprint: hash.digest('hex'), incomplete: !!excluded.size };
  }

  function finish(before, after, limit = 4_000) {
    const { project, branch, head, deadline } = after;
    if (before.project.root !== project.root || before.project.alias !== project.alias) throw new Error('任务项目已改变。');
    const excluded = new Set([...before.excluded, ...after.excluded]);
    const commits = new Map();
    if (before.oid !== after.oid) {
      const run = reader(project, deadline);
      const tree = snapshot => snapshot.head ? snapshot.oid : decoder.decode(run(['hash-object', '-t', 'tree', '--stdin'], '')).trim();
      const raw = fields(run(['diff', '--raw', '--no-ext-diff', '--no-textconv', '--no-renames',
        '--ignore-submodules=none', '--no-abbrev', '-z', tree(before), tree(after), '--']));
      for (let i = 0; i < raw.length; i += 2) {
        const name = raw[i + 1];
        const [a, b, from, to] = raw[i].slice(1).split(' ');
        try {
          checkedPath(project, name);
          commits.set(name, { base: blob(a, from), index: blob(b, to) });
        } catch { excluded.add(name); }
      }
      loadBlobs(run, commits, excluded);
    }

    const changes = [];
    const files = new Map();
    const status = ['## ' + branch];
    const names = new Set([...before.rows.keys(), ...after.rows.keys(), ...commits.keys()]);
    let incomplete = before.branch !== branch;
    for (const name of names) {
      remaining(deadline);
      if (excluded.has(name)) continue;
      const old = before.rows.get(name);
      const now = after.rows.get(name);
      const commit = commits.get(name);
      const base = old ? old.base : commit ? commit.base : now.base;
      const start = old ? old.work : base;
      const previous = old ? old.index : base;
      const end = now ? now.base : commit ? commit.index : base;
      const index = now ? now.index : end;
      const work = now ? now.work : end;
      if (same(start, work) && same(previous, index) && same(base, end)) continue;
      if (!now && !end && start) {
        // 未跟踪文件可能仅被新增的忽略规则隐藏，不能把它当作已删除。
        try { if (!checkedPath(project, name).missing) excluded.add(name); }
        catch { excluded.add(name); }
        if (excluded.has(name)) continue;
      }
      files.set(name, { path: name, insertions: 0, deletions: 0 });
      const xy = !index && !end && work ? '??' : code(previous, index) + code(same(previous, index) ? start : index, work);
      status.push((commit ? 'commit' : xy) + ' ' + quote(name));
      const add = (section, a, b) => {
        if (!same(a, b)) changes.push({ section, name, old: a, new: b });
      };
      // 原有内容仅改变暂存/提交状态时不重复列入补丁。混合暂存无法拆分时只展示净变化。
      const known = file => [base, previous, start].some(value => same(value, file));
      if (old && same(start, work) && known(index) && known(end)) continue;
      if (old && !same(start, index) && !same(previous, index) && !same(index, work)
        && (!same(start, previous) || same(base, index))) {
        incomplete = true;
        add('unstaged_diff', start, work);
      } else {
        let from = start;
        if (!same(base, end) && !same(end, previous)) { add('committed_diff', from, end); from = end; }
        if (!same(commit ? end : previous, index)) { add('staged_diff', from, index); from = index; }
        add('unstaged_diff', from, work);
      }
    }

    const sections = { unstaged_diff: '', staged_diff: '', committed_diff: '' };
    let insertions = 0;
    let deletions = 0;
    for (const { name, section, patch } of patches(changes, deadline, project.root)) {
      assertSafe(patch);
      assertSafe(patch.replace(/^[+-]/gm, ''));
      sections[section] += patch;
      const row = files.get(name);
      for (const [, removed = '1', added = '1'] of patch.matchAll(/\n@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/g)) {
        row.insertions += Number(added);
        row.deletions += Number(removed);
        insertions += Number(added);
        deletions += Number(removed);
      }
    }
    let available = Math.min(limit, 12_000);
    const keys = Object.keys(sections).sort((a, b) => sections[a].length - sections[b].length);
    for (const [i, key] of keys.entries()) {
      sections[key] = shorten(sections[key], Math.floor(available / (keys.length - i)));
      available -= sections[key].length;
    }
    const baseline = [...before.rows.keys()].filter(name => !excluded.has(name));
    const prior = pathList(baseline);
    const changed = pathList(files.keys());
    const truncated = files.size > changed.length;
    const summary = status.join('\n');
    remaining(deadline);
    return {
      project: project.alias, branch, head, base_branch: before.branch, base_head: before.head,
      status: shorten(summary, 4_000), status_truncated: summary.length > 4_000,
      changed_files: changed, changed_files_truncated: truncated,
      baseline_files: prior, baseline_truncated: baseline.length > prior.length,
      incomplete: incomplete || !!excluded.size, excluded_count: excluded.size, ...sections,
      diff_stat: { files_changed: files.size, insertions, deletions, files: changed.map(name => files.get(name)), truncated },
    };
  }

  return { capture, finish };
}
