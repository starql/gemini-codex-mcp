import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { menuStatus } from '../agent/menu-status.mjs';
test('状态文件只写心跳与有限的任务状态，缺目录不影响 Agent', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'menu-'));
  t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
  const emit = menuStatus(dir);
  emit('connecting');
  fs.mkdirSync(path.join(dir,'run'));
  const file = path.join(dir,'run','mini-mcp-status.json');
  const read = () => JSON.parse(fs.readFileSync(file));
  emit('online'); emit('running'); emit('running'); emit('done');
  assert.equal(read().active,1);
  assert.ok(read().pong > 0);
  emit('failed'); emit('offline');
  for(let i=0;i<8;i++) emit('startup_failed');
  emit('secret-text');
  assert.equal(read().state,'offline');
  assert.equal(read().events.length,6);
  assert.equal(read().active,0);
  assert.equal(fs.statSync(file).mode & 0o777,0o600);
  assert.ok(!fs.readFileSync(file,'utf8').includes('secret-text'));
});

import { EventEmitter } from 'node:events';
import { connect } from '../agent/agent.mjs';
test('主动探测延迟响应不拆连接，超时重连，过期事件和身份冲突不抢连', t => {
  t.mock.timers.enable({apis:['Date','setTimeout','setInterval'], now: 1000});
  t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'log', () => {});
  const sockets = [], states = [];
  class Socket extends EventEmitter {
    static OPEN = 1;
    readyState = 1;
    constructor() { super(); sockets.push(this); }
    addEventListener(...args) { this.on(...args); }
    send() {}
    close() {}
    pong() { this.emit('message', { data: '{"type":"pong"}' }); }
  }
  const stop = connect({multiDevice:true}, {}, new URL('wss://example.invalid'), Socket, s => states.push(s));
  t.after(stop);
  const tick = n => t.mock.timers.tick(n);
  const first = sockets[0];
  first.emit('open'); first.pong();
  stop.recheck(); tick(4900); first.pong(); tick(200);
  assert.equal(states.at(-1),'online');
  assert.equal(sockets.length,1);
  stop.recheck(); tick(5000);
  assert.equal(states.at(-1),'offline');
  stop.recheck(); tick(2000);
  assert.equal(sockets.length,2);
  sockets[1].emit('open'); first.pong();
  assert.equal(states.at(-1),'connecting');
  sockets[1].emit('close',{code:4000}); stop.recheck(); tick(60000);
  assert.equal(sockets.length,2);
});

test('连续在线计时仅在断开时归零，菜单不泄漏网络报错详情', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'menu-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir,'run'));
  const emit = menuStatus(dir);
  const read = () => JSON.parse(fs.readFileSync(path.join(dir,'run','mini-mcp-status.json')));
  t.mock.timers.enable({apis:['Date'], now: 2000});
  emit('online');
  t.mock.timers.tick(3000);
  emit('checking'); emit('online');
  assert.equal(read().since,2000);
  emit('offline','should not appear',1006);
  assert.equal(read().cause,'连接关闭 1006');
  assert.equal(read().since,0);
  emit('online');
  assert.equal(read().since,5000);
  assert.equal(read().lostAt,5000);
  emit('offline','sensitive');
  assert.equal(read().cause,'连接中断');
});
