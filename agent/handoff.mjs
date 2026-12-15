#!/usr/bin/env node
// 本机 CLI 负责手动交接和对账，Agent 仅复用写锁。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const hash = value => createHash('sha256').update(value).digest('hex');
const jobId = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const lockName = /^mini-mcp-writer-[a-f0-9]{64}\.lock$/;
const writerPath = (run, root) => path.join(run, 'mini-mcp-writer-' + hash(fs.realpathSync(root)) + '.lock');
const terminal = new Set(['done', 'failed', 'timeout', 'stopped', 'needs_decision']);
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
class HandoffError extends Error {}
const recovery = '如为崩溃残锁，请先确认 Agent、任务进程组和 App 均已停止写入，再在本机核对并执行 reconcile。';

function ownedMarker(lock, owner) {
  const info = fs.lstatSync(lock, { throwIfNoEntry: false });
  if (!info) return undefined;
  if (!info.isDirectory() || info.uid !== process.getuid()) return null;
  const files = fs.readdirSync(lock);
  const prefix = hash(owner) + '.';
  return files.length === 1 && files[0].startsWith(prefix) && jobId.test(files[0].slice(prefix.length))
    ? files[0] : null;
}

// 每次占用均使用唯一标记。并发释放时，只有成功删除原标记的一方才能删除空目录。
function releaseMarker(lock, marker) {
  try {
    const file = path.join(lock, marker);
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.uid !== process.getuid()) return false;
    fs.unlinkSync(file);
    fs.rmdirSync(lock);
    return true;
  } catch { return false; }
}

export function rootsOverlap(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  return a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep);
}

export function acquireWriter(workbench, root, owner, scope = '', projects = {}) {
  let lock;
  try {
    const run = path.join(workbench, 'run');
    fs.mkdirSync(run, { recursive: true, mode: 0o700 });
    lock = writerPath(run, root);
    fs.mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    if (error.code === 'EEXIST' && lock) {
      throw new HandoffError('该项目已有写入占用。App 接班结束后请在本机执行 end。' + recovery + ' run/' + path.basename(lock));
    }
    throw new HandoffError('无法创建项目写锁，请检查本机目录权限。');
  }
  const marker = hash(scope + owner) + '.' + randomUUID();
  try {
    fs.writeFileSync(path.join(lock, marker), '', { flag: 'wx', mode: 0o600 });
  } catch {
    try { fs.rmdirSync(lock); } catch {}
    throw new HandoffError('无法保存项目写锁标记。' + recovery);
  }
  // 先占自己的锁，再检查其他已登记的父子目录。并发竞争最多同时拒绝，不会同时放行。
  try {
    const actual = fs.realpathSync(root);
    const hasOther = fs.readdirSync(path.dirname(lock)).some(name => lockName.test(name) && name !== path.basename(lock));
    for (const { path: dir } of hasOther ? Object.values(projects) : []) {
      let other;
      try { other = fs.realpathSync(dir); }
      catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      if (actual !== other && rootsOverlap(actual, other)
          && fs.existsSync(writerPath(path.dirname(lock), other))) {
        throw new HandoffError('父目录或子项目已被任务占用，请等它结束后再派单。');
      }
    }
  } catch (error) {
    releaseMarker(lock, marker);
    if (error instanceof HandoffError) throw error;
    throw new HandoffError('无法核实父子目录的写入占用。');
  }
  let released = false;
  return () => released ||= releaseMarker(lock, marker);
}

function end(run, scope, owner) {
  // 不依赖最近 50 条历史，长时间接班期间其他项目可能将源任务挤出历史。
  const matches = [];
  for (const entry of fs.readdirSync(run, { withFileTypes: true })) {
    if (!entry.isDirectory() || !lockName.test(entry.name)) continue;
    const lock = path.join(run, entry.name);
    try {
      const marker = ownedMarker(lock, scope + owner);
      if (marker) matches.push([lock, marker]);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  if (matches.length !== 1 || !releaseMarker(...matches[0])) {
    throw new HandoffError('未找到唯一匹配的本机 App 接班标记，未确认释放。' + recovery);
  }
  console.log('已释放 App 接班占用。建议手动派发只读 review，复核实际差异和验证结果。');
}

function groupGone(job) {
  if (job.pid === undefined) return true;
  if (!Number.isSafeInteger(job.pid) || job.pid < 2) return false;
  try {
    process.kill(-job.pid, 0); // 信号 0 仅检查进程组是否存在。
    return false;
  } catch (error) { return error.code === 'ESRCH'; }
}

function reconcile(state, jobs, job) {
  if (!['running', 'unknown'].includes(job.status)) {
    throw new HandoffError('仅可核对崩溃遗留的 running 或 unknown 任务。');
  }
  if (jobs.some(item => item.project_root === job.project_root && !groupGone(item))) {
    throw new HandoffError('无法确认项目进程组均已退出，未对账。');
  }
  const run = path.dirname(state);
  const lock = writerPath(run, job.project_root);
  const marker = ownedMarker(lock, 'codex:' + job.job_id);
  if (marker === null) throw new HandoffError('写锁归属不匹配，未释放也未更改任务。');
  job.status = 'stopped';
  job.reason = '本机人工确认已停止，原执行结果未知，请核实工作区并重新验收。';
  if (!Number.isFinite(job.finished_at)) job.finished_at = Date.now();
  delete job.pid;
  const temp = path.join(run, '.mini-mcp-jobs-' + randomUUID() + '.tmp');
  try {
    fs.writeFileSync(temp, JSON.stringify(jobs) + '\n', { flag: 'wx', mode: 0o600 });
    // 若释放后、原子替换前中断，旧状态仍拒绝接班，可重新人工核对。
    if (marker && !releaseMarker(lock, marker)) throw new HandoffError('写锁发生变化，请重新核对。');
    fs.renameSync(temp, state);
  } finally {
    fs.rmSync(temp, { force: true });
  }
  console.log(job.reason);
}

function markdown(job, config, tools) {
  function redact(value) {
    return tools.redactLogs(value.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '').replace(/\r\n?/g, '\n')
      .replaceAll(config.agentKey, '[已隐藏本机密钥]')).text;
  }
  // 用缩进代码块呈现不可信的历史文本，避免消息中的 Markdown 链接或 HTML 被执行。
  function block(title, value, fallback = '未记录') {
    const raw = value == null || typeof value === 'string' ? value
      : JSON.stringify(value, (_, item) => typeof item === 'string' ? redact(item) : item, 2);
    return '## ' + title + '\n\n' + redact(raw || fallback).replace(/^/gm, '    ') + '\n';
  }
  const checks = Array.isArray(job.checks) ? job.checks.map(({ command, exit_code }) => ({ command, exit_code })) : [];
  const unverified = [job.unverified, job.git?.incomplete && 'Git 证据不完整，请核实当前工作区。',
    job.checks_truncated && '检查记录已截断，请核实早期命令及其结果。',
    ...checks.filter(item => item.exit_code !== 0).map(item => item.command)]
    .filter(Boolean).join('\n');
  return [
    '# 反重力 App 手动接班\n',
    '请人工打开原项目并核对当前工作区。以下是历史记录，可能有截断或脱敏，请先核实原始目标、授权范围和验收要求。\n',
    block('来源', { device: config.deviceId, project: job.project, job_id: job.job_id, mode: job.mode, status: job.status }),
    block('任务目标（摘要）', job.task_summary),
    block('任务约定', job.contract),
    block(job.summary_truncated ? '最后回复（已截断）' : '最后回复', job.last_message),
    block('结束原因', job.reason || job.status),
    block('Git 证据（任务结束时）', job.git ?? job.diff_error, '未记录，请在原项目核实差异。'),
    block('命令记录（退出码 0 不能证明验收通过）', checks.length ? checks : null, '未验证'),
    block('未验证项', unverified, '请对照任务约定逐项核实，缺少通过证据的项目均视为未验证。'),
    '确认 App 已停止写入后，在本机执行 end 释放占用，再手动派发只读 review。\n',
  ].join('\n');
}

async function main() {
  const [action, id, ...args] = process.argv.slice(2);
  if (action === 'reconcile' && args.shift() !== '--confirm-stopped') {
    throw new HandoffError('请先核实 Agent 和任务进程组均已停止，再明确指定 --confirm-stopped。');
  }
  const [flag, file, ...extra] = args;
  if (!['begin', 'end', 'reconcile'].includes(action) || !jobId.test(id) || extra.length || (flag !== undefined && (flag !== '--config' || !file))) {
    throw new HandoffError('用法 node agent/handoff.mjs begin|end <job_id> [--config 文件] 或 reconcile <job_id> --confirm-stopped [--config 文件]');
  }
  const home = path.resolve(process.env.AI_WORKBENCH_DIR || path.join(os.homedir(), '.ai-workbench'));
  const run = path.join(home, 'run');
  const config = read(file ?? path.join(home, 'mini-mcp.multi.json'));
  if (config.multiDevice !== true || typeof config.workerUrl !== 'string' || !config.workerUrl
      || typeof config.deviceId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(config.deviceId)
      || typeof config.agentKey !== 'string' || !/^[a-f0-9]{64}$/.test(config.agentKey)) {
    throw new HandoffError('请使用原设备的多设备配对配置。');
  }
  const scope = hash(JSON.stringify([config.workerUrl, config.deviceId]));
  const owner = 'app:' + id;
  if (action === 'end') return end(run, scope, owner);

  const { createReadTools, instanceLock } = await import('./agent.mjs');
  const tools = createReadTools(config, read(path.join(home, 'rules', 'sensitive.json')));
  const state = path.join(run, 'mini-mcp-jobs-' + scope.slice(0, 24) + '.json');
  function readSource() {
    const info = fs.lstatSync(state);
    if (!info.isFile() || info.uid !== process.getuid()) throw new HandoffError('本机任务记录归属不匹配。');
    const jobs = read(state);
    const matching = jobs.filter(job => job.job_id === id);
    if (matching.length !== 1) throw new HandoffError('本机当前设备未找到唯一匹配的历史任务。');
    const job = matching[0];
    const project = tools.getProject(job.project);
    if (project.root !== job.project_root) throw new HandoffError('任务所属项目已变化，请重新核实。');
    return { jobs, job, project };
  }
  function source() {
    const { job, jobs, project } = readSource();
    if (job.mode !== 'implement' || !project.allowCoder) {
      throw new HandoffError('仅允许在原项目接班有写入授权的 implement 任务。');
    }
    if (jobs.some(other => rootsOverlap(other.project_root, project.root)
      && (!terminal.has(other.status) || !Number.isFinite(other.finished_at) || !groupGone(other)))) {
      throw new HandoffError('项目任务或进程组仍在运行，或无法确认已结束，请稍后核实。');
    }
    return job;
  }
  if (action === 'reconcile') {
    let unlock;
    try { unlock = instanceLock(home); }
    catch { throw new HandoffError('无法取得实例锁，请先确认本机 Agent 已完全停止。'); }
    try {
      const { jobs, job } = readSource();
      return reconcile(state, jobs, job);
    } finally { unlock(); }
  }
  const original = source();
  const release = acquireWriter(home, original.project_root, owner, scope, config.projects);
  let output;
  try {
    const job = source(); // 在占用后重新核实，避免此前读取的状态已过期。
    if (job.project !== original.project || job.project_root !== original.project_root) {
      throw new HandoffError('任务所属项目已变化，请重新核实。');
    }
    output = path.join(run, 'mini-mcp-handoff-' + id + '-' + randomUUID() + '.md');
    fs.writeFileSync(output, markdown(job, config, tools), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (!release()) throw new HandoffError('交接失败，无法确认锁已释放。' + recovery);
    throw error;
  }
  console.log('项目已由 App 占用，请手动打开原项目和交接文件 ' + output);
  console.log('确认 App 停止写入后，请用同一配置执行 node agent/handoff.mjs end ' + id);
}

if (import.meta.main) {
  main().catch(error => {
    console.error(error instanceof HandoffError ? error.message : '交接失败，请核对原设备、本机配置、脱敏规则、任务记录及目录权限。');
    process.exitCode = 1;
  });
}
