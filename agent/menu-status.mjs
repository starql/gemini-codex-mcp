import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

// Single writer under the Agent instance lock. Never serialize job objects.
export function menuStatus(workbench) {
  const file = path.join(workbench, 'run', 'mini-mcp-status.json');
  const events = [];
  let state = 'connecting', pong = 0, active = 0;
  let since = 0, lostAt = 0, cause = '';
  return (event, reason, code) => {
    const now = Date.now();
    if (['connecting', 'online', 'checking', 'offline', 'conflict', 'stopped'].includes(event)) {
      if (event === 'online') {
        if (!since) since = now;
        pong = now;
      }
      if (event === 'offline' || event === 'conflict') {
        since = 0;
        lostAt = now;
        cause = Number.isInteger(code) ? '连接关闭 ' + code :
          ['握手超时','发送失败','连接异常','心跳超时','唤醒后无响应','主动探测无响应'].includes(reason)
            ? reason : event === 'conflict' ? '设备冲突' : '连接中断';
      }
      state = event;
    } else if (event === 'running') active++;
    else if (['done', 'failed', 'timeout', 'needs_decision', 'unknown', 'stopped_job', 'startup_failed'].includes(event)) {
      if (event !== 'startup_failed') active = Math.max(0, active - 1);
      events.unshift({ at: now, type: event });
      events.splice(6);
    } else return;
    const tmp = file + '.' + randomUUID();
    try {
      fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, state, pong, active, events, since, lostAt, cause }), { mode: 0o600, flag: 'wx' });
      fs.renameSync(tmp, file);
    } catch {
      try { fs.unlinkSync(tmp); } catch {}
    }
  };
}
