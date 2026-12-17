#!/usr/bin/env node
// 配对只生成本机配置和可交给管理员的摘要，不调用 Cloudflare。
import { permissions } from './policy.mjs';
import { directoryMode, projectAccess, projectName } from './projects.mjs';
import { parseDevices } from '../worker/worker.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const home = path.resolve(process.env.AI_WORKBENCH_DIR || path.join(os.homedir(), '.ai-workbench'));
const configPath = path.join(home, 'mini-mcp.multi.json');
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const agent = fileURLToPath(new URL('./agent.mjs', import.meta.url));

function origin(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.pathname !== '/' || url.username || url.password || url.search || url.hash) {
    throw new Error('请提供无路径、无账号、无参数的 HTTPS Worker 地址。');
  }
  return url.origin;
}

function pair(deviceId, worker) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(deviceId)) throw new Error('设备名格式无效。');
  if (!fs.existsSync(configPath)) {
    const source = worker === '--from-current' ? read(path.join(home, 'mini-mcp.json'))
      : read(new URL('../config/mini-mcp.example.json', import.meta.url));
    const settings = {
      workerUrl: origin(worker === '--from-current' ? source.workerUrl : worker),
      multiDevice: true, deviceId, agentKey: randomBytes(32).toString('hex'),
      timeoutMs: source.timeoutMs, limits: source.limits,
      projects: worker === '--from-current' ? source.projects : {}, engines: source.engines,
    };
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    const temp = configPath + '.' + randomBytes(12).toString('hex');
    try {
      fs.writeFileSync(temp, JSON.stringify(settings, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      fs.linkSync(temp, configPath);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }
  const config = paired();
  const expected = worker === '--from-current' ? read(path.join(home, 'mini-mcp.json')).workerUrl : worker;
  if (config.deviceId !== deviceId || config.workerUrl !== origin(expected)) {
    throw new Error('已有另一份配对配置，未覆盖。请先核实 mini-mcp.multi.json。');
  }
  console.log(JSON.stringify({ deviceId, keyHash: createHash('sha256').update(config.agentKey).digest('hex') }));
}

function readPair() {
  const stat = fs.lstatSync(configPath);
  if (!stat.isFile() || (stat.mode & 0o777) !== 0o600) throw new Error('请检查 mini-mcp.multi.json 文件和 0600 权限。');
  const raw = fs.readFileSync(configPath, 'utf8');
  const config = JSON.parse(raw);
  if (config.multiDevice !== true || typeof config.agentKey !== 'string' || !/^[a-f0-9]{64}$/.test(config.agentKey)) {
    throw new Error('本机配对配置无效。');
  }
  return { config, raw };
}

const paired = () => readPair().config;
const projectHelp = '用法 node agent/setup.mjs project list | set 别名 read|review|write|maintain 路径 [auto|git|workspace] | access 别名 read|review|write|maintain | network 别名 offline|online|development|test|custom [域名,域名] | remove 别名';

function projectCommand([action, alias, access, dir, mode = 'auto', ...extra]) {
  if (action === 'list' && alias === undefined) {
    const config = paired();
    for (const [name, settings] of Object.entries(config.projects)) {
      let type = 'missing';
      try {
        const root = fs.realpathSync(settings.path);
        if (fs.statSync(root).isDirectory()) type = directoryMode(settings, root) ? 'workspace' : 'git';
      } catch {}
      console.log([name, settings.maintainer ? 'maintain' : projectAccess(settings), type, settings.path, settings.network ?? 'offline'].join('\t'));
    }
    return;
  }
  const validAccess = ['read', 'review', 'write', 'maintain'].includes(access);
  const valid = (action === 'network' && ['offline','online','development','test','custom'].includes(access)
    && (['offline','online'].includes(access) ? dir === undefined : !!dir) && mode === 'auto')
    || (action === 'remove' && access === undefined)
    || (action === 'access' && validAccess && dir === undefined)
    || (action === 'set' && validAccess && dir && ['auto', 'git', 'workspace'].includes(mode));
  if (!alias || !projectName.test(alias) || extra.length || !valid) throw new Error(projectHelp);

  const lock = configPath + '.lock';
  try { fs.mkdirSync(lock, { mode: 0o700 }); }
  catch { throw new Error('配置正在编辑或无法加锁，请先核对项目配置。'); }
  const temp = path.join(lock, 'mini-mcp.multi.json');
  try {
    const { config, raw } = readPair();
    if (!config.projects || typeof config.projects !== 'object' || Array.isArray(config.projects)) {
      throw new Error('请先核对 projects 配置。');
    }
    if (action !== 'set' && !Object.hasOwn(config.projects, alias)) throw new Error('未找到该项目别名。');
    if (action === 'remove') {
      delete config.projects[alias];
    } else if (action === 'network') {
      const settings = config.projects[alias];
      settings.network = access;
      if (dir) settings.domains = dir.split(',');
      else delete settings.domains;
      permissions(settings);
    } else {
      if (action === 'set') {
        const root = fs.realpathSync(dir);
        if (!fs.statSync(root).isDirectory()) throw new Error('请指定已经存在的文件夹。');
        if (mode === 'git' && !fs.lstatSync(path.join(root, '.git'), { throwIfNoEntry: false })) {
          throw new Error('指定的路径没有 .git，普通文件夹请用 auto 或 workspace。');
        }
        config.projects[alias] = { path: root };
        if (mode !== 'auto') config.projects[alias].workspace = mode === 'workspace';
      }
      const settings = config.projects[alias];
      settings.allowCoder = access === 'write' || access === 'maintain';
      if (access === 'maintain') settings.maintainer = true;
      else delete settings.maintainer;
      if (!settings.allowCoder) {
        delete settings.network;
        delete settings.domains;
      }
      if (access === 'review') settings.allowReview = true;
      else delete settings.allowReview;
      if (!settings.allowCoder) delete settings.commitBranch;
      if (settings.maintainer && directoryMode(settings, settings.path)) throw new Error('本地提交必须指定 Git 仓库。');
      projectAccess(settings);
    }
    fs.writeFileSync(temp, JSON.stringify(config, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    if (fs.readFileSync(configPath, 'utf8') !== raw) throw new Error('配置已被其他程序修改，请核对后重试。');
    fs.renameSync(temp, configPath);
  } finally {
    fs.rmSync(temp, { force: true });
    fs.rmdirSync(lock);
  }
  console.log('已更新本机配置。2.4 多设备 Agent 空闲后下次请求自动生效。');
  console.log('授权父目录将覆盖整个子树。调低或删除别名后，请检查是否另有上级或同路径授权。');
}

function registry() {
  const rows = fs.readFileSync(0, 'utf8').split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line));
  parseDevices(rows);
  console.log(JSON.stringify(rows));
}

function loginPlist() {
  paired();
  const escape = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const env = { AI_WORKBENCH_DIR: home, NODE_USE_ENV_PROXY: '1', PATH: process.env.PATH };
  // launchd 不加载终端配置。仅允许复制无凭据的回环 HTTP 代理。
  const proxy = process.env.https_proxy || process.env.HTTPS_PROXY;
  if (proxy) {
    const url = new URL(proxy);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || !['http:', 'https:'].includes(url.protocol)
        || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
      throw new Error('登录启动只支持无凭据的本机 HTTP(S) 代理。');
    }
    env.HTTPS_PROXY = url.origin;
  }
  const folder = path.join(home, 'run');
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const log = path.join(folder, 'mini-mcp-multi.log');
  fs.closeSync(fs.openSync(log, fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, 0o600));
  const args = [process.execPath, agent, '--config', configPath];
  console.log(`<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>local.mini-mcp.agent</string>
<key>ProgramArguments</key><array>${args.map(x => '<string>' + escape(x) + '</string>').join('')}</array>
<key>EnvironmentVariables</key><dict>${Object.entries(env).map(([k,v]) => '<key>' + k + '</key><string>' + escape(v) + '</string>').join('')}</dict>
<key>StandardOutPath</key><string>${escape(log)}</string>
<key>StandardErrorPath</key><string>${escape(log)}</string>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>ThrottleInterval</key><integer>30</integer>
</dict></plist>`);
}

try {
  const [cmd, deviceId, worker, ...rest] = process.argv.slice(2);
  if (cmd === 'project') projectCommand(process.argv.slice(3));
  else if (cmd === 'pair' && deviceId && worker && !rest.length) pair(deviceId, worker);
  else if (cmd === 'registry' && deviceId === undefined) registry();
  else if (cmd === 'login-plist' && deviceId === undefined) loginPlist();
  else throw new Error('用法 node agent/setup.mjs pair 设备名 HTTPS地址或--from-current，或使用 registry / login-plist。' + projectHelp);
} catch (error) {
  if (process.argv[2] === 'registry') console.error('设备表无效。每行放一条配对摘要，检查设备名、密钥摘要、重复项和数量（1–16）。');
  else console.error(error.code || error instanceof SyntaxError ? '请检查 Worker 地址、配置文件和目录权限。' : error.message);
  process.exitCode = 1;
}
