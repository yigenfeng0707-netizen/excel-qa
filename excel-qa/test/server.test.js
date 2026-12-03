'use strict';

// 后端集成测试：真实启动 server/server.js（随机端口），上游用本地 stub HTTP 服务代替

const { test } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const http = require('node:http');
const path = require('node:path');

const SERVER = path.join(__dirname, '..', 'server', 'server.js');
const ROOT = path.join(__dirname, '..');

// stub 上游：记录收到的请求，按 URL 决定返回整包 JSON 还是 SSE 流
function startUpstream(mode = 'json') {
  return new Promise(resolve => {
    const received = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        received.push({ url: req.url, headers: req.headers, body });
        if (mode === 'stream') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write('data: {"choices":[{"delta":{"content":"你"}}]}\n\n');
          res.write('data: {"choices":[{"delta":{"content":"好"}}]}\n\n');
          res.write('data: [DONE]\n\n');
          res.end();
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: '你好' } }] }));
        }
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, received }));
  });
}

// 启动被测服务：PORT=0 让系统分配端口，从 stdout 的 JSON 日志里读取实际端口
// 同时缓存子进程输出，供测试失败时诊断（传给 t.after 打印）
function startApp(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER], {
      cwd: ROOT,
      env: { ...process.env, PORT: '0', HOST: '127.0.0.1', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const log = [];
    let buf = '';
    const handle = line => {
      log.push(line);
      try {
        const j = JSON.parse(line);
        if (j.msg === 'listening') resolve({ child, port: j.port, log });
      } catch (e) { /* 非 JSON 日志忽略 */ }
    };
    const feed = d => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { handle(buf.slice(0, i)); buf = buf.slice(i + 1); }
    };
    child.stdout.on('data', feed);
    child.stderr.on('data', feed);
    child.on('exit', code => reject(new Error('server exited early, code=' + code)));
    setTimeout(() => reject(new Error('server start timeout')), 8000).unref();
  });
}

// 测试结束时打印子进程日志（用于 CI 诊断 502/异常类失败）
function dumpLog(t, app) {
  if (!app || !app.log || !app.log.length) return;
  t.diagnostic('server child log:\n' + app.log.slice(-12).join('\n'));
}

function request(port, method, pathname, opts = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: pathname, headers: opts.headers || {} }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

// 确定性清理：SIGKILL 子进程（不等优雅关闭），stub 强制断开所有 keep-alive 连接
const stop = thing => {
  if (thing && thing.child) thing.child.kill('SIGKILL');
  if (thing && thing.server) {
    if (typeof thing.server.closeAllConnections === 'function') thing.server.closeAllConnections();
    thing.server.close();
  }
};

test('healthz 返回 ok 与版本号', async t => {
  const upstream = await startUpstream();
  const app = await startApp({ API_KEY: 'sk-test', TARGET: `http://127.0.0.1:${upstream.port}` });
  t.after(() => { dumpLog(t, app); stop(app); stop(upstream); });
  const res = await request(app.port, 'GET', '/healthz');
  assert.strictEqual(res.status, 200);
  const json = JSON.parse(res.body);
  assert.strictEqual(json.status, 'ok');
  assert.ok(json.version, 'version 应存在');
  assert.strictEqual(json.model, 'qwen-max', 'healthz 应暴露默认模型');
  assert.strictEqual(json.upstream, 'configured', '已配置 key 时 upstream=configured');
});

test('静态文件托管：index 与 css 正常返回', async t => {
  const upstream = await startUpstream();
  const app = await startApp({ API_KEY: 'sk-test', TARGET: `http://127.0.0.1:${upstream.port}` });
  t.after(() => { dumpLog(t, app); stop(app); stop(upstream); });
  const index = await request(app.port, 'GET', '/');
  assert.strictEqual(index.status, 200);
  assert.ok(index.headers['content-type'].includes('text/html'));
  assert.ok(index.body.includes('Excel 智能问答'));
  const css = await request(app.port, 'GET', '/css/style.css');
  assert.strictEqual(css.status, 200);
  assert.ok(css.headers['content-type'].includes('text/css'));
});

test('静态资源带版本号：index 注入 ?v=，带版本可长缓存，ETag 支持 304', async t => {
  const upstream = await startUpstream();
  const app = await startApp({ API_KEY: 'sk-test', TARGET: `http://127.0.0.1:${upstream.port}` });
  t.after(() => { dumpLog(t, app); stop(app); stop(upstream); });

  // index.html 里 css/js 引用必须带版本号，否则改版后老访客握着旧缓存
  const index = await request(app.port, 'GET', '/');
  assert.match(index.body.toString('utf8'), /css\/style\.css\?v=[a-z0-9]+/);
  assert.match(index.body.toString('utf8'), /js\/app\.js\?v=[a-z0-9]+/);

  // 带版本的资源可以长缓存
  const versioned = await request(app.port, 'GET', '/css/style.css?v=x');
  assert.strictEqual(versioned.status, 200);
  assert.ok(versioned.headers['cache-control'].includes('immutable'));

  // 不带版本的要求重验证，且能靠 ETag 走 304
  const plain = await request(app.port, 'GET', '/css/style.css');
  assert.ok(plain.headers['cache-control'].includes('must-revalidate'));
  const etag = plain.headers['etag'];
  assert.ok(etag, '静态资源应返回 ETag');
  const revalidated = await request(app.port, 'GET', '/css/style.css', { headers: { 'If-None-Match': etag } });
  assert.strictEqual(revalidated.status, 304);
});

test('未配置 Key 时 /api 返回 503 并附明确说明', async t => {
  const upstream = await startUpstream();
  const app = await startApp({ API_KEY: '', TARGET: `http://127.0.0.1:${upstream.port}` });
  t.after(() => { dumpLog(t, app); stop(app); stop(upstream); });
  const res = await request(app.port, 'POST', '/api/chat/completions', {
    headers: { 'Content-Type': 'application/json' },
    body: '{"messages":[]}',
  });
  assert.strictEqual(res.status, 503);
  const json = JSON.parse(res.body);
  assert.strictEqual(json.error.type, 'api_key_not_configured');
  assert.ok(json.error.message.includes('API_KEY'));
});

test('转发：注入服务端 Key、补默认模型、原样返回上游响应', async t => {
  const upstream = await startUpstream();
  const app = await startApp({ API_KEY: 'sk-test', TARGET: `http://127.0.0.1:${upstream.port}` });
  t.after(() => { dumpLog(t, app); stop(app); stop(upstream); });
  const res = await request(app.port, 'POST', '/api/chat/completions', {
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer FORGED' },
    body: '{"messages":[{"role":"user","content":"hi"}]}',
  });
  assert.strictEqual(res.status, 200);
  assert.strictEqual(JSON.parse(res.body).choices[0].message.content, '你好');
  const up = upstream.received[upstream.received.length - 1];
  assert.strictEqual(up.headers['authorization'], 'Bearer sk-test', '应注入服务端 Key');
  assert.strictEqual(JSON.parse(up.body).model, 'qwen-max', '未带 model 时应用默认模型');
});

test('转发保留请求体中指定的模型', async t => {
  const upstream = await startUpstream();
  const app = await startApp({ API_KEY: 'sk-test', TARGET: `http://127.0.0.1:${upstream.port}` });
  t.after(() => { dumpLog(t, app); stop(app); stop(upstream); });
  await request(app.port, 'POST', '/api/chat/completions', {
    headers: { 'Content-Type': 'application/json' },
    body: '{"model":"qwen-plus","messages":[]}',
  });
  assert.strictEqual(JSON.parse(upstream.received[0].body).model, 'qwen-plus');
});

test('流式：SSE 透传且 Content-Type 保持 text/event-stream', async t => {
  const upstream = await startUpstream('stream');
  const app = await startApp({ API_KEY: 'sk-test', TARGET: `http://127.0.0.1:${upstream.port}` });
  t.after(() => { dumpLog(t, app); stop(app); stop(upstream); });
  const res = await request(app.port, 'POST', '/api/chat/completions', {
    headers: { 'Content-Type': 'application/json' },
    body: '{"stream":true,"messages":[]}',
  });
  assert.strictEqual(res.status, 200);
  assert.ok(res.headers['content-type'].includes('text/event-stream'), 'content-type=' + res.headers['content-type']);
  const text = res.body.toString();
  assert.ok(text.includes('"content":"你"') && text.includes('"content":"好"'), '应包含全部 SSE 分块');
  assert.ok(text.includes('[DONE]'));
});

test('非法 JSON 请求体返回 400', async t => {
  const upstream = await startUpstream();
  const app = await startApp({ API_KEY: 'sk-test', TARGET: `http://127.0.0.1:${upstream.port}` });
  t.after(() => { dumpLog(t, app); stop(app); stop(upstream); });
  const res = await request(app.port, 'POST', '/api/chat/completions', {
    headers: { 'Content-Type': 'application/json' },
    body: 'not-json',
  });
  assert.strictEqual(res.status, 400);
});

test('超大请求体返回 413', async t => {
  const upstream = await startUpstream();
  const app = await startApp({ API_KEY: 'sk-test', TARGET: `http://127.0.0.1:${upstream.port}`, MAX_BODY_MB: '1' });
  t.after(() => { dumpLog(t, app); stop(app); stop(upstream); });
  const res = await request(app.port, 'POST', '/api/chat/completions', {
    headers: { 'Content-Type': 'application/json' },
    body: '{"messages":[' + '"x",'.repeat(400000) + '"x"]}',
  });
  assert.strictEqual(res.status, 413);
});

test('限流：超出每分钟配额后返回 429', async t => {
  const upstream = await startUpstream();
  const app = await startApp({ API_KEY: 'sk-test', TARGET: `http://127.0.0.1:${upstream.port}`, RATE_LIMIT: '3' });
  t.after(() => { dumpLog(t, app); stop(app); stop(upstream); });
  for (let i = 0; i < 3; i++) {
    const res = await request(app.port, 'POST', '/api/chat/completions', {
      headers: { 'Content-Type': 'application/json' },
      body: '{"messages":[]}',
    });
    assert.strictEqual(res.status, 200);
  }
  const res = await request(app.port, 'POST', '/api/chat/completions', {
    headers: { 'Content-Type': 'application/json' },
    body: '{"messages":[]}',
  });
  assert.strictEqual(res.status, 429);
});

test('未知 POST 路径返回 404', async t => {
  const upstream = await startUpstream();
  const app = await startApp({ API_KEY: 'sk-test', TARGET: `http://127.0.0.1:${upstream.port}` });
  t.after(() => { dumpLog(t, app); stop(app); stop(upstream); });
  const res = await request(app.port, 'POST', '/api/other', { body: '{}' });
  assert.strictEqual(res.status, 404);
});

test('上游不可达时返回 502', async t => {
  const upstream = await startUpstream();
  // 用一个未被监听的端口冒充上游
  const app = await startApp({ API_KEY: 'sk-test', TARGET: 'http://127.0.0.1:9' });
  t.after(() => { dumpLog(t, app); stop(app); stop(upstream); });
  const res = await request(app.port, 'POST', '/api/chat/completions', {
    headers: { 'Content-Type': 'application/json' },
    body: '{"messages":[]}',
  });
  assert.strictEqual(res.status, 502);
});
