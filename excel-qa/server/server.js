'use strict';

// excel-qa 一体化服务：静态托管 + API 转发，零依赖（仅 Node 内置模块）
// 用法: npm start  （或 node server/server.js）
// 环境变量:
//   PORT             监听端口（默认 8787）
//   HOST             监听地址（默认 0.0.0.0；本机调试可改 127.0.0.1）
//   TARGET           上游 OpenAI 兼容地址（默认 DashScope，可填任意兼容上游）
//   API_KEY          服务端 API Key（不配置则 /api 返回 503）
//   MODEL            前端未指定模型时的默认值（默认 qwen-max）
//   MAX_BODY_MB      请求体上限（默认 2）
//   RATE_LIMIT       每 IP 每分钟最大请求数（默认 60）
//   FRAME_ANCESTORS  允许 iframe 嵌入的父页面来源（默认 'self'；魔搭创空间需设为 'self https://www.modelscope.cn'）

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const VERSION = require('../package.json').version;
const ROOT = path.join(__dirname, '..', 'public');

// 资源版本号取 index.html 的 mtime：改版后 URL 变化，绕过浏览器旧缓存。
// 不这么做的话，老访客会揣着一小时前的旧 CSS，看起来像部署没生效。
const ASSET_VERSION = (() => {
  try {
    return Math.floor(fs.statSync(path.join(ROOT, 'index.html')).mtimeMs).toString(36);
  } catch (e) {
    return VERSION;
  }
})();
let indexHtmlCache = null;
function indexHtml() {
  if (indexHtmlCache === null) {
    const raw = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    indexHtmlCache = raw.replace(/(\/?(?:css|js)\/[^"?]+)(?=")/g, `$1?v=${ASSET_VERSION}`);
  }
  return indexHtmlCache;
}

// 注意：PORT=0 表示让系统分配临时端口（0 本身是合法值，不能被 || 兜底吞掉）
const rawPort = Number(process.env.PORT);
const PORT = Number.isFinite(rawPort) ? rawPort : 8787;
const HOST = process.env.HOST || '0.0.0.0';
const TARGET = (process.env.TARGET || 'https://dashscope.aliyuncs.com/compatible-mode/v1').replace(/\/+$/, '');
const API_KEY = process.env.API_KEY || '';
const DEFAULT_MODEL = process.env.MODEL || 'qwen-max';
const MAX_BODY = (Number(process.env.MAX_BODY_MB) || 2) * 1024 * 1024;
const RATE_LIMIT = Number(process.env.RATE_LIMIT) || 60;
// 默认可自嵌；部署在魔搭等平台的 iframe 中时，用 FRAME_ANCESTORS 显式放行父域
const FRAME_ANCESTORS = process.env.FRAME_ANCESTORS || "'self'";
const UPSTREAM_TIMEOUT_MS = 30000;
const SHUTDOWN_FORCE_MS = 5000;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.woff2': 'font/woff2',
};

function log(level, msg, extra) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), level, msg, ...extra }));
}

function clientIp(req) {
  return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '')
    .split(',')[0].trim().replace(/^::ffff:/, '');
}

// ---- 限流：每 IP 固定窗口（内存计数，单实例适用） ----
const hits = new Map();
const WINDOW_MS = 60000;
function rateLimited(ip) {
  const now = Date.now();
  const entry = hits.get(ip);
  if (!entry || now - entry.windowStart > WINDOW_MS) {
    // 顺带清理过期窗口，避免 Map 无限增长
    for (const [k, v] of hits) if (now - v.windowStart > WINDOW_MS) hits.delete(k);
    hits.set(ip, { windowStart: now, count: 0 });
  }
  hits.get(ip).count++;
  return hits.get(ip).count > RATE_LIMIT;
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders });
  res.end(body);
}

function sendError(res, status, message, type) {
  sendJson(res, status, { error: { message, type } });
}

function securityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // 用 CSP frame-ancestors 取代 X-Frame-Options：后者不支持多域白名单，
  // 会连自家页面嵌自家应用都拦掉（魔搭创空间宿主即为此例）
  res.setHeader('Content-Security-Policy', `frame-ancestors ${FRAME_ANCESTORS}`);
  res.setHeader('Referrer-Policy', 'no-referrer');
}

// ---- 静态托管：未匹配路径 fallback 到 index.html ----
// 带 ETag 重验证：max-age 内命中缓存，过期后走 304，避免改了样式用户还要等一小时
function serveFile(req, res, filePath, mime, cache) {
  fs.stat(filePath, (err, st) => {
    if (err) return sendError(res, 404, '资源不存在', 'not_found');
    const etag = `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
    const headers = { 'Content-Type': mime, 'ETag': etag, 'Cache-Control': cache };
    const inm = req.headers['if-none-match'];
    if (inm && inm === etag) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    res.writeHead(200, { ...headers, 'Content-Length': st.size });
    fs.createReadStream(filePath)
      .on('error', () => { if (!res.writableEnded) res.destroy(); })
      .pipe(res);
  });
}

function serveStatic(req, res) {
  const pathname = decodeURIComponent(String(req.url).split('?')[0]);
  const safe = path.normalize(pathname).replace(/^(\.\.[/\\])+/, '');
  const filePath = path.join(ROOT, safe);
  if (path.relative(ROOT, filePath).startsWith('..')) {
    return sendError(res, 403, '禁止访问', 'forbidden');
  }
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.html' || ext === '') {
    // 未知路径一律回 index.html（前端为单页应用）；注入资源版本号
    const html = indexHtml();
    res.writeHead(200, {
      'Content-Type': MIME['.html'],
      'Content-Length': Buffer.byteLength(html),
      'Cache-Control': 'no-cache',
    });
    return res.end(html);
  }
  // 静态资源带 ?v= 的可以长缓存；不带版本的走 5 分钟 + ETag 兜底
  const cache = /\?v=/.test(String(req.url))
    ? 'public, max-age=31536000, immutable'
    : 'public, max-age=300, must-revalidate';
  serveFile(req, res, filePath, MIME[ext] || 'application/octet-stream', cache);
}

// ---- 读取请求体，带大小上限 ----
function readBody(req, res, maxBytes, cb) {
  let len = 0;
  const chunks = [];
  req.on('data', c => {
    len += c.length;
    if (len > maxBytes) {
      if (!res.writableEnded) sendError(res, 413, '请求体过大', 'payload_too_large');
      // 先响应再销毁：停掉 data 监听避免继续累积内存，响应刷出后断开连接
      req.removeAllListeners('data');
      res.on('finish', () => req.destroy());
      return;
    }
    chunks.push(c);
  });
  req.on('end', () => cb(Buffer.concat(chunks)));
  req.on('error', () => { if (!res.writableEnded) sendError(res, 400, '请求读取失败', 'bad_request'); });
}

// ---- 转发到上游 OpenAI 兼容接口，始终注入服务端 Key；流式 pipe 透传 ----
function forwardChat(res, bodyBuffer) {
  if (!API_KEY) {
    return sendError(res, 503, '管理员未配置 API Key（环境变量 API_KEY），请联系部署者', 'api_key_not_configured');
  }
  let payload;
  try {
    payload = JSON.parse(bodyBuffer.toString('utf8'));
  } catch (e) {
    return sendError(res, 400, '请求体不是合法 JSON', 'bad_request');
  }
  if (!payload.model) payload.model = DEFAULT_MODEL;
  const out = Buffer.from(JSON.stringify(payload), 'utf8');

  const target = new URL(TARGET + '/chat/completions');
  const lib = target.protocol === 'https:' ? https : http;
  const upstream = lib.request({
    hostname: target.hostname,
    port: target.port || (target.protocol === 'https:' ? 443 : 80),
    path: target.pathname,
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + API_KEY,
      'Content-Length': Buffer.byteLength(out),
    },
  }, upRes => {
    // 透传上游 Content-Type（流式时为 text/event-stream）
    res.writeHead(upRes.statusCode || 502, {
      'Content-Type': upRes.headers['content-type'] || 'application/json; charset=utf-8',
    });
    upRes.pipe(res);
  });
  upstream.setTimeout(UPSTREAM_TIMEOUT_MS, () => {
    upstream.destroy();
    if (!res.writableEnded) sendError(res, 504, '上游响应超时', 'upstream_timeout');
    else res.destroy();
  });
  upstream.on('error', err => {
    if (!res.writableEnded) sendError(res, 502, '代理请求上游失败: ' + err.message, 'upstream_error');
    else res.destroy();
  });
  upstream.end(out);
}

const server = http.createServer((req, res) => {
  const started = Date.now();
  res.on('finish', () => {
    log('info', 'request', {
      method: req.method,
      path: String(req.url).split('?')[0],
      status: res.statusCode,
      ms: Date.now() - started,
      ip: clientIp(req),
    });
  });
  securityHeaders(res);

  if (req.method === 'OPTIONS') {
    // 预检：保留宽松 CORS 以兼容开发期分离调试
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    });
    res.end();
    return;
  }

  const pathname = String(req.url).split('?')[0];

  if (pathname === '/healthz' && req.method === 'GET') {
    // 暴露默认模型，供前端启动时同步
    return sendJson(res, 200, { status: 'ok', version: VERSION, model: DEFAULT_MODEL, upstream: API_KEY ? 'configured' : 'missing' });
  }

  if (pathname === '/api/chat/completions' && req.method === 'POST') {
    if (rateLimited(clientIp(req))) {
      return sendError(res, 429, '请求过于频繁，请稍后再试', 'rate_limited');
    }
    return readBody(req, res, MAX_BODY, buf => forwardChat(res, buf));
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    return serveStatic(req, res);
  }

  sendError(res, 404, '不支持的方法或路径', 'not_found');
});

server.on('error', err => {
  log('error', 'server_error', { message: err.message });
  process.exit(1);
});

// ---- 优雅关闭 ----
let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log('info', 'shutdown', { signal });
  server.close(() => {
    log('info', 'shutdown_complete', {});
    process.exit(0);
  });
  setTimeout(() => {
    log('warn', 'shutdown_force', {});
    process.exit(1);
  }, SHUTDOWN_FORCE_MS).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('uncaughtException', err => {
  log('error', 'uncaught_exception', { message: err.message });
  shutdown('uncaughtException');
});

server.listen(PORT, HOST, () => {
  // PORT=0 时打印实际分配的临时端口，供部署/测试感知
  log('info', 'listening', {
    port: server.address() ? server.address().port : PORT,
    host: HOST,
    target: TARGET,
    model: DEFAULT_MODEL,
    apiKey: API_KEY ? '(configured)' : '(MISSING)',
  });
});
