import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const minutes = { analysis: 10, small: 15, normal: 30, complex: 60, integration: 120 };
const validNetworks = ['development', 'test', 'custom'];
const hostname = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

export function permissions(settings) {
  const network = settings.network ?? 'offline';
  if (network !== 'offline' && network !== 'online' && !validNetworks.includes(network)) throw new Error('未知网络策略。');
  if (settings.maintainer !== undefined && (typeof settings.maintainer !== 'boolean'
    || (settings.maintainer && settings.allowCoder !== true))) throw new Error('维护权限需要可写项目。');
  if (network === 'online' && settings.allowCoder !== true) throw new Error('联网需要写入权限。');
  if (validNetworks.includes(network) && (settings.allowCoder !== true || !Array.isArray(settings.domains)
    || !settings.domains.length || settings.domains.length > 50
    || settings.domains.some(d => typeof d !== 'string' || !hostname.test(d)))) {
    throw new Error('联网只允许可写项目明确列出具体域名。');
  }
  return { network, local_commit: settings.maintainer ? 'explicit_files' : 'disabled' };
}

export function executable(command) {
  if (typeof command !== 'string' || !command || (command.includes('/') && !path.isAbsolute(command))) return false;
  const paths = path.isAbsolute(command) ? [command] : (process.env.PATH ?? '').split(path.delimiter)
    .filter(p => path.isAbsolute(p)).map(p => path.join(p, command));
  return paths.some(file => {
    try { fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile(); } catch { return false; }
  });
}

export function networkArgs(settings, requested, command, root) {
  if (requested === 'offline') return [];
  if (permissions(settings).network !== requested) throw new Error('本机未授权该网络范围，任务未启动。');
  if (requested === 'online') return ['-s', 'workspace-write', '-c', 'sandbox_workspace_write.network_access=true'];
  const rules = settings.domains.map(d => JSON.stringify(d.toLowerCase()) + '="allow"').join(',');
  const flags = ['-c', 'features.network_proxy=true', '-c',
    'permissions.mini_net={extends=":workspace",network={enabled=true,allow_local_binding=false,domains={' + rules + '}}}'];
  // 仅检查本机沙箱和回环直连拦截，不请求外部服务。
  const check = `const s=require('node:net').connect(1,'127.0.0.1');
    s.on('connect',()=>process.exit(1));
    s.on('error',e=>process.exit(process.env.CODEX_NETWORK_PROXY_ACTIVE &&
      ['EPERM','EACCES'].includes(e.code) ? 0 : 1));`;
  const probe = spawnSync(command, ['sandbox', '-P', 'mini_net', ...flags, '--', process.execPath, '-e', check],
    { cwd: root, stdio: 'ignore', timeout: 4000, env: { HOME: os.homedir(), PATH: process.env.PATH } });
  if (probe.status !== 0) throw new Error('无法确认 Codex 受限网络代理，任务未启动。');
  return ['-c', 'default_permissions="mini_net"', ...flags];
}

export function timing(config, mode, size) {
  const label = size ?? (mode === 'implement' ? 'normal' : 'analysis');
  if (typeof label !== 'string' || !Object.hasOwn(minutes, label)) throw new Error('任务规模无效。');
  const cap = config.maxTimeoutMs ?? 7_200_000;
  if (!Number.isInteger(cap) || cap < 100 || cap > 86_400_000) throw new Error('maxTimeoutMs 无效。');
  if (config.timeoutMs !== undefined && config.timeoutMs !== 'auto') {
    if (!Number.isInteger(config.timeoutMs) || config.timeoutMs < 100 || config.timeoutMs > 86_400_000) {
      throw new Error('timeoutMs 无效。');
    }
    return { initial: config.timeoutMs, hard: config.timeoutMs };
  }
  const initial = Math.min(minutes[label] * 60_000, cap);
  return { initial, hard: Math.min(initial * 2, cap) };
}

export function modelOptions(config, model, effort, tier) {
  const defaults = config.defaults ?? {};
  model ??= defaults.model;
  effort ??= defaults.reasoning_effort ?? 'high';
  tier ??= defaults.service_tier ?? (config.multiDevice ? 'standard' : 'ultrafast');
  const adjustment = [];
  let entry;
  if (model) {
    try {
      const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
      entry = JSON.parse(fs.readFileSync(path.join(home, 'models_cache.json'), 'utf8')).models.find(m => m.slug === model);
    } catch {}
  }
  if (['none','minimal','low','medium','high','xhigh','max','ultra'].includes(effort)
    && entry && Array.isArray(entry.supported_reasoning_levels)) {
    const levels = entry.supported_reasoning_levels.map(r => r.effort);
    if (levels.length && !levels.includes(effort)) {
      if (!levels.includes('high')) throw new Error('本机模型目录不支持所选推理档位。');
      effort = 'high';
      adjustment.push('推理改为 high');
    }
  }
  if (['fast','ultrafast'].includes(tier) && entry && Array.isArray(entry.service_tiers)
    && !entry.service_tiers.some(t => t.id === tier || (tier === 'fast' && t.id === 'priority'))) {
    tier = 'standard';
    adjustment.push('速度改为 standard');
  }
  return { ...(model ? { model } : {}), reasoning_effort: effort, service_tier: tier,
    ...(adjustment.length ? { adjustment } : {}) };
}

// 直接执行受限的本地 Git 操作，不把 Git 元数据写权限交给模型。
export function commitArgs(before, branch, snapshot, files, message, assertSafe) {
  if (typeof branch !== 'string' || !branch || branch === 'detached' || branch !== before.branch
    || snapshot !== before.fingerprint) throw new Error('分支或快照不匹配，请重新审查 git_inspect。');
  if (typeof files !== 'string' || !files || files.length > 8192 || message.length > 500 || /[\r\n\0]/.test(message)) {
    throw new Error('需要逐行列明文件和单行提交说明。');
  }
  const names = files.split('\n');
  if (names.length > 64 || new Set(names).size !== names.length) throw new Error('提交文件重复或超过 64 个。');
  for (const name of names) {
    assertSafe(name);
    const row = before.rows.get(name);
    if (!row || before.excluded.has(name) || /[\r\0]/.test(name)) throw new Error('文件无变更、被过滤或不属于当前快照。');
    if (row.index && row.base?.id !== row.index.id && row.index.text !== row.work?.text) {
      throw new Error('文件存在部分暂存，请先在本机核对。');
    }
  }
  const root = before.project.root;
  const resolve = args => {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout: 2000,
      env: { PATH: process.env.PATH, HOME: os.homedir() } });
    if (result.status !== 0) throw new Error('无法核对 Git 状态。');
    return path.resolve(root, result.stdout.trim());
  };
  const dir = resolve(['rev-parse', '--git-dir']);
  if (['MERGE_HEAD','CHERRY_PICK_HEAD','REVERT_HEAD','rebase-merge','rebase-apply','index.lock']
    .some(file => fs.existsSync(path.join(dir, file)))) throw new Error('仓库操作尚未完成。');
  const hooks = resolve(['rev-parse', '--git-path', 'hooks']);
  for (const name of ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'post-index-change', 'reference-transaction']) {
    if (executable(path.join(hooks, name))) throw new Error('发现 Git 钩子，需在本机核实后手动提交，不绕过钩子。');
  }
  return ['--literal-pathspecs', 'commit', '--only', '-m', message, '--', ...names];
}

export function requiredTools(value) {
  if (value === undefined) return [];
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_.+-]{1,40}(,[a-zA-Z0-9_.+-]{1,40}){0,11}$/.test(value)) {
    throw new Error('requires 仅允许最多 12 个以逗号分隔的工具名。');
  }
  return value.split(',').filter(name => !executable(name));
}
