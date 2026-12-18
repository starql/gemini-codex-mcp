#!/usr/bin/env node
import { menuStatus } from './menu-status.mjs';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { requiredTools, commitArgs, permissions, networkArgs, timing, executable, modelOptions } from './policy.mjs';
import { directoryMode, projectAccess, projectName } from './projects.mjs';
import { createEvidence } from './evidence.mjs';
import { acquireWriter, rootsOverlap } from './handoff.mjs';

const byteLimit = 200 * 1024;
const gitOutputLimit = 16 * 1024 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const defaultWorkbench = () => path.resolve(process.env.AI_WORKBENCH_DIR || path.join(os.homedir(), '.ai-workbench'));
const within = (root, target) => {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
};

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function boundedInt(value, fallback, max, minimum = 1) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < minimum || value > max) {
    throw new Error(`参数需要是 ${minimum} 至 ${max} 的整数。`);
  }
  return value;
}

function utf8(data) {
  if (data.includes(0)) throw new Error('文件为二进制或非 UTF-8 文本。');
  try {
    return decoder.decode(data);
  } catch {
    throw new Error('文件为二进制或非 UTF-8 文本。');
  }
}

function git(project, args, { timeout = 5_000, missing = false, input } = {}) {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' };
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_') && !['GIT_OPTIONAL_LOCKS', 'GIT_TERMINAL_PROMPT'].includes(key)) delete env[key];
  }
  const result = spawnSync('git', [
    '--literal-pathspecs', '-c', 'core.fsmonitor=false', '-c', 'color.ui=never',
    '-c', 'core.quotePath=true', '-c', 'core.hooksPath=/dev/null', ...args,
  ], { cwd: project.root, env, input, timeout, maxBuffer: gitOutputLimit });
  if (result.error) throw new Error(`Git 读取失败（${result.error.code ?? '系统错误'}）。`);
  if (missing && result.status === 1) return null;
  if (result.status !== 0) throw new Error(`Git ${args[0]} 执行失败。`);
  return result.stdout;
}

function nullFields(buffer) {
  // Git 使用 NUL 分隔路径，文件名本身可以带换行。
  return decoder.decode(buffer).split('\0').filter(Boolean);
}

function textFile(actual) {
  const descriptor = fs.openSync(actual, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile()) throw new Error('仅允许读取普通文件。');
    if (stat.size > byteLimit) throw new Error('文件超过 200 KB。');
    const bytes = Buffer.alloc(stat.size + 1);
    const read = fs.readSync(descriptor, bytes, 0, bytes.length, 0);
    if (read > stat.size) throw new Error('文件读取期间发生变化，请重试。');
    return utf8(bytes.subarray(0, read));
  } finally {
    fs.closeSync(descriptor);
  }
}

function truncate(text, limit) {
  if (text.length <= limit) return text;
  const end = /[\uD800-\uDBFF]/.test(text[limit - 1]) ? limit - 1 : limit;
  return text.slice(0, end) + `\n[已截断，原长度 ${text.length} 字符]`;
}

function shorten(text, limit) {
  if (text.length <= limit) return text;
  const marker = '…[已截断]';
  if (limit <= marker.length) return marker.slice(0, limit);
  const end = limit - marker.length;
  const safeEnd = /[\uD800-\uDBFF]/.test(text[end - 1]) ? end - 1 : end;
  return text.slice(0, safeEnd) + marker;
}

const stripColor = text => text.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '');

export function createReadTools(config, rules) {
  const patternKeys = ['ignoreDirs', 'blockedFilenames', 'blockedFilenamePrefixes', 'blockedExtensions', 'skipFilenames', 'skipExtensions'];
  for (const key of patternKeys) {
    if (!Array.isArray(rules[key]) || rules[key].some(item => typeof item !== 'string')) {
      throw new Error('公共脱敏规则格式无效。');
    }
  }
  if (!plainObject(rules.secretPatterns) || !Object.keys(rules.secretPatterns).length) {
    throw new Error('公共脱敏规则缺少密钥匹配项。');
  }
  const lists = Object.fromEntries(patternKeys.map(key => [key, rules[key].map(item => item.toLowerCase())]));
  const patterns = Object.entries(rules.secretPatterns).map(([name, expression]) => [name, new RegExp(expression, 'gm')]);
  for (const secret of [config.agentKey, config.deviceToken]) {
    if (typeof secret === 'string' && secret.length >= 16) {
      patterns.push(['local-credential', new RegExp(RegExp.escape(secret), 'g')]);
    }
  }
  const projects = Object.entries(config.projects).map(([alias, settings]) => {
    if (!projectName.test(alias) || !plainObject(settings)
      || typeof settings.path !== 'string' || !settings.path || !path.isAbsolute(settings.path)) {
      throw new Error('项目白名单配置无效，项目路径必须为绝对路径。');
    }
    const access = projectAccess(settings);
    permissions(settings);
    const { commitBranch, workspace } = settings;
    if (commitBranch !== undefined && (settings.allowCoder !== true || typeof commitBranch !== 'string'
      || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/.test(commitBranch))) {
      throw new Error('commitBranch 需要填写任务分支，并启用 allowCoder。');
    }
    return [alias, { configuredPath: settings.path, access, allowCoder: access === 'write', commitBranch, workspace }];
  });
  const projectMap = new Map(projects);

  function secretHits(text, fragment = false) {
    const hits = [];
    for (const [name, regex] of patterns) {
      for (const match of text.matchAll(regex)) {
        // 窗口尾的哨兵不能替后续真实字符决定词边界，交给下一次重叠扫描。
        if (fragment && regex.source.endsWith('\\b') && match.index + match[0].length === text.length - 1) continue;
        const start = text.slice(0, match.index).split('\n').length;
        const end = start + (match[0].match(/\n/g)?.length ?? 0);
        hits.push({ name, start, end });
        if (hits.length === 20) return hits;
      }
    }
    return hits;
  }

  function assertSafe(text) {
    const first = secretHits(text)[0];
    if (first) throw new Error(`疑似密钥已拦截（${first.name}，第 ${first.start} 行）。`);
  }

  function redactLogs(text) {
    const lines = text.split('\n');
    const hidden = new Set();
    const mark = hits => {
      for (const { start, end } of hits) for (let i = start - 1; i < end; i++) hidden.add(i);
    };
    // 逐行补扫，避免命中数量上限影响长日志中的后续行。
    const blockStart = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
    const blockEnd = /-----END [A-Z0-9 ]*PRIVATE KEY-----/;
    let insidePrivateBlock = false;
    mark(secretHits(text));
    for (const [index, line] of lines.entries()) {
      const decoded = line.replace(/\\(["'])/g, '$1').replace(/\\[nr]/g, '\n');
      if (blockStart.test(decoded)) insidePrivateBlock = true;
      if (insidePrivateBlock || secretHits(line).length || secretHits(decoded).length) hidden.add(index);
      if (blockEnd.test(decoded)) insidePrivateBlock = false;
    }
    return {
      text: lines.map((line, index) => hidden.has(index) ? '[已隐藏疑似密钥行]' : line).join('\n'),
      count: hidden.size,
    };
  }

  function getProject(alias) {
    const settings = projectMap.get(alias);
    if (!settings) throw new Error('该项目不在本机白名单中。');
    let root;
    try {
      root = fs.realpathSync(settings.configuredPath);
      if (!fs.statSync(root).isDirectory()) throw new Error();
    } catch {
      throw new Error('白名单项目目录不可读或不存在。');
    }
    // 将白名单路径在守护进程生存期内固定，避免符号链接被换向。
    settings.root ??= root;
    if (settings.root !== root) throw new Error('白名单项目的真实路径已改变，请检查配置并重启。');
    return {
      alias, root, access: settings.access, allowCoder: settings.allowCoder,
      commitBranch: settings.commitBranch, workspace: directoryMode(settings, root),
    };
  }

  function pathAllowed(relative) {
    const parts = relative.toLowerCase().split(path.sep).filter(Boolean);
    const file = parts.at(-1) ?? '';
    const ext = path.extname(file);
    return !parts.some(part => lists.ignoreDirs.includes(part)
      || /^mini-mcp-(?:handoff-|writer-|requests)/.test(part)
      || part === 'mini-mcp.multi.json' || /^mini-mcp-jobs(?:-[a-f0-9]+)?\.json$/.test(part)
      || lists.blockedFilenames.includes(part)
      || lists.blockedFilenamePrefixes.some(prefix => part.startsWith(prefix))
      || lists.blockedExtensions.includes(path.extname(part)))
      && !lists.skipFilenames.includes(file) && !lists.skipExtensions.includes(ext);
  }

  function access(project, input = '.', { deleted = false } = {}) {
    if (typeof input !== 'string' || !input || input.includes('\0') || path.isAbsolute(input)
      || input.split(path.sep).includes('..')) throw new Error('拒绝越界路径。');
    const logical = path.resolve(project.root, input);
    const relative = path.relative(project.root, logical);
    if (!within(project.root, logical)) throw new Error('拒绝越界路径。');
    if (!pathAllowed(relative) || !pathAllowed(input)) throw new Error('该路径命中敏感或忽略规则。');
    assertSafe(relative);
    let real;
    try {
      real = fs.realpathSync(logical);
    } catch (error) {
      if (!deleted || error.code !== 'ENOENT') throw new Error('无法读取项目路径。');
      // 删除项也沿现存父路径检查，避免已换向的父级绕过边界。
      let parent = path.dirname(logical);
      for (;;) {
        try {
          real = path.join(fs.realpathSync(parent), path.relative(parent, logical));
          break;
        } catch (parentError) {
          if (parentError.code !== 'ENOENT' || parent === project.root) throw new Error('无法检查删除路径。');
          parent = path.dirname(parent);
        }
      }
      if (within(project.root, real) && pathAllowed(path.relative(project.root, real))) {
        assertSafe(path.relative(project.root, real));
        return { relative, logical, real, missing: true };
      }
    }
    if (!within(project.root, real)) throw new Error('拒绝指向项目外的路径。');
    if (!pathAllowed(path.relative(project.root, real))) throw new Error('真实路径命中敏感或忽略规则。');
    assertSafe(path.relative(project.root, real));
    return { relative, logical, real, stat: fs.statSync(real) };
  }

  function* walk(project, start, depth, seen = new Set()) {
    if (!start.stat.isDirectory()) {
      yield start;
      return;
    }
    if (seen.has(start.real)) return;
    seen.add(start.real);
    if (depth === 0) return;
    const dir = fs.opendirSync(start.real);
    try {
      for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
        let child;
        try {
          child = access(project, path.join(start.relative, entry.name));
          if (child.stat.isDirectory() && entry.isSymbolicLink()) continue;
          if (!child.stat.isDirectory() && !child.stat.isFile()) continue;
          if (child.stat.isFile()) {
            if (child.stat.size > byteLimit) continue;
            child.content = textFile(child.real);
          }
        } catch {
          continue;
        }
        yield child;
        if (child.stat.isDirectory()) yield* walk(project, child, depth - 1, seen);
      }
    } finally {
      dir.closeSync();
    }
  }

  function mapFile(project) {
    for (const name of ['PROJECT_MAP.md', '项目活地图.md']) {
      try {
        const entry = access(project, name);
        if (!entry.stat.isFile()) continue;
        assertSafe(textFile(entry.real));
        return name;
      } catch {
        // 项目地图可选，忽略不存在或不能安全读取的文件。
      }
    }
  }

  function repoList({ project, path: scope, depth, requires } = {}) {
    if (project === undefined) {
      const configured = coderEngines(config);
      const engines = Object.keys(configured);
      const sandboxed = engines.filter(name => configured[name]?.type === 'codex');
      return { projects: projects.map(([alias, settings]) => {
        let current;
        try { current = getProject(alias); } catch {}
        const available = settings.access === 'review' || current?.workspace
          ? sandboxed : engines;
        return {
          alias, exists: !!current, access: settings.access, allowCoder: settings.allowCoder,
          engines: settings.access === 'read' ? [] : available,
          ...(current?.workspace ? { workspace: true } : {}),
          ...(!config.multiDevice && settings.commitBranch ? { commitBranch: settings.commitBranch } : {}),
        };
      }) };
    }
    const selected = getProject(project);
    if (typeof requires === 'string') assertSafe(requires);
    const tools = requiredTools(requires);
    const start = access(selected, scope);
    const entries = [];
    let truncated = false;
    for (const entry of walk(selected, start, boundedInt(depth, 2, 4, 0))) {
      if (entries.length >= 120) { truncated = true; break; }
      if (entry.stat.isFile() && entry.content === undefined) textFile(entry.real);
      entries.push({ path: entry.relative, type: entry.stat.isDirectory() ? 'directory' : 'file' });
    }
    const map = mapFile(selected);
    return {
      capabilities: { ...permissions(config.projects[project]), missing_tools: tools, version: '2.4', deploy: false, push: false,
        codex_ready: executable(coderEngines(config).codex?.command ?? (coderEngines(config).codex ? 'codex' : null)),
        timeout: config.timeoutMs ?? 'auto' },
      project, path: start.relative || '.', entries, truncated, access: selected.access, allowCoder: selected.allowCoder,
      ...(selected.workspace ? { workspace: true } : {}), ...(map ? { map_file: map } : {}),
    };
  }

  function fileRead({ project, path: scope, offset, limit } = {}) {
    if (scope === undefined) throw new Error('请提供文件路径。');
    const entry = access(getProject(project), scope);
    if (!entry.stat.isFile()) throw new Error('仅允许读取普通文件。');
    const content = textFile(entry.real);
    assertSafe(content);
    const lines = content ? content.split(/\r?\n/) : [];
    if (content.endsWith('\n')) lines.pop();
    const start = boundedInt(offset, 1, Number.MAX_SAFE_INTEGER);
    const page = lines.slice(start - 1, start - 1 + boundedInt(limit, 150, 1000));
    return {
      project, path: entry.relative, offset: start, total_lines: lines.length,
      lines: page.map((text, index) => ({ line: start + index, text })),
    };
  }

  function globRegex(glob) {
    if (glob === undefined) return null;
    if (typeof glob !== 'string' || !glob || glob.length > 200) throw new Error('glob 格式无效。');
    const escaped = glob.match(/\*\*\/|\*\*|\*|\?|[^*?]+/g).map(token => {
      if (token === '**/') return '(?:.*/)?';
      if (token === '**') return '.*';
      if (token === '*') return '[^/]*';
      if (token === '?') return '[^/]';
      return token.replace(/[.*+?^\${}()|[\]\\]/g, '\\$&');
    }).join('');
    return new RegExp('^' + escaped + '$');
  }

  async function codeSearch({ project, path: scope, pattern, glob, ignore_case = false } = {}) {
    if (typeof pattern !== 'string' || !pattern || pattern.length > 512 || typeof ignore_case !== 'boolean') {
      throw new Error('需要长度不超过 512 字符的正则表达式。');
    }
    const flags = ignore_case ? 'i' : '';
    try { new RegExp(pattern, flags); } catch { throw new Error('检索正则格式无效。'); }
    const filter = globRegex(glob);
    const selected = getProject(project);
    const start = access(selected, scope);
    const files = [];
    let total = 0;
    let truncated = false;
    for (const entry of walk(selected, start, 64)) {
      if (!entry.stat.isFile() || (filter && !filter.test(glob.includes('/') ? entry.relative : path.basename(entry.relative)))) continue;
      const text = entry.content ?? textFile(entry.real);
      total += Buffer.byteLength(text);
      if (total > 8 * 1024 * 1024 || files.length >= 2_000) { truncated = true; break; }
      const safe = redactLogs(text);
      files.push([entry.relative, safe.text]);
    }
    const result = await new Promise((resolve, reject) => {
      const job = new Worker(`
        const { workerData, parentPort } = require('node:worker_threads');
        const { files, pattern, flags } = workerData;
        const matcher = new RegExp(pattern, flags);
        const matches = [];
        search: for (const [path, text] of files) {
          for (const [index, line] of text.split(/\\r?\\n/).entries()) {
            if (line === '[已隐藏疑似密钥行]' || !matcher.test(line)) continue;
            matches.push({ path, line: index + 1, text: line });
            if (matches.length > 80) break search;
          }
        }
        parentPort.postMessage(matches);
      `, { eval: true, workerData: { files, pattern, flags } });
      const timer = setTimeout(() => {
        void job.terminate();
        reject(new Error('检索正则执行超时，请缩小范围或简化表达式。'));
      }, 2_000);
      job.once('message', value => { clearTimeout(timer); resolve(value); });
      job.once('error', () => { clearTimeout(timer); reject(new Error('检索任务失败。')); });
      job.once('exit', code => {
        clearTimeout(timer);
        if (code !== 0) reject(new Error('检索任务已停止。'));
      });
    });
    return { project, matches: result.slice(0, 80).map(item => ({ ...item, text: truncate(item.text, 4_000) })), truncated: truncated || result.length > 80 };
  }

  function gitInspect({ project, path: scope, include_diff = true, max_diff_chars, log_n, commit, offset, view, base, ref } = {}, { compact = false } = {}) {
    const selected = getProject(project);
    const relative = access(selected, scope, { deleted: true }).relative;
    if (view !== undefined && (!['compare', 'merge_base', 'file', 'history', 'blame', 'branches', 'tags', 'worktrees', 'stash'].includes(view)
      || commit !== undefined)) throw new Error('view 无效或与 commit 冲突。');
    const comparing = view === 'compare' || view === 'merge_base';
    if (comparing && !base || !comparing && base !== undefined || !view && ref !== undefined) throw new Error('请检查 base 和 ref 参数。');
    if (!view && offset !== undefined && commit === undefined) throw new Error('offset 仅适用于提交补丁。');
    if (selected.workspace) {
      if (view || commit !== undefined) throw new Error('请使用具体 Git 子仓库别名读取提交。');
      return {
        project, workspace: true, access: selected.access, allowCoder: selected.allowCoder, branch: null, head: null,
        warning: '目录模式没有统一的 Git 基线。查差异请指定具体子仓库别名。',
      };
    }
    const selectedPaths = relative ? [relative] : [];
    const output = args => utf8(git(selected, args));
    const top = output(['rev-parse', '--show-toplevel']).replace(/\n$/, '');
    if (fs.realpathSync(top) !== selected.root) throw new Error('项目白名单目录必须是 Git 仓库根目录。');
    const opt = (args, fallback) => {
      try { return output(args).trim(); } catch { return fallback; }
    };
    const branch = opt(['symbolic-ref', '--quiet', '--short', 'HEAD'], 'detached');
    const head = opt(['rev-parse', '--short', 'HEAD'], null);
    const logCount = boundedInt(log_n, 5, 20, 0);
    const limit = boundedInt(max_diff_chars, 12_000, 60_000);
    if (typeof include_diff !== 'boolean') throw new Error('include_diff 必须为布尔值。');
    const gitDiffOptions = ['--no-ext-diff', '--no-textconv', '--no-renames', '--no-color',
      '--no-relative', '--ignore-submodules=all', '--word-diff=none'];
    const cache = new Map();
    function safeBlob(id) {
      if (/^0+$/.test(id)) return true;
      if (!cache.has(id)) {
        let accepted = false;
        try {
          const size = Number(output(['cat-file', '-s', id]).trim());
          if (Number.isSafeInteger(size) && size <= byteLimit) {
            output(['cat-file', 'blob', id]);
            accepted = true;
          }
        } catch {}
        cache.set(id, accepted);
      }
      return cache.get(id);
    }
    function safePath(name) {
      try {
        const entry = access(selected, name, { deleted: true });
        if (entry.missing) return true;
        if (!entry.stat.isFile() || fs.lstatSync(entry.logical).isSymbolicLink()) return false;
        textFile(entry.real);
        return true;
      } catch {
        return false;
      }
    }
    const excluded = new Set();
    const collect = args => {
      const records = nullFields(git(selected, [...args, '--raw', '--no-abbrev', '-z', '--', ...selectedPaths]));
      const names = [];
      for (let index = 0; index < records.length; index += 2) {
        const [oldType, newType, oldId, newId] = records[index].slice(1).split(' ');
        const name = records[index + 1];
        if (!['000000', '100644', '100755'].includes(oldType) || !['000000', '100644', '100755'].includes(newType)
          || !safePath(name) || !safeBlob(oldId) || !safeBlob(newId)) {
          excluded.add(name);
          continue;
        }
        names.push(name);
      }
      return { args, names };
    };
    function resolveRef(value) {
      if (typeof value !== 'string' || !/^[\p{L}\p{N}_][\p{L}\p{N}._/-]{0,254}$/u.test(value)
        || value.includes('..') || value.includes('//')) throw new Error('请提供提交哈希或明确的分支、标签名。');
      const rev = name => output(['rev-parse', '--verify', '--end-of-options', name + '^{commit}']).trim();
      if (value === 'HEAD' || value.startsWith('refs/')) return rev(value);
      const hits = ['heads', 'remotes', 'tags'].map(kind => 'refs/' + kind + '/' + value)
        .filter(name => opt(['show-ref', '--verify', '--hash', name], ''));
      if (hits.length > 1) throw new Error('分支与标签同名，请使用完整 refs 名称。');
      if (hits.length) return rev(hits[0]);
      if (!/^[a-f0-9]{7,64}$/i.test(value)) throw new Error('未找到指定分支或标签。');
      return rev(value);
    }
    function page(text, key) {
      assertSafe(text);
      const start = boundedInt(offset, 0, text.length, 0);
      let pos = 0, part = '', more = false;
      for (const ch of text) {
        if (pos >= start + limit) { more = true; break; }
        if (pos++ >= start) part += ch;
      }
      if (pos < start) throw new Error('offset 超过文本长度。');
      return { [key]: part, offset: start, next_offset: more ? pos : null, truncated: more };
    }
    if (view && !comparing) {
      const perFile = ['file', 'history', 'blame'].includes(view);
      if (!perFile && (ref !== undefined || relative)) throw new Error('列表查询不需要 ref 或 path。');
      const result = { project, view };
      let text;
      if (perFile) {
        if (!relative) throw new Error('需要文件 path。');
        const id = resolveRef(ref ?? 'HEAD');
        result.revision = id;
        if (view === 'history') {
          text = output(['log', '--follow', '--no-show-signature', '--format=%H %cs %s', '-n',
            String(boundedInt(log_n, 20, 20)), id, '--', relative]);
        } else {
          const row = output(['ls-tree', '--full-tree', id, '--', relative]);
          const blob = /^100(?:644|755) blob ([a-f0-9]+)\t/.exec(row)?.[1];
          if (!blob || !safeBlob(blob)) throw new Error('历史文件不存在或不是可读取的普通文本。');
          text = output(['cat-file', 'blob', blob]);
          assertSafe(text);
          if (view === 'blame') {
            const raw = output(['blame', '--line-porcelain', id, '--', relative]);
            let header;
            const lines = [];
            for (const line of raw.split('\n')) {
              const match = /^([a-f0-9]{40,64}) \d+ (\d+)/.exec(line);
              if (match) header = match;
              if (line.startsWith('\t') && header) lines.push(header[2] + ' ' + header[1] + ' ' + line.slice(1));
            }
            text = lines.join('\n');
          }
        }
      } else if (view === 'worktrees') {
        text = output(['worktree', 'list', '--porcelain']).trim().split('\n\n').map((block, i) => {
          const lines = block.split('\n');
          const label = lines[0] === 'worktree ' + selected.root ? 'current' : 'worktree-' + (i + 1);
          return [label, ...lines.filter(line => /^(HEAD |branch refs\/heads\/|detached$|bare$)/.test(line))].join(' ');
        }).join('\n');
      } else if (view === 'stash') {
        text = output(['stash', 'list', '--format=%gd %H %gs']);
      } else {
        const refs = view === 'tags' ? ['refs/tags'] : ['refs/heads', 'refs/remotes'];
        text = output(['for-each-ref', '--format=%(refname) %(objectname)', ...refs]);
      }
      return { ...result, ...page(text, 'text') };
    }
    if (commit !== undefined || comparing) {
      let id, parents, range;
      if (comparing) {
        id = resolveRef(ref ?? 'HEAD');
        const from = resolveRef(base);
        range = [view === 'merge_base' ? output(['merge-base', from, id]).trim() : from, id];
      } else {
        if (typeof commit !== 'string' || !/^[0-9a-f]{7,64}$/i.test(commit)) throw new Error('commit 需要 Git 提交哈希。');
        const matches = output(['rev-parse', '--disambiguate=' + commit.toLowerCase()]).trim().split('\n');
        id = matches[0];
        if (!id || matches.length !== 1 || output(['cat-file', '-t', id]).trim() !== 'commit') {
          throw new Error('提交不存在或哈希不唯一，请提供完整提交哈希。');
        }
        const parentText = output(['show', '-s', '--format=%P', id, '--']).trim();
        parents = parentText ? parentText.split(' ') : [];
        range = parents.length ? [parents[0], id] : ['--root', id];
      }
      const section = collect(['diff-tree', '-r', '--no-commit-id', ...gitDiffOptions, ...range]);
      const patch = utf8(diff(section));
      assertSafe(patch);
      assertSafe(patch.replace(/^[ +\-]/gm, ''));
      const stat = diffStat([section]);
      assertSafe(JSON.stringify(stat));
      return {
        project, ...(comparing ? { view, revision: id, base: range[0] } : { commit: id, parents, base: parents[0] ?? null }),
        excluded_count: excluded.size, diff_stat: stat, ...(include_diff ? page(patch, 'commit_diff') : {}),
      };
    }
    const unstaged = collect(['diff', ...gitDiffOptions]);
    const staged = collect(['diff', '--cached', ...gitDiffOptions]);
    const records = nullFields(git(selected, [
      'status', '--short', '--branch', '-z', '--no-renames', '--untracked-files=all', '--', ...selectedPaths,
    ]));
    const status = [];
    const changed = [];
    for (const line of records) {
      if (line.startsWith('## ')) { status.push(line); continue; }
      const name = line.slice(3);
      if (!excluded.has(name) && safePath(name)) {
        status.push(line.slice(0, 3) + (/^[A-Za-z0-9._/-]+$/.test(name) ? name : JSON.stringify(name)));
        changed.push(name);
      }
    }
    // 分批使用字面路径，并且在截断之前检查所有差异。
    function diff({ args, names }, flags = ['--patch']) {
      if ((!include_diff && flags[0] === '--patch') || !names.length) return Buffer.alloc(0);
      const segments = [];
      let batch = [];
      let size = 0;
      for (const name of names) {
        const bytes = Buffer.byteLength(name) + 1;
        if (size + bytes > 32_768 && batch.length) {
          segments.push(git(selected, [...args, ...flags, '--', ...batch]));
          batch = [];
          size = 0;
        }
        batch.push(name);
        size += bytes;
      }
      if (batch.length) segments.push(git(selected, [...args, ...flags, '--', ...batch]));
      return Buffer.concat(segments);
    }

    function diffStat(sections) {
      const byPath = new Map();
      let insertions = 0;
      let deletions = 0;
      for (const section of sections) {
        const paths = new Set(section.names);
        for (const record of nullFields(diff(section, ['--numstat', '-z']))) {
          const match = /^(\d+)\t(\d+)\t([\s\S]+)$/.exec(record);
          if (!match || !paths.has(match[3])) continue;
          const [, added, removed, file] = match;
          const row = byPath.get(file) ?? { path: file, insertions: 0, deletions: 0 };
          row.insertions += Number(added);
          row.deletions += Number(removed);
          insertions += Number(added);
          deletions += Number(removed);
          byPath.set(file, row);
        }
      }
      return {
        files_changed: byPath.size, insertions, deletions,
        files: [...byPath.values()].slice(0, 50), truncated: byPath.size > 50,
      };
    }

    const log = head && logCount
      ? output(['log', '--no-decorate', '--format=%h %s', '-n', String(logCount), '--', ...selectedPaths]).trim() : '';
    const current = utf8(diff(unstaged));
    const index = utf8(diff(staged));
    const summary = status.join('\n');
    for (const [label, text] of [
      ['分支', branch], ['Git 状态', summary], ['提交记录', log],
      ['未暂存差异', current.replace(/^[+-]/gm, '')], ['已暂存差异', index.replace(/^[+-]/gm, '')],
      ['未暂存差异', current], ['已暂存差异', index],
    ]) {
      try { assertSafe(text); } catch (error) { throw new Error(`${label}${error.message}`); }
    }
    const result = { project, branch, head, status: summary, log, changed_files: changed };
    if (!include_diff) return result;
    if (!compact) return { ...result, unstaged_diff: truncate(current, limit), staged_diff: truncate(index, limit) };
    // 自动随任务返回时，暂存和未暂存补丁共用一份字符预算。
    const currentLimit = Math.max(Math.floor(limit / 2), limit - index.length);
    const unstagedDiff = shorten(current, currentLimit);
    return {
      ...result, unstaged_diff: unstagedDiff, staged_diff: shorten(index, limit - unstagedDiff.length),
      diff_stat: diffStat([unstaged, staged]),
    };
  }

  return { repoList, fileRead, codeSearch, gitInspect, getProject, access, assertSafe, redactLogs, secretHits };
}

const CONTEXT_IDLE_MS = 60 * 60_000;
const KIB = 1024;
const CONTEXT_HINT = '这个项目近期的工具回传较多。当前步骤做完后，可以开个新对话继续。';
const CONTEXT_READ_TOOLS = new Set(['file_read', 'code_search', 'git_inspect']);

function trackContext(contexts, name, args, result) {
  const finishedJob = name === 'coder_check' && result.status !== 'running';
  if (!finishedJob && !CONTEXT_READ_TOOLS.has(name)) return;

  const project = finishedJob ? result.project : args.project;
  const now = Date.now();
  let context = contexts.get(project);
  if (!context || now - context.lastRead >= CONTEXT_IDLE_MS) {
    context = { lastRead: now, bytes: 0, largeResults: 0, sizes: new Map(), reminded: false };
    contexts.set(project, context);
  }
  context.lastRead = now;
  if (context.reminded) return;

  const content = JSON.stringify(result);
  const key = finishedJob ? result.job_id : createHash('sha256').update(name).update(content).digest('hex');
  const bytes = Buffer.byteLength(content, 'utf8');
  const previous = context.sizes.get(key) ?? 0;
  if (bytes <= previous) return;
  context.sizes.set(key, bytes);
  context.bytes += bytes - previous;
  if (previous < 16 * KIB && bytes >= 16 * KIB) context.largeResults += 1;

  // 流量只反映本工具回传。连续小返回与少数大返回采用不同的触发门槛。
  if ((context.bytes >= 128 * KIB && context.sizes.size >= 12)
    || (context.bytes >= 256 * KIB && context.largeResults >= 3)) {
    result.context_hint = CONTEXT_HINT;
    context.reminded = true;
    context.sizes.clear();
  }
}

export function createAgent(config, { workbench = defaultWorkbench(), rules } = {}) {
  if (!plainObject(config) || !plainObject(config.projects)) throw new Error('缺少项目白名单配置。');
  try {
    rules ??= JSON.parse(fs.readFileSync(path.join(workbench, 'rules', 'sensitive.json'), 'utf8'));
  } catch {
    throw new Error('无法读取公共脱敏规则 rules/sensitive.json。');
  }
  const read = createReadTools(config, rules);
  const coder = createCoder({
    config, workbench, getProject: read.getProject, git,
    evidence: createEvidence({ git, access: read.access, assertSafe: read.assertSafe, textFile, shorten }),
    assertSafe: read.assertSafe, redactLogs: read.redactLogs, secretHits: read.secretHits,
  });
  const methods = new Map([
    ['repo_list', read.repoList], ['file_read', read.fileRead], ['code_search', read.codeSearch],
    ['git_inspect', read.gitInspect], ['coder_start', coder.start], ['coder_check', coder.check],
    ['coder_stop', coder.stop],
  ]);
  const contexts = new Map();
  return {
    async call(name, args = {}) {
      const method = methods.get(name);
      if (!method) throw new Error('未知工具。');
      if (!plainObject(args)) throw new Error('工具参数必须为对象。');
      if (config.multiDevice && (!config.deviceId || args.device !== config.deviceId)) {
        throw new Error('请求设备与本机不匹配，未执行。');
      }
      try {
        const snapshotProject = name === 'git_inspect' && !args.commit && !args.view
          && Object.hasOwn(config.projects, args.project) && config.projects[args.project].maintainer
          ? read.getProject(args.project) : undefined;
        const fingerprint = snapshotProject && !snapshotProject.workspace ? coder.snapshot(snapshotProject) : undefined;
        const result = await method(args);
        trackContext(contexts, name, args, result);
        if ((name === 'repo_list' || name === 'git_inspect') && args.project !== undefined) {
          const project = read.getProject(args.project);
          if (name === 'git_inspect' && !project.workspace && !args.commit && !args.view && config.projects[args.project].maintainer) {
            if (coder.snapshot(project) !== fingerprint) throw new Error('审查过程中工作区变化，请重新查看。');
            result.snapshot = fingerprint;
          }
          result.recent_jobs = coder.recentJobs(project);
          result.active_jobs = coder.activeJobs(project);
          coder.attachUpdates(result, project);
        } else if (name === 'file_read' || name === 'code_search') {
          coder.attachUpdates(result, read.getProject(args.project));
        }
        return result;
      } catch (error) {
        if (error.code && typeof error.code === 'string') throw new Error('本机文件或 Git 操作失败。');
        try { read.assertSafe(error.message); } catch { throw new Error('本机错误包含敏感信息，详情已隐藏。'); }
        throw error;
      }
    },
    close: coder.close, busy: coder.busy,
  };
}

export function instanceLock(workbench) {
  const folder = path.join(workbench, 'run');
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const lock = path.join(folder, 'mini-mcp.lock');
  const owner = `${process.pid} ${randomUUID()}\n`;
  try {
    fs.writeFileSync(lock, owner, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const reaping = lock + '.reap';
    try { fs.mkdirSync(reaping, { mode: 0o700 }); }
    catch { throw new Error('实例锁正在检查，请稍后再启动。'); }
    try {
      const old = fs.readFileSync(lock, 'utf8');
      const pid = Number(old.trim().split(' ')[0]);
      if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('已有实例锁，请在确认守护进程已停止后检查锁文件。');
      try {
        process.kill(pid, 0);
        throw new Error('另一个 mini-mcp Agent 正在运行。');
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
      if (fs.readFileSync(lock, 'utf8') !== old) throw new Error('实例锁已变化，请重新启动。');
      fs.unlinkSync(lock);
      fs.writeFileSync(lock, owner, { flag: 'wx', mode: 0o600 });
    } finally {
      fs.rmdirSync(reaping);
    }
  }
  return () => {
    try {
      if (fs.readFileSync(lock, 'utf8') === owner) fs.unlinkSync(lock);
    } catch {}
  };
}

let menu = () => {};

export function connect(config, agent, endpoint, Socket = WebSocket, report = menu) {
  report('connecting');
  const url = new URL(endpoint.href);
  const protocols = config.multiDevice ? ['mini-mcp-v2.1', 'auth.' + config.agentKey] : [];
  if (!config.multiDevice) url.searchParams.set('key', config.agentKey);
  let socket;
  let retry;
  let watchdog;
  let heartbeat;
  let closed = false;
  let failures = 0;
  let activeCalls = 0;
  let disconnectedTimer;
  let probeTimeout;
  let probe;
  let lastCheck = -Infinity;
  let conflict = false;
  function log(message) {
    console.error(new Date().toISOString(), 'mini-mcp', message);
  }
  function diagnose() {
    if (Socket !== WebSocket || Date.now() - lastCheck < 60_000) return;
    lastCheck = Date.now();
    const target = new URL('/health', endpoint);
    target.protocol = 'https:';
    // No OAuth, device identifier or Agent credential in this request.
    fetch(target, { redirect: 'error', signal: AbortSignal.timeout(5000) })
      .then(response => {
        void response.body?.cancel().catch(() => {});
        log('断线时健康页 HTTP ' + response.status);
      }, error => {
        const code = error.cause?.code;
        log('断线时健康页' + (error.name === 'TimeoutError' ? '超时' :
          ['ECONNREFUSED','ENOTFOUND','ECONNRESET','ETIMEDOUT'].includes(code) ? '连接失败 ' + code : '不可达'));
      });
  }
  function offline() {
    if (closed || disconnectedTimer) return;
    disconnectedTimer = setTimeout(() => notifyCompletion('offline'), 60_000);
    disconnectedTimer.unref();
  }
  function schedule(reason, code) {
    if (closed || retry) return;
    offline();
    const delay = Math.min(5000, 350 * 2 ** Math.min(failures++, 4)) + Math.floor(Math.random() * 250);
    report('offline', reason, code);
    log(reason + '，' + delay + 'ms 后重试');
    if (failures >= 2 || code === 1006) diagnose();
    retry = setTimeout(() => { retry = undefined; open(); }, delay);
  }
  function open() {
    let connection;
    try { connection = new Socket(url, protocols); } catch { schedule('连接异常'); return; }
    socket = connection;
    let lastPong = Date.now();
    let connectedAt;
    let confirmed = false;
    const current = () => !closed && socket === connection;
    function retire(reason, code) {
      if (!current()) return;
      socket = undefined;
      clearTimeout(watchdog);
      clearInterval(heartbeat);
      clearTimeout(probeTimeout);
      probeTimeout = probe = undefined;
      if (code === 4000 && config.multiDevice) {
        conflict = true;
        report('conflict');
        clearTimeout(disconnectedTimer);
        notifyCompletion('offline');
        log('设备被另一连接替换（关闭码 4000），暂停重连。请核对两台电脑的设备名和密钥。');
        return;
      }
      if (connectedAt !== undefined && lastPong - connectedAt >= 30_000) failures = 0;
      schedule(reason, code);
      // 代理失联时 close 回调可能一直不来，重连不依赖旧连接完成关闭。
      if (code === undefined) {
        try { connection.close(); } catch {}
      }
    }
    const send = value => {
      if (!current() || connection.readyState !== Socket.OPEN) return;
      try { connection.send(JSON.stringify(value)); } catch { retire('发送失败'); }
    };
    watchdog = setTimeout(() => retire('握手超时'), 15_000);
    connection.addEventListener('open', () => {
      if (!current()) {
        try { connection.close(); } catch {}
        return;
      }
      clearTimeout(watchdog);
      connectedAt = Date.now();
      lastPong = connectedAt;
      report('connecting');
      let lastTick = connectedAt;
      probe = (reason = '心跳超时') => {
        if (!current() || probeTimeout) return;
        report('checking');
        probeTimeout = setTimeout(() => retire(reason), reason === '心跳超时' ? 10000 : 5000);
        send({ type: 'ping' });
      };
      heartbeat = setInterval(() => {
        const now = Date.now();
        if (!current()) return;
        if (now - lastTick > 18_000 || now < lastTick) probe('唤醒后无响应');
        else if (now - lastPong >= 20_000) probe();
        else send({ type: 'ping' });
        lastTick = now;
      }, 10_000);
      send({ type: 'ping' });
    });
    connection.addEventListener('message', async event => {
      if (!current()) return;
      if (typeof event.data !== 'string' || event.data.length > 256_000) return;
      let request;
      try { request = JSON.parse(event.data); } catch { return; }
      if (!plainObject(request)) return;
      if (request.type === 'pong') {
        clearTimeout(disconnectedTimer);
        disconnectedTimer = undefined;
        clearTimeout(probeTimeout);
        probeTimeout = undefined;
        if (!confirmed) console.log(new Date().toISOString(), 'mini-mcp Agent 已连接。');
        confirmed = true;
        lastPong = Date.now();
        report('online');
        return;
      }
      if (request.type === 'ping') { send({ type: 'pong', id: request.id }); return; }
      const { id, tool, args } = request;
      if (typeof id !== 'string' || id.length > 100 || typeof tool !== 'string') return;
      if (activeCalls >= 8) { send({ id, error: '本机 Agent 正忙，请稍后再试。' }); return; }
      activeCalls++;
      try {
        send({ id, result: await agent.call(tool, args) });
      } catch (error) {
        send({ id, error: error.message });
      } finally {
        activeCalls--;
      }
    });
    connection.addEventListener('error', () => {
      // 给 close 事件留出报告关闭码的时间，不记录可能含地址的原始错误。
      if (!current()) return;
      clearTimeout(watchdog);
      watchdog = setTimeout(() => retire('连接异常'), 1_000);
    });
    connection.addEventListener('close', event => {
      retire(`连接中断（关闭码 ${event.code}）`, event.code);
    });
  }
  open();
  const stop = () => {
    closed = true;
    clearTimeout(probeTimeout);
    report('stopped');
    clearTimeout(disconnectedTimer);
    clearTimeout(retry);
    clearTimeout(watchdog);
    clearInterval(heartbeat);
    socket?.close();
  };
  stop.recheck = () => {
    if (closed || conflict) return;
    if (retry) {
      clearTimeout(retry);
      retry = undefined;
      open();
    } else probe?.('主动探测无响应');
  };
  return stop;
}

const MAX_JOBS = 50;
const MAX_TAIL = 200;
const LOG_LINE_BYTES = 64 * 1024;
const LOG_PARSE_BYTES = 256 * 1024;
const LOG_SCAN_BLOCK = 32 * 1024;
const LOG_TAIL_BYTES = 512 * 1024;
const LOG_TRUNCATED = '[行过长已截断]';
const KILL_GRACE_MS = 750;
const SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const MODEL_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/i;
const CODEX_REASONING_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const CODEX_SERVICE_TIERS = new Map([['standard', 'default'], ['fast', 'fast'], ['ultrafast', 'ultrafast']]);
const CODEX_SESSION_TAIL_BYTES = 1024 * 1024;
const CODER_HIDDEN_LINE = '[已隐藏疑似密钥行]';

function notifyCompletion(status, job) {
  let message = {
    done: 'mini-mcp 任务已完成，可回 Gemini 查结果',
    failed: 'mini-mcp 任务失败，可回 Gemini 查结果',
    timeout: 'mini-mcp 任务超时，可回 Gemini 查结果',
    needs_decision: 'mini-mcp 任务需要决策，可回 Gemini 查结果',
    unknown: 'mini-mcp 执行状态未知，请在本机核对',
    offline: 'mini-mcp 连接中断，请检查本机 Agent',
  }[status];
  if (!message) return;
  if (job) {
    const seconds = Math.max(0, Math.round((job.finished_at - job.started_at) / 1000));
    const passed = job.checks?.filter(check => check.exit_code === 0).length ?? 0;
    const checks = job.checks?.length ? '，已记录检查成功 ' + passed + '/' + job.checks.length : '';
    message = message.split('，')[0] + '，耗时 ' + seconds + ' 秒' + checks;
  }
  console.log(`\x07${message}`);
  if (process.platform !== 'darwin' || process.env.NODE_TEST_CONTEXT || process.env.NODE_ENV === 'test') return;
  try {
    const notification = spawn('/usr/bin/osascript', ['-e', `display notification "${message}"`], {
      stdio: 'ignore', detached: true,
    });
    notification.once('error', () => {});
    notification.unref();
  } catch {
    // 系统通知失败不影响任务状态。
  }
}

function coderEngines(config) {
  return config.engines ?? { codex: { type: 'codex', command: 'codex' } };
}

function jobNumber(value, fallback, min, max, label) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${label} 必须为 ${min} 到 ${max} 的整数。`);
  }
  return value;
}

function processGroupAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 2) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function signalJob(child, signal) {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if (error.code !== 'ESRCH') throw new Error('无法终止任务进程组，请在本机检查。');
  }
}

function commitSandboxArgs(gitDir, branch) {
  const head = `refs/heads/${branch}`;
  // 按路径提交会创建带进程号的临时索引。保留 Git 控制文件和其他分支的写保护。
  const rules = new Map([
    ['', 'write'],
    ...['HEAD', 'config', 'config.lock', 'config.worktree', 'config.worktree.lock',
      'hooks', 'info', 'refs', 'logs', 'packed-refs', 'packed-refs.lock',
      'worktrees', 'modules', 'objects/info', 'reftable'].map(file => [file, 'read']),
    ...['HEAD.lock', 'logs/HEAD', `logs/${head}`, head, `${head}.lock`].map(file => [file, 'write']),
  ]);
  const filesystem = [...rules].map(([file, access]) =>
    `${JSON.stringify(path.join(gitDir, file))} = "${access}"`).join(', ');
  return [
    '-c', 'default_permissions="mini_mcp_commit"',
    '-c', `permissions.mini_mcp_commit={extends=":workspace", network={enabled=false}, filesystem={${filesystem}}}`,
  ];
}

function engineInvocation(engine, project, resume, options, commitGitDir, readOnly, network = []) {
  const command = engine.command ?? (engine.type === 'codex' ? 'codex' : null);
  if (typeof command !== 'string' || !command || (command.includes('/') && !path.isAbsolute(command))) {
    throw new Error('引擎二进制必须是 PATH 中的命令名或绝对路径。');
  }
  if (engine.type === 'codex') {
    const sandbox = readOnly ? ['-s', 'read-only'] : commitGitDir ? commitSandboxArgs(commitGitDir, project.commitBranch)
      : network.length ? network : ['-s', 'workspace-write', '-c', 'sandbox_workspace_write.network_access=false'];
    const args = ['exec', '--ignore-user-config', '-C', project.root, ...sandbox,
      '-c', 'approval_policy="never"', '--json'];
    if (project.workspace) args.push('--skip-git-repo-check');
    if (options.model !== undefined) args.push('--model', options.model);
    args.push('-c', `model_reasoning_effort="${options.reasoning_effort}"`,
      '-c', `service_tier="${CODEX_SERVICE_TIERS.get(options.service_tier)}"`);
    args.push(...(resume ? ['resume', resume, '-'] : ['-']));
    return { command, args };
  }
  if (engine.type !== 'command' || !Array.isArray(engine.args ?? [])
    || (engine.args ?? []).some(arg => typeof arg !== 'string')) {
    throw new Error('引擎需配置为 codex 或本机 command 适配器。');
  }
  return { command, args: [...(engine.args ?? []), ...(resume ? [resume] : [])] };
}

function coderEnvironment() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^GIT_/.test(key) || /^(?:NODE_OPTIONS|AGENT_KEY|DEFAULT_DEVICE_TOKEN|OAUTH_PIN|OAUTH_SIGNING_KEY|DEVICE_REGISTRY|MINI_MCP_.+)$/.test(key)) {
      delete env[key];
    }
  }
  env.GIT_OPTIONAL_LOCKS = '0';
  env.LC_ALL = 'C';
  return env;
}

function observedCodexModel(job, codexHome) {
  if (typeof job.resume_id !== 'string' || !SESSION_ID.test(job.resume_id)) return;
  const filename = `rollout-*-${job.resume_id}.jsonl`;
  try {
    const files = fs.globSync([`sessions/*/*/*/${filename}`, `archived_sessions/${filename}`], { cwd: codexHome });
    if (files.length !== 1) return;
    const fd = fs.openSync(path.join(codexHome, files[0]), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const info = fs.fstatSync(fd);
      if (!info.isFile()) return;
      const data = Buffer.alloc(Math.min(info.size, CODEX_SESSION_TAIL_BYTES));
      const offset = info.size - data.length;
      const bytes = fs.readSync(fd, data, 0, data.length, offset);
      const lines = data.toString('utf8', 0, bytes).split('\n');
      if (offset) lines.shift();
      // 续跑复用旧会话文件，只读取当前这次执行的实际用量记录。
      for (const line of lines.reverse()) {
        if (!line.includes('"token_usage_record"')) continue;
        let entry;
        try { entry = JSON.parse(line); } catch { continue; }
        const time = Date.parse(entry.timestamp);
        const model = entry.payload?.model;
        if (entry.type === 'token_usage_record' && time >= job.started_at && time <= job.finished_at
            && typeof model === 'string' && MODEL_ID.test(model)) return model;
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Codex 未记录会话、记录格式变化或读取失败时，仍可正常返回任务结果。
  }
}

const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,79}$/;
const modeInstructions = {
  research: '只读调研现有实现、入口、可复用能力、约束与未知项。引用文件和行号，不改动项目。',
  critique: '独立只读挑刺，对照真实代码检查方案、兼容性、风险和遗漏。小问题给出修正建议，重大分歧交回决策。',
  implement: '普通编译、格式和测试错误在原范围内自行定位修复并复验，不削弱测试。禁止部署、推送和扩大权限。先对照源码检查方案。重大分歧或需扩大权限时暂停，不擅自改方案。仅在授权范围实施，自行解决普通错误，运行验收并核对变更。',
  review: '独立只读评审真实改动与验收证据。列出阻塞项、复现条件和源码位置，区分已验证与未验证，禁止修复。',
};

function coderPrompt(job, task, gitInstruction) {
  return [
    modeInstructions[job.mode], gitInstruction, '严禁读取或发送密钥。不得自行切换引擎、发布或执行范围外操作。',
    ...(job.workspace ? ['当前是普通目录模式。只处理任务指定的相对路径，遵守各子项目规则，不对父目录执行 git init。按子仓库分别核对并列出改动和验证结果。'] : []),
    '遇到重大分歧请立即停下，最终回复第一行单独写 NEEDS_DECISION，再说明证据和可选方案。',
    '否则先给结论，再给关键依据、变更和实际检查结果。结尾单独一行写“未验证：…”；禁止虚构结果。不要输出整篇源码。',
    job.contract ? '开发契约（目标、范围、约束、验收与测试）\n' + job.contract : '',
    '任务如下\n' + task,
  ].filter(Boolean).join('\n\n');
}

function createCoder({ config, workbench, getProject, evidence, git, assertSafe, redactLogs, secretHits }) {
  const engines = coderEngines(config);
  const limits = config.limits ?? {};
  const summaryLimits = {
    implement: jobNumber(limits.implement, 1500, 200, 4000, 'limits.implement'),
    research: jobNumber(limits.research, 2500, 200, 4000, 'limits.research'),
    critique: jobNumber(limits.critique, 2500, 200, 4000, 'limits.critique'),
    review: jobNumber(limits.review, 2500, 200, 4000, 'limits.review'),
  };
  const waitSeconds = jobNumber(config.waitSeconds, 0, 0, 20, 'waitSeconds');
  const diffBudget = jobNumber(limits.diff, 4000, 200, 12000, 'limits.diff');
  timing(config, 'implement');
  // 新设备不能读取迁移前或其他设备留下的任务、日志与会话。
  const stateName = config.multiDevice
    ? 'mini-mcp-jobs-' + createHash('sha256').update(JSON.stringify([config.workerUrl, config.deviceId])).digest('hex').slice(0, 24) + '.json'
    : 'mini-mcp-jobs.json';
  const statePath = path.join(workbench, 'run', stateName);
  let saved = [];
  try {
    saved = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('无法读取本机任务状态。');
  }
  if (!Array.isArray(saved)) throw new Error('本机任务状态格式无效。');
  function scanEvidence(value) {
    if (typeof value === 'string') {
      assertSafe(value);
      assertSafe(value.replace(/^[+-]/gm, ''));
    } else if (value && typeof value === 'object') {
      for (const child of Object.values(value)) scanEvidence(child);
    }
  }

  // 历史记录来自旧版本，按当前规则再次检查可回传文本。保留内部路径与请求指纹原值。
  const jobs = new Map(saved.slice(-MAX_JOBS).map(job => {
    for (const field of ['last_message', 'reason', 'unverified', 'contract', 'task_summary']) {
      if (typeof job[field] === 'string') job[field] = redactLogs(job[field]).text;
    }
    for (const field of ['stdout', 'stderr']) {
      if (Array.isArray(job[field]) && job[field].length) job[field] = redactLogs(job[field].join('\n')).text.split('\n');
    }
    for (const check of job.checks ?? []) check.command = redactLogs(check.command).text;
    if (job.git) {
      try { scanEvidence(job.git); }
      catch {
        delete job.git;
        job.diff_error = '历史证据命中当前脱敏规则，已隐藏。';
      }
    }
    return [job.job_id, job];
  }));
  const finished = job => job.status !== 'running' && Number.isFinite(job.finished_at);
  const persistedFinishedIds = () => new Set([...jobs.values()].filter(finished).map(job => job.job_id));
  let persisted = persistedFinishedIds();
  const running = new Map();
  const pending = new Set();

  async function startAndWait(args) {
    const result = start(args);
    const state = running.get(result.job_id);
    if (!waitSeconds || result.replayed || !state || ['complex', 'integration'].includes(args.size)) return result;
    let timer;
    try {
      await Promise.race([state.closed, new Promise(resolve => {
        timer = setTimeout(resolve, waitSeconds * 1000);
      })]);
    } finally { clearTimeout(timer); }
    if (running.has(result.job_id)) return result;
    return check({ job_id: result.job_id, tail_lines: 0, include_diff: false });
  }

  function attachUpdates(result, project) {
    if (!pending.size) return;
    const recent = result.recent_jobs ?? recentJobs(project);
    const updates = recent.filter(item => pending.has(item.job_id));
    if (!updates.length) return;
    if (result.recent_jobs) {
      for (const item of updates) item.new_result = true;
    } else {
      result.job_updates = updates;
    }
    for (const item of updates) pending.delete(item.job_id);
  }
  let saveTimer;
  let closing = false;

  function persist() {
    clearTimeout(saveTimer);
    saveTimer = undefined;
    const folder = path.dirname(statePath);
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    const temporary = path.join(folder, `.mini-mcp-jobs-${randomUUID()}.tmp`);
    try {
      fs.writeFileSync(temporary, JSON.stringify([...jobs.values()]) + '\n', { flag: 'wx', mode: 0o600 });
      fs.renameSync(temporary, statePath);
      persisted = persistedFinishedIds();
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }

  function scheduleSave() {
    if (closing || saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      try {
        persist();
      } catch {
        console.error('mini-mcp 无法保存任务日志，请在本机检查状态目录。');
      }
    }, 500);
    saveTimer.unref();
  }

  let recovered = false;
  for (const job of jobs.values()) {
    if (job.status !== 'running') continue;
    job.status = job.request_id || processGroupAlive(job.pid) ? 'unknown' : 'failed';
    job.finished_at = Date.now();
    job.reason = '守护进程重启，无法确认原任务结果，请在本机核对进程和实际改动，禁止盲目重派。';
    recovered = true;
  }
  if (recovered) {
    persist();
    notifyCompletion('unknown');
  }

  function validateRequest(id) {
    if (typeof id !== 'string' || !REQUEST_ID.test(id)) throw new Error('request_id 必须是 8–80 位字母、数字、下划线或连字符。');
    assertSafe(id);
  }

  // 任务详情仅保留 50 条。另留不可逆的空标记，防止历史请求在清理、崩溃后重新执行。
  function receipt(id) {
    const hash = createHash('sha256').update(JSON.stringify([stateName, id])).digest('hex');
    return path.join(workbench, 'run', 'mini-mcp-requests', hash);
  }

  function lookup(id) {
    validateRequest(id);
    const old = [...jobs.values()].find(item => item.request_id === id);
    return old && requireJob(old.job_id);
  }

  function requireJob(id) {
    if (typeof id !== 'string' || !jobs.has(id)) throw new Error('任务不存在或已超出保留范围。');
    const job = jobs.get(id);
    if (getProject(job.project).root !== job.project_root) throw new Error('任务所属项目已更换目录。');
    return job;
  }

  function publicJob(job) {
    return {
      ...(job.request_id ? { request_id: job.request_id } : {}),
      ...(job.runtime ? { runtime: job.runtime } : {}),
      ...(job.commit_id ? { commit_id: job.commit_id } : {}),
      mode: job.mode ?? 'implement',
      ...(job.workspace ? { workspace: true } : {}),
      job_id: job.job_id, project: job.project, engine: job.engine, status: job.status,
      started_at: new Date(job.started_at).toISOString(), base_head: job.base_head,
      ...(job.codex_options ? { codex_options: job.codex_options } : {}),
      ...(job.model ? { model: job.model } : {}),
    };
  }

  function activeJobs(project) {
    return [...jobs.values()].filter(job => (['running', 'unknown'].includes(job.status) || processGroupAlive(job.pid))
      && job.project === project.alias && job.project_root === project.root).map(publicJob);
  }

  function recentJobs(project) {
    return [...jobs.values()].reverse()
      .filter(job => persisted.has(job.job_id) && job.project === project.alias && job.project_root === project.root)
      .sort((a, b) => b.finished_at - a.finished_at)
      .slice(0, 3)
      .map(job => ({
        ...(job.request_id ? { request_id: job.request_id, mode: job.mode } : {}),
        job_id: job.job_id, status: job.status,
        ...(job.resume_id && (!job.mode || job.mode === 'implement') && job.status !== 'unknown' ? { resume_id: job.resume_id } : {}),
        task: job.task_summary ?? '',
        last_message: shorten(redactLogs(stripColor(job.last_message ?? '')).text, 300),
        finished_at: new Date(job.finished_at).toISOString(),
      }));
  }

  function makeRoom() {
    while (jobs.size >= MAX_JOBS) {
      const inactive = [...jobs.values()].find(job => !['running', 'unknown'].includes(job.status) && !processGroupAlive(job.pid));
      if (!inactive) throw new Error('任务槽已满，请等待任务结束。');
      pending.delete(inactive.job_id);
      jobs.delete(inactive.job_id);
    }
  }

  function logStream(stream, job, key, parseEvents) {
    const rows = job[key];
    let retainedBytes = 0;
    let prefix = Buffer.alloc(LOG_PARSE_BYTES);
    let prefixBytes = 0;
    let overlap = '';
    let segment = '';
    let overflow = false;
    let hidden = false;
    let privateBlock = false;
    let continuedPrivateBlock = false;
    stream.setEncoding('utf8');

    const unescapeJson = text => text.replace(/\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})/g, escape => JSON.parse('"' + escape + '"'));

    function scan(text, fragment) {
      const plain = stripColor(text);
      const decoded = unescapeJson(plain);
      if (secretHits(plain, fragment).length || secretHits(decoded, fragment).length) hidden = true;
      // 重叠窗口也检查私钥头尾，头尾按出现顺序更新，下一行继续沿用。
      for (const match of decoded.matchAll(/-----(BEGIN|END) [A-Z0-9 ]*PRIVATE KEY-----/g)) {
        if (match[1] === 'BEGIN' || privateBlock) hidden = true;
        privateBlock = match[1] === 'BEGIN';
      }
    }

    function scanSegment(final = false) {
      // 人造边界用哨兵标记，避免把窗口边缘误当作配置行或词语边界。
      scan(overlap + segment + (final ? '' : '\u0000'), !final);
      if (!final) {
        overlap = 'A' + (overlap + segment).slice(-LOG_SCAN_BLOCK);
        segment = '';
      }
    }

    function append(text) {
      if (!overflow) {
        const bytes = Buffer.from(text);
        const remaining = prefix.length - prefixBytes;
        const copied = bytes.copy(prefix, prefixBytes, 0, Math.min(remaining, bytes.length));
        prefixBytes += copied;
        overflow = bytes.length > remaining;
      }
      for (let offset = 0; offset < text.length;) {
        // 保留刚填满的块，直到确认还有后续内容，独立配置行留到真实换行再判断。
        if (segment.length === LOG_SCAN_BLOCK) scanSegment();
        const end = Math.min(offset + LOG_SCAN_BLOCK - segment.length, text.length);
        segment += text.slice(offset, end);
        offset = end;
      }
    }

    function emit() {
      scanSegment(true);
      const truncated = overflow || prefixBytes > LOG_LINE_BYTES;
      let visible;
      if (!overflow) {
        const complete = prefix.toString('utf8', 0, prefixBytes);
        // 完整的长行还可验证横跨多个窗口的赋值，并按 JSON 结构解析会话 ID。
        if (truncated) scan(complete, false);
        visible = stripColor(complete).replace(/\r$/, '');
      }
      if (parseEvents && visible?.startsWith('{')) {
        try {
          const event = JSON.parse(visible);
          if (event && ['thread.started', 'session.started', 'session.created'].includes(event.type)) {
            const session = event.thread_id ?? event.session_id;
            if (typeof session === 'string' && SESSION_ID.test(session)) job.resume_id = session;
          }
          if (event?.type === 'item.completed' && event.item?.type === 'agent_message' && typeof event.item.text === 'string') {
            const message = continuedPrivateBlock ? CODER_HIDDEN_LINE : redactLogs(stripColor(event.item.text)).text.trim();
            job.last_message = shorten(message, summaryLimits[job.mode]);
            job.summary_truncated = job.last_message !== message;
            const unverified = /^未验证(?:项)?[：:][ \t]*(.+)$/m.exec(message);
            job.unverified = unverified ? shorten(unverified[1], 300) : undefined;
          }
          if (event?.type === 'item.completed' && event.item?.type === 'command_execution'
            && typeof event.item.command === 'string' && Number.isSafeInteger(event.item.exit_code)) {
            // 仅记录 CLI 实际发出的命令事件。退出码不等同于用例全部执行。
            const command = hidden ? CODER_HIDDEN_LINE : redactLogs(stripColor(event.item.command)).text;
            job.checks.push({ command: shorten(command, 240), exit_code: event.item.exit_code });
            if (job.checks.length > 10) {
              job.checks.shift();
              job.checks_truncated = true;
            }
          }
        } catch {
          // 普通文本或无法解析的 JSONL 保持为日志。
        }
      }
      // 过长且不完整的行保留提示，避免回显横跨多个窗口的未闭合凭据。
      const preview = overflow ? '' : stripColor(new TextDecoder().decode(
        prefix.subarray(0, Math.min(prefixBytes, LOG_LINE_BYTES)), { stream: true },
      ));
      const row = hidden ? CODER_HIDDEN_LINE : truncated ? preview + LOG_TRUNCATED : visible;
      rows.push(row);
      retainedBytes += Buffer.byteLength(row);
      if (hidden) job.redacted_count += 1;
      while (rows.length > MAX_TAIL || retainedBytes > LOG_TAIL_BYTES) {
        retainedBytes -= Buffer.byteLength(rows.shift());
      }
      scheduleSave();
      prefixBytes = 0;
      overlap = '';
      segment = '';
      overflow = false;
      continuedPrivateBlock = privateBlock;
      hidden = privateBlock;
    }

    stream.on('data', chunk => {
      let offset = 0;
      while (offset < chunk.length) {
        const newline = chunk.indexOf('\n', offset);
        const end = newline === -1 ? chunk.length : newline;
        append(chunk.slice(offset, end));
        if (newline === -1) break;
        emit();
        offset = newline + 1;
      }
    });
    stream.on('end', () => {
      if (prefixBytes || overflow) emit();
      prefix = null;
    });
  }

  function terminate(state, status) {
    if (state.desired) return;
    signalJob(state.child, 'SIGTERM');
    state.desired = status;
    state.kill = setTimeout(() => {
      try {
        signalJob(state.child, 'SIGKILL');
      } catch {
        console.error('mini-mcp 无法结束任务进程组，请在本机检查。');
      }
    }, KILL_GRACE_MS);
  }

  function start({ project: alias, task, engine: name = 'codex', resume_id: requested,
    request_id: requestId, mode = config.multiDevice ? undefined : 'implement', contract,
    model, reasoning_effort: effort, service_tier: tier, size, network = 'offline',
    commit_files: files, commit_branch: branch, snapshot, requires }) {
    if (closing) throw new Error('本机 Agent 正在停止。');
    const project = getProject(alias);
    if (project.access === 'read') throw new Error('项目仅可浏览，未开启 allowCoder 或 allowReview。');
    if (typeof task !== 'string' || !task.trim() || task.length > 256_000) {
      throw new Error('task 需为非空文本，长度最多 256000 字符。');
    }
    assertSafe(task);
    const committing = mode === 'local_commit' && config.multiDevice;
    if (!committing && [files, branch, snapshot].some(v => v !== undefined)) throw new Error('提交参数只适用于 local_commit。');
    if (!committing && (typeof mode !== 'string' || !Object.hasOwn(modeInstructions, mode))) throw new Error('请指定有效的 mode。');
    if (contract !== undefined) {
      if (typeof contract !== 'string' || !contract.trim() || contract.length > 3000) throw new Error('contract 需为 3000 字符以内的文本。');
      assertSafe(contract);
    }
    const readOnly = mode !== 'implement' && !committing;
    const settings = config.projects[alias];
    const budget = timing(config, mode, size);
    if (committing && (!settings.maintainer || project.workspace || requested !== undefined
      || network !== 'offline' || name !== 'codex' || model || effort || tier || contract || size)) {
      throw new Error('本地提交仅限已开启维护权限的 Git 仓库，不能附带模型、联网或续跑参数。');
    }
    if (!committing && config.multiDevice && mode === 'implement') {
      const action = [task, contract].filter(Boolean).join('\n').split(/[，。；,;\n]/).find(part =>
        !/禁止|严禁|不得|不要|不允许|不执行|不提交|不推送|不部署|无需|不做|别提交|do not|never|no commit/i.test(part)
        && /(?:先|执行|需要|请|必须|然后|最后|完成后|本地)\s*(?:本地)?提交|^提交|git\s+(?:commit|push)\b|(?:执行|直接|自动|立即|上线)部署/i.test(part));
      if (action) throw new Error('实施任务不能混入提交、推送或部署。提交请单独用 local_commit；未启动模型。');
    }
    if (!readOnly && !project.allowCoder) throw new Error('该项目只允许只读调研和评审，未授权写入。');
    if (!committing && (typeof name !== 'string' || !Object.hasOwn(engines, name))) throw new Error('未配置该引擎。');
    const engine = committing ? { type: 'git' } : engines[name];
    if (project.workspace && engine.type !== 'codex') throw new Error('目录模式仅支持 Codex 沙箱。');
    if (readOnly && engine.type !== 'codex') throw new Error('只读模式仅支持有只读沙箱的 Codex 引擎。');
    if (readOnly && requested !== undefined) throw new Error('只读任务须独立发起，不能附带 resume_id。');
    let options;
    if (network !== 'offline' && (readOnly || engine.type !== 'codex' || !config.multiDevice)) throw new Error('此模式不支持联网。');
    if (engine.type === 'codex' && !committing) {
      if (model !== undefined && typeof model !== 'string') throw new Error('model 需为有效的 Codex 模型 ID。');
      const chosen = modelOptions(config, model, effort, tier);
      model = chosen.model;
      effort = chosen.reasoning_effort;
      tier = chosen.service_tier;
      if (model !== undefined) {
        if (typeof model !== 'string' || !MODEL_ID.test(model)) throw new Error('model 需为有效的 Codex 模型 ID。');
        assertSafe(model);
      }
      if (effort !== undefined && !CODEX_REASONING_LEVELS.includes(effort)) throw new Error('reasoning_effort 不是支持的推理档位。');
      if (tier !== undefined && !CODEX_SERVICE_TIERS.has(tier)) throw new Error('service_tier 需为 standard、fast 或 ultrafast。');
      options = chosen;
    } else if ([model, effort, tier].some(value => value !== undefined)) {
      throw new Error('model、reasoning_effort 和 service_tier 仅适用于 Codex 引擎。');
    }
    let requestHash;
    if (config.multiDevice || requestId !== undefined) {
      const old = lookup(requestId);
      requestHash = createHash('sha256').update(JSON.stringify([
        project.root, alias, name, mode, task, contract, requested, options, ...(project.workspace ? [true] : []),
        ...((size || network !== 'offline' || committing || requires) ? [network, size, files, branch, snapshot, requires] : []),
      ])).digest('hex');
      if (old) {
        if (old.request_hash !== requestHash) throw new Error('request_id 已绑定其他任务，拒绝改参重派。');
        return { ...publicJob(old), replayed: true };
      }
      if (fs.existsSync(receipt(requestId))) throw new Error('请求已登记，详细记录过期或状态未知，禁止重复执行。');
    }
    if (typeof requires === 'string') assertSafe(requires);
    const missing = requiredTools(requires);
    if (missing.length) throw new Error('本机缺少验证工具，未启动任务：' + missing.join(', '));
    const active = [...jobs.values()].find(item => rootsOverlap(item.project_root, project.root)
      && (item.status === 'running' || processGroupAlive(item.pid)));
    const uncertain = [...jobs.values()].find(item => rootsOverlap(item.project_root, project.root) && item.status === 'unknown');
    if (uncertain) throw new Error(`项目有结果未知的任务，请先在本机核实并处理，job_id=${uncertain.job_id}`);
    if (active) throw new Error(`项目已有执行中的任务，job_id=${active.job_id}`);
    if (requested !== undefined) {
      if (typeof requested !== 'string' || !SESSION_ID.test(requested)) throw new Error('resume_id 格式无效。');
      const known = [...jobs.values()].some(job => job.resume_id === requested
        && (job.mode ?? 'implement') === mode && job.status !== 'unknown'
        && job.project_root === project.root && job.project === project.alias && job.engine === name
        && !!job.workspace === project.workspace);
      if (!known) throw new Error('该会话未绑定到当前项目和引擎。');
    }
    // 基线读取设短截止时间，较大的仓库可以先缩小本地变更后再启动。
    const deadline = Date.now() + 4_000;
    const baselineGit = (args, missing = false) => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('读取 Git 基线超时，任务未启动。');
      return git(project, args, { timeout: remaining, missing });
    };
    let commitGitDir;
    if (!readOnly && !config.multiDevice && engine.type === 'codex' && project.commitBranch) {
      const branch = baselineGit(['symbolic-ref', '--quiet', 'HEAD'], true);
      if (branch && utf8(branch).trimEnd() === `refs/heads/${project.commitBranch}`) {
        const gitDir = path.join(project.root, '.git');
        const commonDir = utf8(baselineGit(['rev-parse', '--path-format=absolute', '--git-common-dir'])).trimEnd();
        if (!fs.lstatSync(gitDir).isDirectory() || commonDir !== gitDir) {
          throw new Error('任务分支提交权限需要仓库自有的 .git 目录。');
        }
        commitGitDir = gitDir;
      }
    }
    const invocation = committing ? { command: 'git' } : engineInvocation(engine, project, requested, options,
      commitGitDir, readOnly, networkArgs(settings, network, engine.command ?? 'codex', project.root));
    if (!executable(invocation.command)) throw new Error('本机引擎不存在或不可执行，未启动任务。');
    const job = {
      runtime: { network: engine.type === 'command' ? 'adapter' : network, timeout_ms: budget.initial, hard_limit_ms: budget.hard },
      job_id: randomUUID(), project: project.alias, project_root: project.root, engine: committing ? 'git' : name, mode,
      ...(project.workspace ? { workspace: true, base_head: null } : {}),
      ...(requestId ? { request_id: requestId, request_hash: requestHash } : {}),
      ...(contract ? { contract: redactLogs(stripColor(contract)).text } : {}),
      status: 'running', started_at: Date.now(), checks: [],
      task_summary: shorten(redactLogs(stripColor(task)).text, 120),
      stdout: [], stderr: [], redacted_count: 0,
      ...(options ? { codex_options: options } : {}),
    };
    if (requested) job.resume_id = requested;
    const release = acquireWriter(workbench, project.root, 'codex:' + job.job_id, '', config.projects);
    let before;
    let child;
    const env = coderEnvironment();
    if (!committing && engine.type === 'codex') {
      // 避免意外裸 push。此设置不是联网任务的远程访问隔离边界。
      Object.assign(env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'push.default', GIT_CONFIG_VALUE_0: 'nothing' });
    }
    try {
      if (project.workspace) {
        if (within(project.root, fs.realpathSync(workbench)) || within(project.root, os.homedir())) {
          throw new Error('不能将用户主目录或包含 Agent 配置的目录设为开发工作区。');
        }
        job.diff_error = '目录模式没有统一的 Git 差异和漂移检测，请按具体子仓库调用 git_inspect 核实。';
      } else {
        before = evidence.capture(project, Math.max(1, deadline - Date.now()));
        job.base_head = before.head;
        job.base_diff = before.fingerprint;
        if (committing) invocation.args = commitArgs(before, branch, snapshot, files, task, assertSafe);
      }
      const current = getProject(alias);
      if (current.root !== project.root || current.workspace !== project.workspace) {
        throw new Error('项目路径或 Git 目录状态改变，请重新核对。');
      }
      makeRoom();
      if (requestId) {
        const file = receipt(requestId);
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        fs.writeFileSync(file, '', { mode: 0o600, flag: 'wx' });
      }
      jobs.set(job.job_id, job);
      persist();
      if (committing) {
        const newPaths = files.split('\n').filter(file => !before.rows.get(file).base && !before.rows.get(file).index);
        if (newPaths.length) {
          const add = spawnSync('git', ['--literal-pathspecs', 'add', '-N', '--', ...newPaths],
            { cwd: project.root, env, timeout: 5000, stdio: 'ignore' });
          if (add.status !== 0) throw new Error('无法登记新增路径。');
        }
      }
      child = spawn(invocation.command, invocation.args, {
        cwd: project.root, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      release();
      if (!jobs.has(job.job_id)) throw error;
      job.status = 'failed';
      job.finished_at = Date.now();
      job.reason = committing ? '提交准备失败，请检查本机索引和 HEAD 后再操作。' : '本机登记或引擎启动失败，未执行任务。';
      try { persist(); } catch {}
      menu('startup_failed');
      notifyCompletion('failed');
      throw new Error(job.reason);
    }
    job.pid = child.pid;
    let resolveClosed;
    const closed = new Promise(resolve => { resolveClosed = resolve; });
    const state = { child, closed, desired: null, kill: null };
    running.set(job.job_id, state);
    menu('running');
    logStream(child.stdout, job, 'stdout', true);
    logStream(child.stderr, job, 'stderr', false);
    child.stdin.on('error', () => {});
    child.once('error', () => { job.reason = '引擎进程启动失败。'; });
    let lastProgress = Date.now();
    const progress = () => { lastProgress = Date.now(); };
    child.stdout.on('data', progress);
    child.stderr.on('data', progress);
    function expire() {
      const now = Date.now();
      const remaining = budget.hard - (now - job.started_at);
      if (!state.desired && remaining > 0 && now - lastProgress < 120_000) {
        timeout = setTimeout(expire, Math.min(remaining, 300_000));
        return;
      }
      try {
        terminate(state, 'timeout');
      } catch {
        console.error('mini-mcp 任务超时且无法结束进程组，请在本机检查。');
      }
    }
    let timeout = setTimeout(expire, budget.initial);
    child.once('close', async (code, signal) => {
      clearTimeout(timeout);
      // 进程组的子进程可能已关闭管道但仍存活，保留终止宽限期。
      if (!processGroupAlive(job.pid)) clearTimeout(state.kill);
      if (!state.kill && processGroupAlive(job.pid)) {
        try {
          signalJob(child, 'SIGKILL');
        } catch {
          console.error('mini-mcp 任务存在未退出的子进程，请在本机检查。');
        }
      }
      // 主进程先退出的情况下，等待本次进程组的终止宽限期结束再冻结证据。
      const waitUntil = Date.now() + KILL_GRACE_MS + 500;
      while (processGroupAlive(job.pid) && Date.now() < waitUntil) await delay(40);
      clearTimeout(state.kill);
      running.delete(job.job_id);
      job.status = state.desired ?? (code === 0 ? 'done' : 'failed');
      job.finished_at = Date.now();
      job.exit_code = code;
      job.signal = signal;
      if (!processGroupAlive(job.pid)) delete job.pid;
      if (job.pid) {
        job.status = 'unknown';
        job.reason = '进程组尚未确认退出，请核实后再交接。';
      } else if (job.status === 'done' && /^NEEDS_DECISION(?:\s|$)/.test(job.last_message ?? '')) {
        job.status = 'needs_decision';
      }
      if (!job.workspace) {
        try {
          if (job.pid) throw new Error('任务可能仍然写入。');
          const after = evidence.capture(getProject(alias), 4000);
          if (committing) {
            if (job.status === 'done' && before.oid !== after.oid && before.branch === after.branch) {
              job.commit_id = after.oid;
              job.last_message = '已本地提交 ' + after.head + '，未推送、未部署。';
              job.unverified = '本地提交不运行项目测试，请结合前一单的验收记录核对。';
            }
            if (job.status === 'done' && (!job.commit_id || before.branch !== after.branch)) job.status = 'needs_decision';
          }
          job.final_diff = after.fingerprint;
          job.git = evidence.finish(before, after, diffBudget);
          if (readOnly && job.final_diff !== job.base_diff) {
            job.reason = '只读任务期间工作区发生改变，结果需人工复核。';
            if (job.status === 'done') job.status = 'needs_decision';
          }
        } catch {
          if (committing && job.status === 'done') job.status = 'needs_decision';
          job.diff_error = '未能完整冻结脱敏差异，不能依此判定验收通过。';
        }
      }
      before = undefined;
      if (options) {
        const codexHome = env.CODEX_HOME ? path.resolve(project.root, env.CODEX_HOME) : path.join(os.homedir(), '.codex');
        const observed = observedCodexModel(job, codexHome);
        if (observed && !secretHits(observed).length) job.model = observed;
      }
      try {
        persist();
      } catch {
        job.status = 'unknown';
        job.reason = '无法保存任务结束状态，请在本机检查状态目录。';
        console.error('mini-mcp ' + job.reason);
      }
      if (!job.pid && !release()) console.error('mini-mcp 无法释放项目占用，请人工核对。');
      menu(job.status === 'stopped' ? 'stopped_job' : job.status);
      if (waitSeconds) pending.add(job.job_id);
      notifyCompletion(job.status, waitSeconds ? job : undefined);
      resolveClosed();
    });
    try {
      persist();
    } catch {
      child.stdin.end();
      terminate(state, 'failed');
      throw new Error('无法登记任务进程，已请求终止。');
    }
    if (committing) {
      child.stdin.end();
      return publicJob(job);
    }
    const gitInstruction = commitGitDir
      ? `任务明确授权提交时，可以在 ${project.commitBranch} 分支对指定文件执行 git add 和 git commit。先跑任务要求的门禁，门禁通过后再提交。严禁切换分支或执行 git push。`
      : '严禁执行 git commit 或 git push。';
    child.stdin.end(engine.type === 'codex' ? coderPrompt(job, task, gitInstruction) : task);
    return publicJob(job);
  }

  function check({ job_id: id, request_id: requestId, tail_lines: tailLines, include_diff: includeDiff }) {
    if ((id === undefined) === (requestId === undefined)) throw new Error('job_id 与 request_id 请只提供其中一个。');
    const job = id === undefined ? lookup(requestId) : requireJob(id);
    if (!job) throw new Error('请求状态未知或已超出保留范围，请核对原设备，勿自动重派。');
    const fallbackTail = job.status === 'failed' || job.status === 'timeout' ? 15 : 0;
    const tail = jobNumber(tailLines, fallbackTail, 0, MAX_TAIL, 'tail_lines');
    const result = {
      ...publicJob(job), elapsed_ms: Math.max(0, (job.finished_at ?? Date.now()) - job.started_at),
      exit_code: job.exit_code ?? null, redacted_count: job.redacted_count,
      ...(tail ? { stdout: job.stdout.slice(-tail).join('\n'), stderr: job.stderr.slice(-tail).join('\n') } : {}),
    };
    if (job.last_message !== undefined) result.last_message = job.last_message;
    if (job.resume_id && (!job.mode || job.mode === 'implement') && job.status !== 'unknown') result.resume_id = job.resume_id;
    if (job.reason) result.reason = job.reason;
    if (job.status !== 'running') {
      result.checks = job.checks ?? [];
      if (job.checks_truncated) result.checks_truncated = true;
      if (job.summary_truncated) result.summary_truncated = true;
      result.unverified = job.unverified ?? '未提供完整未验证项，请按验收标准核实。';
      if (job.git && includeDiff !== false) result.git = structuredClone(job.git);
      if (!job.git) result.diff_error = job.diff_error ?? '此任务没有冻结的 Git 证据。';
      result.workspace_drift = null;
      if (job.workspace) result.evidence_incomplete = true;
      if (job.final_diff) {
        result.final_diff = job.final_diff;
        try {
          const current = evidence.capture(getProject(job.project), 4000);
          result.workspace_drift = current.fingerprint !== job.final_diff;
          if (current.incomplete || job.git?.incomplete) result.evidence_incomplete = true;
        } catch {
          result.evidence_incomplete = true;
        }
      }
      if (result.workspace_drift !== false || result.evidence_incomplete || result.diff_error) {
        result.warning = result.workspace_drift
          ? '工作区已漂移，只能作为历史证据，不能据此放行。'
          : '证据不完整或无法核实工作区，请补充验证。';
      }
    }
    pending.delete(job.job_id);
    return result;
  }

  async function stop({ job_id: id }) {
    const job = requireJob(id);
    const state = running.get(id);
    if (!state) return { ...publicJob(job), stopped: false };
    terminate(state, 'stopped');
    await state.closed;
    return { ...publicJob(job), stopped: job.status === 'stopped' };
  }

  async function close() {
    closing = true;
    clearTimeout(saveTimer);
    saveTimer = undefined;
    await Promise.all([...running.values()].map(state => {
      terminate(state, 'stopped');
      return state.closed;
    }));
  }

  return { start: startAndWait, attachUpdates, check, stop, close, recentJobs, activeJobs, busy: () => running.size > 0,
    snapshot: project => evidence.capture(project).fingerprint };
}

// 只在空闲时切换配置。任务进行中仍可查停，禁止以过期授权再开任务。
export function liveAgent(config, file, options) {
  let current = createAgent(config, options);
  let signature = JSON.stringify(config);
  const fixed = ({ projects, defaults, timeoutMs, maxTimeoutMs, ...rest }) => JSON.stringify(rest);
  return {
    call(name, args) {
      if (name !== 'coder_check' && name !== 'coder_stop') {
        let next;
        try {
          const stat = fs.lstatSync(file);
          if (!stat.isFile() || (stat.mode & 0o777) !== 0o600) throw new Error();
          next = JSON.parse(fs.readFileSync(file, 'utf8'));
          if (fixed(next) !== fixed(config)) throw new Error();
        } catch { throw new Error('本机配置无效、权限非 0600 或连接设置改变，请检查并重启。'); }
        const updated = JSON.stringify(next);
        if (updated !== signature) {
          if (current.busy()) throw new Error('项目配置已改变，等待运行中任务结束后自动加载。');
          const replacement = createAgent(next, options);
          void current.close();
          current = replacement;
          signature = updated;
        }
      }
      return current.call(name, args);
    },
    close: () => current.close(),
  };
}

async function main() {
  const version = process.versions.node.split('.').map(Number);
  if (version[0] < 24 || (version[0] === 24 && version[1] < 5) || typeof WebSocket !== 'function') {
    throw new Error('请使用 Node.js 24.5 或更新版本。');
  }
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== '--config' || !args[1])) {
    throw new Error('用法 node agent/agent.mjs [--config 文件路径]');
  }
  const workbench = defaultWorkbench();
  const configPath = path.resolve(args[1] ?? path.join(workbench, 'mini-mcp.json'));
  let config;
  try {
    const info = fs.statSync(configPath);
    if (!info.isFile()) throw new Error();
    if ((info.mode & 0o777) !== 0o600) console.error('建议将 mini-mcp 配置文件权限设为 0600。');
    config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch { throw new Error('无法读取 mini-mcp 本机配置。'); }
  if (!plainObject(config) || typeof config.workerUrl !== 'string' || typeof config.deviceId !== 'string'
    || typeof config.agentKey !== 'string' || (config.multiDevice !== undefined && typeof config.multiDevice !== 'boolean')
    || (config.multiDevice
      ? !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(config.deviceId) || !/^[0-9a-f]{64}$/.test(config.agentKey)
      : !/^[A-Za-z0-9_-]{8,64}$/.test(config.deviceId) || config.agentKey.length < 16)) {
    throw new Error('workerUrl、deviceId 或 agentKey 配置无效。');
  }
  let endpoint;
  try {
    endpoint = new URL(config.workerUrl);
    if (!['https:', 'wss:'].includes(endpoint.protocol) || endpoint.username || endpoint.password
      || endpoint.search || endpoint.hash || endpoint.pathname !== '/') throw new Error();
    endpoint.protocol = 'wss:';
    endpoint.pathname = `/u/${config.deviceId}/agent`;
  } catch { throw new Error('workerUrl 必须是 HTTPS 或 WSS 源地址。'); }
  const unlock = instanceLock(workbench);
  menu = menuStatus(workbench);
  // 被另一台同身份设备替换时不再抢连，等已有任务自然结束后释放锁。
  process.once('exit', unlock);
  let agent;
  let disconnect;
  let stopping = false;
  async function stop() {
    if (stopping) return;
    stopping = true;
    try {
      disconnect?.();
      await agent?.close();
    } finally {
      process.off('exit', unlock);
      unlock();
    }
  }
  try {
    agent = config.multiDevice ? liveAgent(config, configPath, { workbench }) : createAgent(config, { workbench });
    disconnect = connect(config, agent, endpoint);
    if (process.platform === 'darwin') process.on('SIGWINCH', disconnect.recheck);
    process.once('SIGINT', () => void stop());
    process.once('SIGTERM', () => void stop());
  } catch (error) {
    await stop();
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(error.code ? '无法启动 mini-mcp Agent，请检查本机配置和目录权限。' : error.message);
    process.exitCode = 1;
  });
}
